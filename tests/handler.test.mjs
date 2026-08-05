// The handler is the one process every deployed client talks to on every launch. Its seams are two
// narrow functions — getObjectText and sign — rather than an S3Client, so these tests need no AWS
// SDK shapes at all and the kit keeps its zero test dependencies.
import test from "node:test";
import assert from "node:assert";
import { createHandler } from "../src/feed/handler.mjs";

const MANIFEST = {
  version: "2026.07.26-0830", key: "payload-2026.07.26-0830.zip",
  sha256: "a".repeat(64), sizeBytes: 609565, notes: "n",
  publishedAt: "2026-07-26T08:30:00Z", minHostVersion: null,
};

function harness(objects = {}, env = {}) {
  const signed = [];
  const s3 = {
    async getObjectText(bucket, key) {
      if (!(key in objects)) { const e = new Error("NoSuchKey"); e.name = "NoSuchKey"; throw e; }
      return objects[key];
    },
  };
  const sign = async (bucket, key, expiresIn) => {
    signed.push({ bucket, key, expiresIn });
    return `https://signed.example/${key}?exp=${expiresIn}`;
  };
  const handler = createHandler({ s3, sign, env: {
    BUCKET: "b", PRODUCTS: "desktop-app", URL_TTL_SECONDS: "900",
    URL_TTL_LARGE_SECONDS: "3600", ACCESS_TOKENS: '{"tok":["desktop-app"]}', ...env } });
  return { handler, signed };
}

const call = (handler, rawPath, token = "tok") =>
  handler({ rawPath, headers: token ? { authorization: `Bearer ${token}` } : {} });

test("no token and a wrong token are both a bare 401", async () => {
  const { handler } = harness();
  for (const tok of [null, "wrong"]) {
    const r = await call(handler, "/manifest.json", tok);
    assert.strictEqual(r.statusCode, 401);
    assert.deepStrictEqual(JSON.parse(r.body), { error: "unauthorized" });
  }
});

test("an out-of-scope product is a 401, indistinguishable from a bad token", async () => {
  // It must not confirm that internal exists. Same status, same body.
  const { handler } = harness({}, { PRODUCTS: "desktop-app,internal" });
  const r = await call(handler, "/v1/internal/manifest/app.json");
  assert.strictEqual(r.statusCode, 401);
  assert.deepStrictEqual(JSON.parse(r.body), { error: "unauthorized" });
});

test("a manifest has its key rewritten to a presigned url", async () => {
  const { handler, signed } = harness({
    "desktop-app/manifest.json": JSON.stringify(MANIFEST) });
  const r = await call(handler, "/v1/desktop-app/manifest/payload.json");
  assert.strictEqual(r.statusCode, 200);
  const body = JSON.parse(r.body);
  assert.ok(body.url.startsWith("https://signed.example/"));
  assert.ok(!("key" in body), "key must be removed so no durable link is ever handed out");
  assert.strictEqual(body.sha256, MANIFEST.sha256);
  assert.strictEqual(signed[0].expiresIn, 900);
});

test("large channels get the long TTL, small ones the short TTL", async () => {
  // The recovered handler hardcoded 3600 on two routes and honoured URL_TTL_SECONDS on a third.
  // TTL is now a property of the channel, so adding a channel cannot silently pick the wrong one.
  const objs = {
    "desktop-app/manifest.json": JSON.stringify(MANIFEST),
    "desktop-app/app-manifest.json": JSON.stringify({ ...MANIFEST, key: "app.zip" }),
    "desktop-app/full-manifest.json": JSON.stringify({ ...MANIFEST, key: "full.zip" }),
  };
  const { handler, signed } = harness(objs);
  await call(handler, "/v1/desktop-app/manifest/payload.json");
  assert.strictEqual(signed.at(-1).expiresIn, 900);
  await call(handler, "/v1/desktop-app/manifest/app.json");
  assert.strictEqual(signed.at(-1).expiresIn, 3600);
});

test("config is returned inline, never presigned", async () => {
  const { handler, signed } = harness({
    "desktop-app/config.json": '{"siteId":"hgy2n0ks"}' });
  const r = await call(handler, "/v1/desktop-app/config.json");
  assert.strictEqual(r.statusCode, 200);
  assert.deepStrictEqual(JSON.parse(r.body), { siteId: "hgy2n0ks" });
  assert.strictEqual(signed.length, 0, "config must never be presigned");
});

test("a file route 302s to a presigned url", async () => {
  const { handler } = harness();
  const r = await call(handler, "/v1/desktop-app/f/latest-mac.yml");
  assert.strictEqual(r.statusCode, 302);
  assert.ok(r.headers.location.startsWith("https://signed.example/"));
});

