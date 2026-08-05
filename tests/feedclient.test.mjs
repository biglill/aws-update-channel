// The Node client runs on every launch of both Electron hosts, so the properties worth pinning are
// the ones that stop a bad answer from becoming a stranded install: check() never throws, a revoked
// token reads differently from an unreachable feed, and 1.2.10 sorts above 1.2.9.
//
// Loaded through createRequire on purpose. packages/desktop-app is "type": "commonjs" and
// require()s this file, while the kit around it is ESM — so this line fails exactly the way the app
// would if the CommonJS scope marker beside feedclient.js ever went missing.
import test from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { check, verifySha256, compareVersions, manifestUrl, configUrl, fileUrl } =
  require("../src/client/node/feedclient.js");

// What the feed hands back: `key` already replaced by a short-lived presigned `url`.
const MANIFEST = {
  version: "2026.07.26-0830",
  url: "https://signed.example/payload-2026.07.26-0830.zip?X-Amz-Signature=deadbeef",
  sha256: "a".repeat(64),
  sizeBytes: 609565,
  notes: "device profile rotation",
  publishedAt: "2026-07-26T08:30:00Z",
  minHostVersion: null,
};

// The seam is a PARAMETER. Reassigning module.exports.fetchJson would be silently ignored, because
// check() closes over its own local binding — the mistake recorded at remoteconfig.js:36.
function serving(manifest) {
  const seen = [];
  const fn = async (url, opts = {}) => { seen.push({ url, ...opts }); return manifest; };
  fn.seen = seen;
  return fn;
}

const failing = (err) => async () => { throw err; };
const httpError = (status) => Object.assign(new Error(`HTTP ${status}`), { statusCode: status });

const opts = (over = {}) => ({
  api: "https://feed.example",
  token: "tok",
  product: "desktop-app",
  channel: "payload",
  currentVersion: "2026.07.25-2",
  ...over,
});

// ── check ─────────────────────────────────────────────────────────────────────────────────────

test("a newer version is offered, with the manifest attached", async () => {
  const fetchJson = serving(MANIFEST);
  const r = await check({ ...opts(), fetchJson });
  assert.strictEqual(r.available, true);
  assert.strictEqual(r.current, "2026.07.25-2");
  assert.strictEqual(r.latest, "2026.07.26-0830");
  assert.strictEqual(r.notes, "device profile rotation");
  assert.strictEqual(r.needsFullReinstall, false);
  assert.strictEqual(r.manifest.sha256, MANIFEST.sha256);
  assert.ok(!r.error);
});

test("the request goes to the v1 manifest route and carries the bearer token", async () => {
  const fetchJson = serving(MANIFEST);
  await check({ ...opts({ channel: "beta" }), fetchJson });
  assert.strictEqual(fetchJson.seen[0].url,
    "https://feed.example/v1/desktop-app/manifest/beta.json");
  assert.strictEqual(fetchJson.seen[0].token, "tok");
});

test("an equal or older published version offers nothing, and is not an error", async () => {
  for (const version of ["2026.07.25-2", "2026.07.20-1"]) {
    const r = await check({ ...opts(), fetchJson: serving({ ...MANIFEST, version }) });
    assert.strictEqual(r.available, false, version);
    assert.strictEqual(r.needsFullReinstall, false, version);
    assert.ok(!r.error, version);
  }
});

test("a floor above the host withholds the update and asks for a reinstall", async () => {
  // Withheld, not failed. The payload would land on a host too old to run it, and the only remedy is
  // a full reinstall — which the user has to be told about rather than left to guess at.
  const r = await check({
    ...opts({ hostVersion: "1.2.4" }),
    fetchJson: serving({ ...MANIFEST, minHostVersion: "1.3.0" }),
  });
  assert.strictEqual(r.available, false);
  assert.strictEqual(r.needsFullReinstall, true);
  assert.strictEqual(r.minHostVersion, "1.3.0");
});

test("the floor is checked against the host, not against the channel's own version", async () => {
  // payload-version.json and the .app's version are two different identities. Collapsing them would
  // withhold a payload update because the payload was old, which is the opposite of the intent.
  const r = await check({
    ...opts({ currentVersion: "2026.07.25-2", hostVersion: "1.3.0" }),
    fetchJson: serving({ ...MANIFEST, minHostVersion: "1.3.0" }),
  });
  assert.strictEqual(r.available, true);
  assert.strictEqual(r.needsFullReinstall, false);
});

test("a null or absent minHostVersion means no floor", async () => {
  for (const minHostVersion of [null, undefined]) {
    const r = await check({
      ...opts({ hostVersion: "0.0.1" }),
      fetchJson: serving({ ...MANIFEST, minHostVersion }),
    });
    assert.strictEqual(r.available, true, String(minHostVersion));
    assert.strictEqual(r.minHostVersion, null, String(minHostVersion));
  }
});

