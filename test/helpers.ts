import { readFileSync } from "node:fs";
import { defaultConfig, parseConfig } from "../src/config.ts";
import { diffFindings } from "../src/diff.ts";
import type { FetchLike } from "../src/flagsmith/http.ts";
import { scanTree } from "../src/scan/index.ts";
import { MemoryTree } from "../src/tree.ts";
import type { RunningExperiment } from "../src/types.ts";

export const fixture = (p: string) => JSON.parse(readFileSync(new URL(`./fixtures/${p}`, import.meta.url), "utf8"));

export function experiment(over: Partial<RunningExperiment> = {}): RunningExperiment {
  return {
    id: 1,
    name: "Checkout button test",
    status: "running",
    flag: { id: 1, name: "checkout_button", controlValue: "Checkout", variations: [{ id: 1, key: "buy_now", value: "Buy now" }] },
    metrics: [{ id: 1, name: "Checkout completed", event: "checkout_completed", definitionUnknown: false }],
    exposures: null,
    dashboardUrl: null,
    ...over,
  };
}

export function scan(files: Record<string, string>, yaml?: string) {
  const cfg = yaml ? parseConfig(yaml) : { ...defaultConfig(), include: ["**"] };
  return scanTree(new MemoryTree(files), cfg);
}

/** Runs the full base-vs-head diff over two in-memory trees. */
export function check(base: Record<string, string>, head: Record<string, string>, experiments = [experiment()], yaml?: string) {
  const cfg = yaml ? parseConfig(yaml) : { ...defaultConfig(), include: ["**"] };
  const b = scanTree(new MemoryTree(base), cfg);
  const h = scanTree(new MemoryTree(head), cfg);
  const changed = new Set(Object.keys(head).filter((k) => base[k] !== head[k]).concat(Object.keys(base).filter((k) => !(k in head))));
  return diffFindings({ experiments, base: b, head: h, changedFiles: changed, config: cfg }).findings;
}

export interface MockCall {
  url: string;
  method: string;
  headers: Record<string, string>;
}

type Responder = (n: number) => { status: number; body?: unknown; headers?: Record<string, string> };
type JsonBody = Record<string, unknown> | unknown[];

export function mockFetch(routes: Record<string, JsonBody | Responder>) {
  const calls: MockCall[] = [];
  const counts = new Map<string, number>();
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers });
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const route = routes[path];
    const n = (counts.get(path) ?? 0) + 1;
    counts.set(path, n);
    if (route === undefined) return { status: 404, headers: { get: () => null }, json: async () => ({}) };
    if (typeof route === "function") {
      const r = route(n);
      return { status: r.status, headers: { get: (k: string) => r.headers?.[k.toLowerCase()] ?? null }, json: async () => r.body };
    }
    return { status: 200, headers: { get: () => null }, json: async () => route };
  };
  return { fetch, calls };
}

export const NODE = (body: string) => `import Flagsmith from "@flagsmith/nodejs";\nconst flagsmith = new Flagsmith({ environmentKey: "x", enableEvents: true });\n${body}\n`;
export const BROWSER = (body: string) => `import flagsmith from "flagsmith";\n${body}\n`;