test("a missing manifest is 404, not 500", async () => {
  const { handler } = harness();
  const r = await call(handler, "/v1/desktop-app/manifest/beta.json");
  assert.strictEqual(r.statusCode, 404);
});

test("an unparseable stored manifest is 502, distinct from a missing one", async () => {
  // A publisher that uploaded a truncated manifest is an operator error worth distinguishing from
  // "nothing published yet" — the remedies differ.
  const { handler } = harness({ "desktop-app/manifest.json": "{ truncated" });
  const r = await call(handler, "/manifest.json");
  assert.strictEqual(r.statusCode, 502);
});

test("unknown routes are 404 and never reach S3", async () => {
  const { handler, signed } = harness();
  const r = await call(handler, "/v1/desktop-app/f/../../etc/passwd");
  assert.strictEqual(r.statusCode, 404);
  assert.strictEqual(signed.length, 0);
});

test("every response is no-store", async () => {
  // A cached manifest outlives its presigned URL and hands clients a dead link.
  const { handler } = harness({ "desktop-app/manifest.json": JSON.stringify(MANIFEST) });
  const r = await call(handler, "/manifest.json");
  assert.strictEqual(r.headers["cache-control"], "no-store");
});

// ── AccessDenied is a deployment fault, not an empty channel ───────────────────────────────────
// S3 answers AccessDenied — never NoSuchKey — for a key the caller holds no s3:GetObject grant on,
// because confirming existence to an unauthorised caller is itself a leak. So a prefix missing from
// the function role is indistinguishable from an unpublished channel unless the handler looks.
//
// This shipped: the live role was scoped to `desktop-app/*` while PRODUCTS already named
// three products, so a correctly published cli-tool-macos/bin artifact was reported as "nothing
// published on this channel yet" and the operator went looking at the publisher. Every
// cli-tool-macos and cli-tool-windows release would have been equally invisible.

/** A harness whose S3 refuses the read the way the SDK does. */
function deniedHarness(shape) {
  const s3 = { async getObjectText() { throw shape; } };
  const handler = createHandler({
    s3, sign: async () => "https://signed.example/x",
    env: { BUCKET: "b", PRODUCTS: "desktop-app,cli-tool-macos", URL_TTL_SECONDS: "900",
           URL_TTL_LARGE_SECONDS: "3600", ACCESS_TOKENS: '{"tok":["desktop-app","cli-tool-macos"]}' },
  });
  return handler;
}

const DENIALS = {
  "SDK v3 error name": Object.assign(new Error("Access Denied"), { name: "AccessDenied" }),
  "$metadata 403": Object.assign(new Error("Access Denied"), { $metadata: { httpStatusCode: 403 } }),
  "legacy Code field": Object.assign(new Error("Access Denied"), { Code: "AccessDenied" }),
};

for (const [label, shape] of Object.entries(DENIALS)) {
  test(`a refused manifest read (${label}) is a 502, never "nothing published"`, async () => {
    const handler = deniedHarness(shape);
    const r = await handler({ rawPath: "/v1/cli-tool-macos/manifest/bin",
                              headers: { authorization: "Bearer tok" } });
    assert.strictEqual(r.statusCode, 502, "a role-scope fault is not a 404");
    const body = JSON.parse(r.body);
    assert.match(body.error, /s3:GetObject scope/,
      "the message must point at the role, not at the publisher");
    assert.doesNotMatch(body.error, /nothing published/,
      "reporting a permissions fault as an empty channel is what cost the last hour");
    assert.strictEqual(body.object, "s3://b/cli-tool-macos/bin-manifest.json",
      "naming the exact object turns a guess into a lookup");
  });
}

test("a genuinely absent manifest is still a plain 404", async () => {
  // The distinction only holds if the ordinary case is untouched: a MISSING key under a prefix the
  // role DOES hold returns NoSuchKey, because there the grant matches and S3 evaluates normally.
  const { handler } = harness();
  const r = await call(handler, "/v1/desktop-app/manifest/beta");
  assert.strictEqual(r.statusCode, 404);
  assert.match(JSON.parse(r.body).error, /nothing published/);
});

test("a refused config read is also a 502 rather than \"no config published\"", async () => {
  const handler = deniedHarness(DENIALS["SDK v3 error name"]);
  const r = await handler({ rawPath: "/v1/desktop-app/config.json",
                            headers: { authorization: "Bearer tok" } });
  assert.strictEqual(r.statusCode, 502);
  assert.match(JSON.parse(r.body).error, /s3:GetObject scope/);
});
