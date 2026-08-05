// Per-product scoping is what keeps a teammate's desktop-app token from reaching Internal App's routes.
// It is also the reason the two stacks can share one handler without sharing a blast radius.
import test from "node:test";
import assert from "node:assert";
import { parseTokenMap, authorize } from "../src/feed/auth.mjs";

test("a JSON map scopes each token to its products", () => {
  const m = parseTokenMap('{"tok_a":["desktop-app"],"tok_b":["cli-tool-macos","cli-tool-windows"]}', []);
  assert.strictEqual(authorize(m, "tok_a", "desktop-app"), true);
  assert.strictEqual(authorize(m, "tok_a", "cli-tool-macos"), false);
  assert.strictEqual(authorize(m, "tok_b", "cli-tool-windows"), true);
  assert.strictEqual(authorize(m, "tok_b", "desktop-app"), false);
});

test("a bare comma-separated string still works and grants the stack's products", () => {
  // The LIVE function is configured with a bare token string today. If the handler ships before the
  // env var is migrated, it must keep serving — otherwise the deploy itself is the outage.
  const m = parseTokenMap("tok_a, tok_b", ["desktop-app"]);
  assert.strictEqual(authorize(m, "tok_a", "desktop-app"), true);
  assert.strictEqual(authorize(m, "tok_b", "desktop-app"), true);
  assert.strictEqual(authorize(m, "tok_a", "internal"), false);
});

test("unknown token, empty token and unknown product are all refused", () => {
  const m = parseTokenMap('{"tok_a":["desktop-app"]}', []);
  assert.strictEqual(authorize(m, "nope", "desktop-app"), false);
  assert.strictEqual(authorize(m, "", "desktop-app"), false);
  assert.strictEqual(authorize(m, null, "desktop-app"), false);
  assert.strictEqual(authorize(m, "tok_a", "internal"), false);
});

test("malformed and empty config yield an empty map rather than throwing", () => {
  // A Lambda that throws on bad config returns 502 for every client at once. Deny-all is bad;
  // crash-all is worse, because it is indistinguishable from an outage.
  for (const bad of ["{not json", "", null, undefined, "[]", '"a string"', "42"]) {
    const m = parseTokenMap(bad, ["desktop-app"]);
    assert.strictEqual(authorize(m, "anything", "desktop-app"), false);
  }
});

test("a wildcard product entry grants every product on the stack", () => {
  const m = parseTokenMap('{"tok_all":["*"]}', []);
  assert.strictEqual(authorize(m, "tok_all", "desktop-app"), true);
  assert.strictEqual(authorize(m, "tok_all", "cli-tool-windows"), true);
});

test("token comparison does not short-circuit on length", () => {
  // The recovered live handler returns early when lengths differ, so response timing discloses
  // token length. Compare against a fixed-width digest instead so every path costs the same.
  const m = parseTokenMap('{"aaaaaaaaaaaaaaaaaaaa":["p"]}', []);
  assert.strictEqual(authorize(m, "a", "p"), false);
  assert.strictEqual(authorize(m, "aaaaaaaaaaaaaaaaaaaaaaaaaaaa", "p"), false);
  assert.strictEqual(authorize(m, "aaaaaaaaaaaaaaaaaaaa", "p"), true);
});
