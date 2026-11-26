import { describe, expect, it } from "vitest";
import { BROWSER, NODE, check, experiment } from "./helpers.ts";

const expo = `const flag = await flagsmith.getExperimentFlag('checkout_button', user.id);`;
const conv = (name = "checkout_completed", id = "user.id") => `flagsmith.trackEvent('${name}', { identifier: ${id} });`;
const good = { "src/shop.ts": NODE(`${expo}\n${conv()}`) };
const rules = (fs: { rule: string }[]) => fs.map((f) => f.rule);

describe("ED001 conversion event removed or renamed", () => {
  it("flags a rename and suggests the exact metric name", () => {
    const f = check(good, { "src/shop.ts": NODE(`${expo}\n${conv("checkoutCompleted")}`) });
    expect(rules(f)).toEqual(["ED001"]);
    expect(f[0]!.suggestion?.replacement).toContain("'checkout_completed'");
    expect(f[0]!.line).toBe(4);
  });
  it("flags a removal with no near match", () => {
    const f = check(good, { "src/shop.ts": NODE(expo) });
    expect(rules(f)).toEqual(["ED001"]);
    expect(f[0]!.suggestion).toBeUndefined();
  });
  it("is quiet when the event is still sent", () => {
    expect(check(good, { "src/shop.ts": NODE(`// refactor\n${expo}\n${conv()}`) })).toEqual([]);
  });
  it("flags one call site renamed while another still sends the event", () => {
    const base = { ...good, "src/two.ts": NODE(conv()) };
    const f = check(base, { ...good, "src/two.ts": NODE(conv("checkoutCompleted")) });
    expect(rules(f)).toEqual(["ED001"]);
    expect(f[0]!.file).toBe("src/two.ts");
    expect(f[0]!.severity).toBe("error");
    expect(f[0]!.message).toContain("still sent at");
    expect(f[0]!.suggestion?.replacement).toContain("'checkout_completed'");
  });
  it("flags a new call with a near-match name next to a correct one", () => {
    const f = check(good, { ...good, "src/new.ts": NODE(conv("Checkout_Completed")) });
    expect(rules(f)).toEqual(["ED001"]);
    expect(f[0]!.file).toBe("src/new.ts");
  });
  it("does not repeat a near-match call that was already in the base branch", () => {
    const base = { ...good, "src/two.ts": NODE(conv("checkoutCompleted")) };
    expect(check(base, { ...base, "src/shop.ts": NODE(`// refactor\n${expo}\n${conv()}`) })).toEqual([]);
  });
});

describe("ED002 metric event never sent", () => {
  const base = { "src/shop.ts": NODE(expo), "src/other.ts": NODE(conv("page_view")) };
  it("warns about a new tracking call with a typo", () => {
    const f = check(base, { ...base, "src/other.ts": NODE(`${conv("page_view")}\n${conv("checkout_complted")}`) });
    expect(rules(f)).toEqual(["ED002"]);
    expect(f[0]!.severity).toBe("warning");
    expect(f[0]!.suggestion?.replacement).toContain("checkout_completed");
  });
  it("does not report legacy absence when the PR adds nothing near it", () => {
    expect(check(base, { ...base, "src/other.ts": NODE(`${conv("page_view")}\n${conv("signup")}`) })).toEqual([]);
  });
});

describe("ED003 exposure removed", () => {
  it("flags losing every exposure call", () => {
    const f = check(good, { "src/shop.ts": NODE(`const flags = await flagsmith.getIdentityFlags(user.id);\n${conv()}`) });
    expect(rules(f)).toEqual(["ED003"]);
  });
  it("is quiet when an exposure remains elsewhere", () => {
    expect(check(good, { "src/shop.ts": NODE(conv()), "src/x.ts": NODE(`flagsmith.trackExposureEvent('checkout_button', { identifier: user.id });`) })).toEqual([]);
  });
});

describe("ED004 flag key drift", () => {
  it("flags a near-miss flag name", () => {
    const f = check(good, { "src/shop.ts": NODE(`${expo}\n${conv()}`), "src/new.ts": NODE(`await flagsmith.getExperimentFlag('checkout-button', user.id);`) });
    expect(rules(f)).toEqual(["ED004"]);
    expect(f[0]!.suggestion?.replacement).toContain("'checkout_button'");
  });
  it("ignores unrelated flag names", () => {
    expect(check(good, { ...good, "src/new.ts": NODE(`await flagsmith.getExperimentFlag('dark_mode', user.id);`) })).toEqual([]);
  });
});

describe("ED005 identity mismatch", () => {
  it("is certain when both identities resolve and differ", () => {
    const f = check(good, { "src/shop.ts": NODE(`${expo}\n${conv("checkout_completed", "user.email")}`) });
    expect(rules(f)).toEqual(["ED005"]);
    expect(f[0]).toMatchObject({ severity: "error", confidence: "certain" });
    expect(f[0]!.suggestion?.replacement).toContain("identifier: user.id");
  });
  it("is likely (warning) when one side is unresolved", () => {
    const f = check(good, { "src/shop.ts": NODE(`${expo}\nfunction done(sessionId: string) { ${conv("checkout_completed", "sessionId")} }`) });
    expect(f[0]).toMatchObject({ rule: "ED005", severity: "warning", confidence: "likely" });
    expect(f[0]!.suggestion).toBeUndefined();
  });
  it("joins a browser identify() with a server exposure", () => {
    const base = { "src/server.ts": NODE(expo), "src/client.js": BROWSER(`flagsmith.identify(user.id);\nflagsmith.trackEvent('checkout_completed');`) };
    const f = check(base, { ...base, "src/client.js": BROWSER(`flagsmith.identify(user.email);\nflagsmith.trackEvent('checkout_completed');`) });
    expect(rules(f)).toEqual(["ED005"]);
  });
  it("does not report a mismatch that already existed in base", () => {
    const legacy = { "src/shop.ts": NODE(`${expo}\n${conv("checkout_completed", "user.email")}`) };
    expect(check(legacy, { "src/shop.ts": NODE(`// touched\n${expo}\n${conv("checkout_completed", "user.email")}`) })).toEqual([]);
  });
  it("treats String(x) and x.toString() as the same identity", () => {
    expect(check(good, { "src/shop.ts": NODE(`${expo}\n${conv("checkout_completed", "String(user.id)")}`) })).toEqual([]);
  });
});

