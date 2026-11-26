import { FlagsmithApiError } from "./source.ts";

export type FetchLike = (url: string, init: { method: "GET"; headers: Record<string, string> }) => Promise<{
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
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The only HTTP client ExpDrift has. It exposes `get` and nothing else, so ExpDrift cannot
 * create, update, start, pause or delete anything in Flagsmith. A test enforces this.
 */
export class GetOnlyClient {
  readonly baseUrl: string;
  readonly #apiKey: string;
  readonly #fetch: FetchLike;
  readonly #maxRequests: number;
  readonly #maxRetries: number;
  readonly #sleep: (ms: number) => Promise<void>;
  requests = 0;

  constructor(opts: GetOnlyClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.#apiKey = opts.apiKey;
    this.#fetch = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
    this.#maxRequests = opts.maxRequests ?? 100;
    this.#maxRetries = opts.maxRetries ?? 3;
    this.#sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async get(pathOrUrl: string): Promise<unknown> {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${this.baseUrl}${pathOrUrl}`;
    for (let attempt = 0; ; attempt++) {
      if (this.requests >= this.#maxRequests) {
        throw new FlagsmithApiError(`Request cap of ${this.#maxRequests} reached for this run`, null);
      }
      this.requests++;
      let res: Awaited<ReturnType<FetchLike>>;
      try {
        res = await this.#fetch(url, {
          method: "GET",
          headers: { Authorization: `Api-Key ${this.#apiKey}`, Accept: "application/json" },
        });
      } catch (err) {
        if (attempt < this.#maxRetries) {
          await this.#sleep(500 * 2 ** attempt);
          continue;
        }
        throw new FlagsmithApiError(`Flagsmith unreachable: ${(err as Error).message}`, null);
      }
      if (res.status === 429 || res.status >= 500) {
        if (attempt < this.#maxRetries) {
          const retryAfter = Number(res.headers.get("retry-after"));
          const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** attempt;
          await this.#sleep(Math.min(wait, 30_000));
          continue;
        }
        throw new FlagsmithApiError(`Flagsmith returned ${res.status} after ${attempt + 1} attempts`, res.status);
      }
      if (res.status === 401 || res.status === 403) {
        throw new FlagsmithApiError(
          `Flagsmith returned ${res.status}: check the API key and that it can view this environment`,
          res.status,
        );
      }
      if (res.status === 404) {
        throw new FlagsmithApiError(`Flagsmith returned 404 for ${new URL(url).pathname}`, 404);
      }
      if (res.status < 200 || res.status >= 300) {
        throw new FlagsmithApiError(`Flagsmith returned ${res.status}`, res.status);
      }
      return res.json();
    }
  }
}