test("401, 404 and a network failure are three different messages", async () => {
  // Three different remedies — re-issue the token, publish something, check the network. One generic
  // "update check failed" sends the operator down the wrong one.
  const revoked = await check({ ...opts(), fetchJson: failing(httpError(401)) });
  assert.strictEqual(revoked.available, false);
  assert.match(revoked.error, /revoked/i);

  const empty = await check({ ...opts(), fetchJson: failing(httpError(404)) });
  assert.strictEqual(empty.available, false);
  assert.match(empty.error, /nothing published yet/i);
  assert.notStrictEqual(empty.error, revoked.error);

  const offline = await check({ ...opts(), fetchJson: failing(new Error("getaddrinfo ENOTFOUND")) });
  assert.strictEqual(offline.available, false);
  assert.match(offline.error, /ENOTFOUND/);
  assert.notStrictEqual(offline.error, revoked.error);
});

test("a status carried only in the message classifies the same as a structured one", async () => {
  // Hosts keep their own transport: updater.js's https seam rejects with a bare `new Error("HTTP
  // 401")` and no statusCode property, so the classifier cannot depend on one being there.
  const r = await check({ ...opts(), fetchJson: failing(new Error("HTTP 401")) });
  assert.match(r.error, /revoked/i);
});

test("check never throws, whatever the seam does", async () => {
  // It runs on launch. A check that can reject is a check that can stop the app from starting.
  const seams = [
    () => { throw new Error("synchronous throw"); },
    async () => { throw "a bare string, not an Error"; },
    async () => null,
    async () => ({ version: "9999" }),                 // no url — the feed served the raw object
    async () => ({ url: "https://signed.example/x" }), // no version
    "not a function at all",
  ];
  for (const fetchJson of seams) {
    const r = await check({ ...opts(), fetchJson });
    assert.strictEqual(r.available, false, String(fetchJson).slice(0, 40));
    assert.ok(r.error, `expected an error for ${String(fetchJson).slice(0, 40)}`);
  }
});

test("an unconfigured endpoint is reported as unconfigured, not as a failure", async () => {
  const fetchJson = serving(MANIFEST);
  const r = await check({ ...opts({ api: "" }), fetchJson });
  assert.strictEqual(r.available, false);
  assert.strictEqual(r.notConfigured, true);
  assert.strictEqual(fetchJson.seen.length, 0);
});

// ── verifySha256 ──────────────────────────────────────────────────────────────────────────────

test("verifySha256 accepts the right digest in either case and rejects a wrong one", () => {
  const buf = Buffer.from("payload bytes");
  const digest = createHash("sha256").update(buf).digest("hex");

  assert.deepStrictEqual(verifySha256(buf, digest), { ok: true, got: digest });
  assert.strictEqual(verifySha256(buf, digest.toUpperCase()).ok, true);
  assert.strictEqual(verifySha256(buf, `  ${digest}  `).ok, true);
  assert.strictEqual(verifySha256(buf, "b".repeat(64)).ok, false);
  assert.strictEqual(verifySha256(buf, "b".repeat(64)).got, digest,
    "got is reported on a mismatch so the log can carry expected-vs-got");
});

test("verifySha256 with no expected digest verifies nothing", () => {
  // A manifest that lost its sha256 must not read as "verified" — that is the one field standing
  // between a corrupt or swapped archive and an extraction over a working install.
  for (const missing of [null, undefined, "", "   "]) {
    assert.strictEqual(verifySha256(Buffer.from("x"), missing).ok, false, String(missing));
  }
});

// ── compareVersions ───────────────────────────────────────────────────────────────────────────

test("compareVersions is numeric — a lexical compare puts 1.2.10 below 1.2.9", () => {
  assert.ok("1.2.10" < "1.2.9", "the lexical result this exists to avoid");

  assert.strictEqual(compareVersions("1.2.10", "1.2.9"), 1);
  assert.strictEqual(compareVersions("1.2.9", "1.2.10"), -1);
  assert.strictEqual(compareVersions("1.2.9", "1.2.9"), 0);
  assert.strictEqual(compareVersions("2026.07.26-0830", "2026.07.26-0745"), 1);
  assert.strictEqual(compareVersions("2026.07.26-0830", "2026.7.26-0830"), 0, "07 and 7 are one number");
});

// ── route helpers ─────────────────────────────────────────────────────────────────────────────

test("the url helpers transcribe the route table, /f/ segment included", () => {
  // Without /f/, `latest-mac.yml` and a channel name occupy the same slot. electron-updater derives
  // sibling URLs from its feed base, so this prefix has to stay exactly where it is.
  assert.strictEqual(manifestUrl("https://feed.example/", "internal", "app"),
    "https://feed.example/v1/internal/manifest/app.json");
  assert.strictEqual(configUrl("https://feed.example", "desktop-app"),
    "https://feed.example/v1/desktop-app/config.json");
  assert.strictEqual(fileUrl("https://feed.example", "internal", "Internal App-0.16.3-arm64.zip"),
    "https://feed.example/v1/internal/f/Internal%20App-0.16.3-arm64.zip");
});
