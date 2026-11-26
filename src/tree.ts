import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** A read-only view of a repository at one point in time (a directory or a git ref). */
export interface FileTree {
  readonly label: string;
  list(): string[];
  read(path: string): string | null;
  /** Optional hint: these paths are about to be read, so load them in one go. */
  preload?(paths: string[]): void;
  /** Paths left out of list() on purpose (symlinks pointing outside the root), after list() ran. */
  skipped?(): string[];
}

export function inside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && !/^[a-zA-Z]:/.test(rel));
}

/**
 * A directory on disk. Symlinks are never followed out of the root: symlinked directories are
 * skipped (no loops, no escapes) and a symlinked file is read only if its target is inside the root.
 */
export class DirTree implements FileTree {
  readonly label: string;
  readonly #root: string;
  readonly #realRoot: string;
  #skipped: string[] = [];
  constructor(root: string) {
    this.#root = root;
    this.#realRoot = realpathSync(root);
    this.label = root;
  }
  list(): string[] {
    const out: string[] = [];
    this.#skipped = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === ".git") continue;
        const full = join(dir, name);
        let st;
        try {
          st = lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          if (!this.#safeTarget(full)) {
            this.#skipped.push(relative(this.#root, full).split(sep).join("/"));
            continue;
          }
          try {
            if (statSync(full).isDirectory()) continue; // never walk into symlinked directories
          } catch {
            continue; // dangling link
          }
          out.push(relative(this.#root, full).split(sep).join("/"));
        } else if (st.isDirectory()) walk(full);
        else if (st.isFile()) out.push(relative(this.#root, full).split(sep).join("/"));
      }
    };
    walk(this.#root);
    return out.sort();
  }
  skipped(): string[] {
    return [...this.#skipped].sort();
  }
  #safeTarget(full: string): boolean {
    try {
      return inside(this.#realRoot, realpathSync(full));
    } catch {
      return false;
    }
  }
  read(path: string): string | null {
    const full = join(this.#root, path);
    if (!inside(this.#realRoot, join(this.#realRoot, path)) || !this.#safeTarget(full)) return null;
    try {
      return readFileSync(full, "utf8");
    } catch {
      return null;
    }
  }
}

/** A git ref. Files are read in one `git cat-file --batch` call instead of one `git show` per file. */
export class GitTree implements FileTree {
  readonly label: string;
  readonly #ref: string;
  readonly #cwd: string;
  readonly #cache = new Map<string, string | null>();
  /** Number of git processes spawned to read file contents (for tests). */
  gitReads = 0;
  constructor(ref: string, cwd = process.cwd()) {
    this.#ref = ref;
    this.#cwd = cwd;
    this.label = ref;
  }
  list(): string[] {
    let out: string;
    try {
      out = execFileSync("git", ["ls-tree", "-r", "-z", this.#ref], {
        cwd: this.#cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const detail = String((err as { stderr?: unknown }).stderr ?? "").trim() || (err as Error).message;
      throw new Error(
        `Could not read commit ${this.#ref} with git (${detail}). In GitHub Actions, check out with actions/checkout and fetch-depth: 0 so the base and head commits are available.`,
        { cause: err },
      );
    }
    // "<mode> <type> <sha>\t<path>": keep regular files only (no symlinks 120000, no submodules).
    return out
      .split("\0")
      .filter(Boolean)
      .map((l) => /^(\d+) (\w+) [0-9a-f]+\t(.*)$/s.exec(l))
      .filter((m): m is RegExpExecArray => !!m && m[2] === "blob" && (m[1] === "100644" || m[1] === "100755"))
      .map((m) => m[3]!)
      .sort();
  }
  preload(paths: string[]): void {
    const todo = paths.filter((p) => !this.#cache.has(p) && !p.includes("\n"));
    if (!todo.length) return;
    this.gitReads++;
    const buf = execFileSync("git", ["cat-file", "--batch"], {
      cwd: this.#cwd,
      input: todo.map((p) => `${this.#ref}:${p}\n`).join(""),
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let pos = 0;
    for (const p of todo) {
      const nl = buf.indexOf(10, pos);
      if (nl === -1) break;
      const header = buf.subarray(pos, nl).toString("utf8");
      pos = nl + 1;
      const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
      if (!m) {
        this.#cache.set(p, null); // "<name> missing" or ambiguous
        continue;
      }
      const size = Number(m[2]);
      this.#cache.set(p, m[1] === "blob" ? buf.subarray(pos, pos + size).toString("utf8") : null);
      pos += size + 1; // content + trailing newline
    }
  }
  read(path: string): string | null {
    if (!this.#cache.has(path)) this.preload([path]);
    return this.#cache.get(path) ?? null;
  }
}

/** In-memory tree, used by tests. */
export class MemoryTree implements FileTree {
  readonly label: string;
  readonly #files: Record<string, string>;
  constructor(files: Record<string, string>, label = "memory") {
    this.#files = files;
    this.label = label;
  }
  list(): string[] {
    return Object.keys(this.#files).sort();
  }
  read(path: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.#files, path) ? this.#files[path]! : null;
  }
}
