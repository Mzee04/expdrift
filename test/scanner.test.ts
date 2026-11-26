import { describe, expect, it } from "vitest";
import { scanPythonFile } from "../src/scan/py-scanner.ts";
import { BROWSER, NODE, scan } from "./helpers.ts";

describe("TS/JS scanner", () => {
  it("finds Node exposures and conversions with identifiers", () => {
    const r = scan({
      "src/a.ts": NODE(`const flag = await flagsmith.getExperimentFlag('checkout_button', user.id);\nflagsmith.trackEvent('purchase', { identifier: user.id, value: 9 });`),
    });
    const [expo, track] = r.calls;
    expect(expo).toMatchObject({ kind: "exposure", sdk: "node", name: "checkout_button", identifier: "user.id", identifierResolved: true });
    expect(track).toMatchObject({ kind: "track", name: "purchase", identifier: "user.id", hasIdentifier: true });
  });

  it("finds browser identify, exposure and tracking order", () => {
    const r = scan({ "src/b.js": BROWSER(`flagsmith.trackEvent('early');\nawait flagsmith.identify(session.userId);\nconst f = flagsmith.getExperimentFlag('checkout_button');\nflagsmith.trackEvent('purchase');`) });
    const kinds = r.calls.map((c) => [c.kind, c.name ?? c.identifier, c.identifiedBefore ?? null]);
    expect(kinds).toEqual([
      ["track", "early", false],
      ["identify", "session.userId", null],
      ["exposure", "checkout_button", true],
      ["track", "purchase", true],
    ]);
    expect(r.calls[2]!.sdk).toBe("browser");
  });

  it("finds the React hook", () => {
    const r = scan({ "src/c.tsx": `import { useExperiment } from "flagsmith/react";\nexport function B() { const flag = useExperiment('checkout_button'); return flag.variant === 'buy_now' ? <b/> : <i/>; }` });
    expect(r.calls[0]).toMatchObject({ kind: "exposure", sdk: "react", name: "checkout_button" });
    expect(r.calls[1]).toMatchObject({ kind: "compare", flag: "checkout_button", name: "buy_now", property: "variant" });
  });

  it("finds comparisons on destructured variant and value", () => {
    const r = scan({
      "src/d.tsx": `import { useExperiment } from "flagsmith/react";\nexport function B() { const { variant } = useExperiment('checkout_button'); return variant === 'buy_now' ? <b/> : <i/>; }\nexport async function C(u) { const { value: v, variant: k } = await flagsmith.getExperimentFlag('checkout_button', u.id); switch (k) { case 'control': break; } return v !== 'Checkout'; }`,
    });
    const cmp = r.calls.filter((c) => c.kind === "compare").map((c) => [c.flag, c.property, c.name]);
    expect(cmp).toEqual([
      ["checkout_button", "variant", "buy_now"],
      ["checkout_button", "variant", "control"],
      ["checkout_button", "value", "Checkout"],
    ]);
  });

  it("resolves constants, as const maps and named imports from another file", () => {
    const r = scan({
      "src/names.ts": `export const EVENTS = { purchase: 'checkout_completed' } as const;\nexport const FLAG = 'checkout_button';`,
      "src/use.ts": NODE(`import { EVENTS, FLAG } from './names';\nconst LOCAL = 'local_evt';\nflagsmith.getExperimentFlag(FLAG, u.id);\nflagsmith.trackEvent(EVENTS.purchase, { identifier: u.id });\nflagsmith.trackEvent(LOCAL, { identifier: u.id });`),
    });
    expect(r.calls.map((c) => c.name)).toEqual(["checkout_button", "checkout_completed", "local_evt"]);
  });

  it("resolves simple identity aliases in the same file", () => {
    const r = scan({ "src/a.ts": NODE(`const id = user.id;\nflagsmith.trackEvent('x', { identifier: id });`) });
    expect(r.calls[0]).toMatchObject({ identifier: "user.id", identifierResolved: true });
  });

  it("marks unresolved identifiers as unresolved", () => {
    const r = scan({ "src/a.ts": NODE(`function f(visitorId: string) { flagsmith.trackEvent('x', { identifier: visitorId }); }`) });
    expect(r.calls[0]).toMatchObject({ identifier: "visitorId", identifierResolved: false });
  });

  it("puts dynamic names aside as unverifiable", () => {
    const r = scan({ "src/a.ts": NODE("flagsmith.trackEvent(`evt_${kind}`, { identifier: u.id });\nflagsmith.trackEvent(name, { identifier: u.id });") });
    expect(r.calls.every((c) => c.dynamic && c.name === null)).toBe(true);
  });

  it("supports wrapper aliases from .expdrift.yml", () => {
    const yaml = `include: ["src/**"]\naliases:\n  trackEvent: ["analytics.track"]\n`;
    const r = scan({ "src/a.ts": `analytics.track('checkout_completed', { identifier: u.id });\nother.track('ignored');` }, yaml);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]).toMatchObject({ kind: "track", sdk: "wrapper", name: "checkout_completed" });
  });

  it("detects switch cases on an experiment flag", () => {
    const r = scan({ "src/a.ts": NODE(`const flag = await flagsmith.getExperimentFlag('checkout_button', u.id);\nswitch (flag.variant) { case 'buy_now': break; case 'other': break; }`) });
    expect(r.calls.filter((c) => c.kind === "compare").map((c) => c.name)).toEqual(["buy_now", "other"]);
  });

  it("respects include/exclude and skips test files", () => {
    const r = scan({ "src/a.test.ts": NODE(`flagsmith.trackEvent('x', { identifier: u.id });`), "docs/a.ts": NODE(`flagsmith.trackEvent('y', { identifier: u.id });`) }, `include: ["src/**"]`);
    expect(r.calls).toHaveLength(0);
  });
});

describe("Python scanner (best effort)", () => {
  it("finds get_experiment_flag, track_event and comparisons", () => {
    const calls = scanPythonFile(
      "app/views.py",
      `EVENT = "checkout_completed"\nuid = request.user.id\nflag = flagsmith.get_experiment_flag("checkout_button", identifier=uid)\nif flag.variant == "buy_now":\n    pass\nflagsmith.track_event(EVENT, identifier=request.user.email)\nflagsmith.track_event(f"evt_{x}", identifier=uid)\n`,
    );
    expect(calls.map((c) => [c.kind, c.name, c.identifier ?? null])).toEqual([
      ["exposure", "checkout_button", "request.user.id"],
      ["track", "checkout_completed", "request.user.email"],
      ["track", null, "request.user.id"],
      ["compare", "buy_now", null],
    ]);
    expect(calls[2]!.dynamic).toBe(true);
  });
});
