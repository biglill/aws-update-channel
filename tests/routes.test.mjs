// Route parsing is pure and gets its own module because it is the one place where a deployed
// client's URL meets our dispatch logic. A wrong answer here is a stranded fleet, not a 500.
import test from "node:test";
import assert from "node:assert";
import { parseRoute } from "../src/feed/routes.mjs";

test("v1 manifest routes carry product and channel", () => {
  assert.deepStrictEqual(parseRoute("/v1/desktop-app/manifest/payload.json"),
    { kind: "manifest", product: "desktop-app", channel: "payload", filename: null });
  assert.deepStrictEqual(parseRoute("/v1/cli-tool-macos/manifest/full.json"),
    { kind: "manifest", product: "cli-tool-macos", channel: "full", filename: null });
});

test("v1 config route", () => {
  assert.deepStrictEqual(parseRoute("/v1/internal/config.json"),
    { kind: "config", product: "internal", channel: null, filename: null });
});

test("the /f/ segment keeps filenames out of the channel slot", () => {
  // Without /f/, `latest-mac.yml` and a channel name occupy the same position and the dispatcher
  // has to guess. electron-updater derives sibling URLs from its feed base, so this must be stable.
  assert.deepStrictEqual(parseRoute("/v1/internal/f/latest-mac.yml"),
    { kind: "file", product: "internal", channel: null, filename: "latest-mac.yml" });
  assert.deepStrictEqual(parseRoute("/v1/internal/f/Internal App-0.16.3-arm64.zip"),
    { kind: "file", product: "internal", channel: null, filename: "Internal App-0.16.3-arm64.zip" });
});

test("legacy flat routes map to desktop-app and are PERMANENT", () => {
  // Deployed builds have these compiled into updater.js. Removing one strands every installed copy
  // with no channel left to receive its own fix.
  assert.deepStrictEqual(parseRoute("/manifest.json"),
    { kind: "manifest", product: "desktop-app", channel: "payload", filename: null });
  assert.deepStrictEqual(parseRoute("/app-manifest.json"),
    { kind: "manifest", product: "desktop-app", channel: "app", filename: null });
  assert.deepStrictEqual(parseRoute("/config"),
    { kind: "config", product: "desktop-app", channel: null, filename: null });
  assert.deepStrictEqual(parseRoute("/config.json"),
    { kind: "config", product: "desktop-app", channel: null, filename: null });
  assert.deepStrictEqual(parseRoute("/web"),
    { kind: "legacy-web", product: "desktop-app", channel: null, filename: null });
});

test("leading slashes are tolerated and unknown paths are null", () => {
  assert.strictEqual(parseRoute("///manifest.json").kind, "manifest");
  assert.strictEqual(parseRoute("/v1/x/manifest/nope.json"), null);   // unknown channel
  assert.strictEqual(parseRoute("/nonsense"), null);
  assert.strictEqual(parseRoute("/v1/only-product"), null);
  assert.strictEqual(parseRoute(""), null);

  // The legacy table is a plain object, so a bare `LEGACY[path]` lookup walks the prototype chain
  // and `/toString` resolves to a truthy Function — yielding a route with an undefined product
  // that the handler would then answer 401 rather than 404 for. Own-property lookup only.
  for (const inherited of ["/toString", "/constructor", "/hasOwnProperty", "/__proto__"]) {
    assert.strictEqual(parseRoute(inherited), null, `${inherited} must not resolve via the prototype`);
  }
});

test("path traversal in a filename is refused", () => {
  // The filename is concatenated onto an S3 prefix. `..` must never reach GetObject.
  assert.strictEqual(parseRoute("/v1/internal/f/../../etc/passwd"), null);
  assert.strictEqual(parseRoute("/v1/internal/f/a/b.zip"), null);   // no nested paths
});
