// Regression tests for the repo setup and scripts: review items F, G and 13.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");

describe("F / G: workflows", () => {
  it("the consumer example pins the action to a commit SHA instead of running PR code with secrets", () => {
    const yml = readFileSync(join(root, "examples/workflows/expdrift.yml"), "utf8");
    expect(yml).not.toMatch(/uses:\s*\.\//);
    const uses = [...yml.matchAll(/uses:\s*Mzee04\/expdrift@(\S+)/g)].map((m) => m[1]);
    expect(uses.length).toBe(2);
    for (const u of uses) expect(u).toMatch(/^[0-9a-f]{40}$/);
  });
  it("this repo has CI that lints, typechecks, tests, builds and checks dist/ is fresh", () => {
    const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    for (const step of ["npm ci", "npm run lint", "npm run typecheck", "npm test", "npm run build", "git diff --exit-code dist"]) expect(ci).toContain(step);
  });
});

describe("#13 verify.sh evaluates identities transiently", () => {
  it("never passes --persist and documents why nothing is stored", () => {
    const sh = readFileSync(join(root, "skills/expdrift-fix/scripts/verify.sh"), "utf8");
    const commands = sh.split("\n").filter((l) => !l.trim().startsWith("#")).map((l) => l.replace(/#.*$/, ""));
    expect(commands.some((l) => l.includes("flagsmith evaluate"))).toBe(true);
    expect(commands.join("\n")).not.toContain("--persist");
    expect(sh).toMatch(/evaluates an identity transiently/);
  });
});
