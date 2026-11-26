import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/** A read-only view of a repository at one point in time (a directory or a git ref). */
export interface FileTree {
  readonly label: string;
  list(): string[];
  read(path: string): string | null;
}

export class DirTree implements FileTree {
  readonly label: string;
  readonly #root: string;
  constructor(root: string) {
    this.#root = root;
    this.label = root;
  }
  list(): string[] {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === ".git") continue;
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) walk(full);
        else out.push(relative(this.#root, full).split(sep).join("/"));
      }
    };
    walk(this.#root);
    return out.sort();
  }
  read(path: string): string | null {
    try {
      return readFileSync(join(this.#root, path), "utf8");
    } catch {
      return null;
    }
  }
}

export class GitTree implements FileTree {
  readonly label: string;
  readonly #ref: string;
  readonly #cwd: string;
  constructor(ref: string, cwd = process.cwd()) {
    this.#ref = ref;
    this.#cwd = cwd;
    this.label = ref;
  }
  list(): string[] {
    const out = execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", this.#ref], {
      cwd: this.#cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return out.split("\0").filter(Boolean).sort();
  }
  read(path: string): string | null {
    try {
      return execFileSync("git", ["show", `${this.#ref}:${path}`], {
        cwd: this.#cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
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
    return this.#files[path] ?? null;
  }
}
