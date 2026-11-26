import { closeSync, constants, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { inside } from "./tree.ts";

/**
 * Writes a fixed file for `expdrift fix --yes`, re-checking safety at the moment of writing (the
 * scan may have run a while ago): the path must stay inside the root, must still be a regular file
 * and not a symlink, its directory must still resolve inside the root, and its content must still be
 * exactly what ExpDrift read. The file is opened with O_NOFOLLOW so a symlink swapped in at the last
 * moment is refused by the OS.
 */
export function writeFixSafely(root: string, rel: string, content: string, expected: string): void {
  const realRoot = realpathSync(root);
  const full = resolve(realRoot, rel);
  if (!inside(realRoot, full)) throw new Error(`${rel} resolves outside ${root}, so it was not written`);
  const st = lstatSync(full);
  if (st.isSymbolicLink()) throw new Error(`${rel} is now a symlink, so it was not written`);
  if (!st.isFile()) throw new Error(`${rel} is not a regular file, so it was not written`);
  if (!inside(realRoot, realpathSync(dirname(full)))) throw new Error(`${rel} resolves outside ${root} through a symlinked directory, so it was not written`);
  if (readFileSync(full, "utf8") !== expected) throw new Error(`${rel} changed since ExpDrift read it, so it was not written. Re-run \`expdrift fix\``);
  const fd = openSync(full, constants.O_WRONLY | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0));
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}
