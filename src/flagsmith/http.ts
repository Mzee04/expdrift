import { FlagsmithApiError } from "./source.ts";

export type FetchLike = (
  url: string,
  init: { method: "GET"; headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export interface GetOnlyClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: FetchLike;
  maxRequests?: number;
  maxRetries?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_MAX_REQUESTS = 500;
export const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * The only HTTP client ExpDrift has. It exposes `get` and nothing else, so ExpDrift cannot
 * create, update, start, pause or delete anything in Flagsmith. A test enforces this.
 *
 * The Api-Key header is only ever sent to the configured API origin: absolute URLs (such as a
 * paginated `next` link) on the same host are rebuilt on the configured origin from their path and
 * query, and URLs on any other host are refused.
 */
export class GetOnlyClient {
  readonly baseUrl: string;
  readonly #origin: URL;
  readonly #apiKey: string;
  readonly #fetch: FetchLike;
  readonly #maxRequests: number;
  readonly #maxRetries: number;
  readonly #timeoutMs: number;
  readonly #sleep: (ms: number) => Promise<void>;
  requests = 0;

  constructor(opts: GetOnlyClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.#origin = new URL(this.baseUrl);
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.#maxRequests = opts.maxRequests ?? DEFAULT_MAX_REQUESTS;
    this.#maxRetries = opts.maxRetries ?? 3;
    this.#timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Resolves a path or a same-host absolute URL against the configured origin. Throws for any other host. */
  #resolve(pathOrUrl: string): string {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(pathOrUrl)) return `${this.baseUrl}${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`;
    let u: URL;
    try {
      u = new URL(pathOrUrl);
    } catch {
      throw new FlagsmithApiError("Refusing to follow an invalid URL from Flagsmith", null, "config");
    }
    if (u.hostname.toLowerCase() !== this.#origin.hostname.toLowerCase()) {
      throw new FlagsmithApiError(
        `Refusing to send the API key to ${u.hostname}: it is not the configured Flagsmith host ${this.#origin.hostname}`,
        null,
        "config",
      );
    }
    // Same host: keep the configured scheme and port (a proxy may report http:// in `next`).
    return `${this.#origin.origin}${u.pathname}${u.search}`;
  }

  async get(pathOrUrl: string): Promise<unknown> {
    const url = this.#resolve(pathOrUrl);
    for (let attempt = 0; ; attempt++) {
      if (this.requests >= this.#maxRequests) {
        throw new FlagsmithApiError(`Request cap of ${this.#maxRequests} reached for this run, so the result would be incomplete`, null, "limit");
      }
      this.requests++;
      let res: Awaited<ReturnType<FetchLike>>;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.#timeoutMs);
      try {
        res = await this.#fetch(url, {
          method: "GET",
          headers: { Authorization: `Api-Key ${this.#apiKey}`, Accept: "application/json" },
          signal: ctrl.signal,
        });
      } catch (err) {
        clearTimeout(timer);
        if (attempt < this.#maxRetries) {
          await this.#sleep(500 * 2 ** attempt);
          continue;
        }
        const why = ctrl.signal.aborted ? `timed out after ${this.#timeoutMs} ms` : (err as Error).message;
        throw new FlagsmithApiError(`Flagsmith unreachable: ${why}`, null, "outage");
      }
      if (res.status === 429 || res.status >= 500) {
        clearTimeout(timer);
        if (attempt < this.#maxRetries) {
          const retryAfter = Number(res.headers.get("retry-after"));
          const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt;
          await this.#sleep(Math.min(wait, 30_000));
          continue;
        }
        throw new FlagsmithApiError(`Flagsmith returned ${res.status} after ${attempt + 1} attempts`, res.status, "outage");
      }
      try {
        if (res.status === 401 || res.status === 403) {
          throw new FlagsmithApiError(`Flagsmith returned ${res.status}: check the API key and that it can view this environment`, res.status, "config");
        }
        if (res.status === 404) {
          throw new FlagsmithApiError(`Flagsmith returned 404 for ${new URL(url).pathname}: check the environment key, project id and API URL`, 404, "config");
        }
        if (res.status < 200 || res.status >= 300) throw new FlagsmithApiError(`Flagsmith returned ${res.status}`, res.status, "config");
        try {
          return await res.json();
        } catch (err) {
          if (ctrl.signal.aborted) throw new FlagsmithApiError(`Flagsmith unreachable: timed out after ${this.#timeoutMs} ms`, null, "outage");
          throw new FlagsmithApiError(`Flagsmith returned a non-JSON response (${(err as Error).message}): check the API URL`, res.status, "config");
        }
      } finally {
        clearTimeout(timer);
      }
    }
  }
}

/** Runs `fn` over `items` with at most `limit` in flight, keeping input order in the result. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
