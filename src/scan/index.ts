import { parseConfig, shouldScan, type ExpDriftConfig } from "../config.ts";
import type { FileTree } from "../tree.ts";
import type { ScanResult } from "../types.ts";
import { scanPythonFile } from "./py-scanner.ts";
import { collectConstants, parse, scanTsFile, type ExportTable } from "./ts-scanner.ts";

export function readConfigText(tree: FileTree): string | null {
  return tree.read(".expdrift.yml") ?? tree.read(".expdrift.yaml");
}

/** Loads .expdrift.yml from a tree. The engine always passes the BASE tree, never the PR head. */
export function loadConfig(tree: FileTree): ExpDriftConfig {
  return parseConfig(readConfigText(tree));
}

export function scanTree(tree: FileTree, cfg: ExpDriftConfig): ScanResult {
  const files = tree.list().filter((f) => shouldScan(f, cfg));
  tree.preload?.(files);
  const table: ExportTable = new Map();
  const texts = new Map<string, string>();
  const unreadable: string[] = [];
  for (const f of files) {
    const text = tree.read(f);
    if (text === null) {
      unreadable.push(f);
      continue;
    }
    texts.set(f, text);
    if (!f.endsWith(".py")) table.set(f, collectConstants(parse(f, text)).exported);
  }
  const calls = [];
  for (const [f, text] of texts) {
    calls.push(...(f.endsWith(".py") ? scanPythonFile(f, text) : scanTsFile(f, text, cfg, table)));
  }
  const skipped = (tree.skipped?.() ?? []).filter((f) => shouldScan(f, cfg));
  return { files: [...texts.keys()], calls, ...(unreadable.length ? { unreadable } : {}), ...(skipped.length ? { skipped } : {}) };
}