describe("ED006 missing identifier", () => {
  it("flags a server trackEvent without identifier", () => {
    const f = check(good, { "src/shop.ts": NODE(`${expo}\nflagsmith.trackEvent('checkout_completed', { value: 3 });`) });
    expect(rules(f)).toContain("ED006");
  });
  it("flags browser tracking before identify() in the same module", () => {
    const base = { "src/server.ts": NODE(expo), "src/c.js": BROWSER(`flagsmith.identify(user.id);\nflagsmith.trackEvent('checkout_completed');`) };
    const f = check(base, { ...base, "src/c.js": BROWSER(`flagsmith.trackEvent('checkout_completed');\nflagsmith.identify(user.id);`) });
    expect(rules(f)).toEqual(["ED006"]);
  });
  it("is quiet for a browser module that never identifies (identity set elsewhere)", () => {
    const base = { "src/server.ts": NODE(expo) };
    expect(check(base, { ...base, "src/c.js": BROWSER(`flagsmith.trackEvent('checkout_completed');`) })).toEqual([]);
  });
});

describe("ED006 identifier dropped on a shared client", () => {
  const shared = (body: string) => `import { flagsmith } from "./lib/flagsmith";\n${body}\n`;
  const base = { ...good, "src/pay.ts": shared(conv()) };
  it("flags a PR that removes the identifier from a call that had one", () => {
    const f = check(base, { ...good, "src/pay.ts": shared(`flagsmith.trackEvent('checkout_completed');`) });
    expect(rules(f)).toEqual(["ED006"]);
    expect(f[0]!.file).toBe("src/pay.ts");
    expect(f[0]!.message).toContain("lost its");
  });
  it("is quiet for a browser-style call that never had an identifier", () => {
    const b = { ...good, "src/pay.ts": shared(`flagsmith.trackEvent('checkout_completed');`) };
    expect(check(b, { ...b, "src/pay.ts": shared(`// tidy\nflagsmith.trackEvent('checkout_completed');`) })).toEqual([]);
  });
});

describe("ED007 unknown variation value", () => {
  it("flags a typo in a variant comparison and suggests the closest key", () => {
    const f = check(good, { "src/shop.ts": NODE(`${expo}\nif (flag.variant === 'buynow') {}\n${conv()}`) });
    expect(rules(f)).toEqual(["ED007"]);
    expect(f[0]!.suggestion?.replacement).toContain("'buy_now'");
  });
  it("flags a typo on a destructured variant", () => {
    const base = { "src/shop.ts": NODE(`const { variant } = await flagsmith.getExperimentFlag('checkout_button', user.id);\nif (variant === 'buy_now') {}\n${conv()}`) };
    const f = check(base, { "src/shop.ts": NODE(`const { variant } = await flagsmith.getExperimentFlag('checkout_button', user.id);\nif (variant === 'buyNow') {}\n${conv()}`) });
    expect(rules(f)).toEqual(["ED007"]);
    expect(f[0]!.suggestion?.replacement).toContain("'buy_now'");
  });
  it("accepts control, the control value, keys and values", () => {
    const head = NODE(`${expo}\nif (flag.variant === 'control' || flag.variant === 'buy_now' || flag.value === 'Buy now' || flag.value === 'Checkout') {}\n${conv()}`);
    expect(check(good, { "src/shop.ts": head })).toEqual([]);
  });
});

describe("ED008 variation without key", () => {
  it("warns on a live variation with no key, even with no code change", () => {
    const e = experiment({ flag: { id: 1, name: "checkout_button", controlValue: "Checkout", variations: [{ id: 7, key: null, value: "Buy now" }] } });
    const f = check(good, good, [e]);
    expect(rules(f)).toEqual(["ED008"]);
    expect(f[0]!.message).toMatch(/locked while it runs/);
  });
  it("is quiet when every variation has a key", () => {
    expect(check(good, good)).toEqual([]);
  });
});

describe("ED009 reserved event name", () => {
  it("flags a new $-prefixed tracked event", () => {
    const f = check(good, { "src/shop.ts": NODE(`${expo}\n${conv()}\nflagsmith.trackEvent('$purchase', { identifier: user.id });`) });
    expect(rules(f)).toEqual(["ED009"]);
  });
  it("flags a reserved metric event name from Flagsmith config", () => {
    const e = experiment({ metrics: [{ id: 1, name: "Bad", event: "$checkout", definitionUnknown: false }] });
    expect(rules(check(good, good, [e]))).toEqual(["ED009"]);
  });
  it("is quiet for normal names", () => {
    expect(check(good, { "src/shop.ts": NODE(`${expo}\n${conv()}\n${conv("purchase")}`) })).toEqual([]);
  });
});

describe("ignore rules", () => {
  it("drops findings matched by .expdrift.yml ignore with a reason", () => {
    const yaml = `include: ["src/**"]\nignore:\n  - rule: ED001\n    file: "src/**"\n    reason: migrating the metric this sprint\n`;
    expect(check(good, { "src/shop.ts": NODE(`${expo}\n${conv("checkoutCompleted")}`) }, [experiment()], yaml)).toEqual([]);
  });
});
