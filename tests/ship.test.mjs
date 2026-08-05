// rf-ship is the one place where a mistake reaches every deployed machine at once: publishing is
// how a manifest deployed apps poll on every launch gets repointed. Each guard exercised below was
// written after that actually happened, so the tests are phrased as "this incident stays fixed"
// rather than "this function returns X".
//
// Nothing here touches AWS. `upload` is an injected seam with no default in the implementation, so
// a test that forgets to pass one fails loudly instead of quietly reaching S3.
import test, { after } from "node:test";
import assert from "node:assert";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildManifest, parseArgv, plan, publish, validateVersion,
} from "../src/publish/ship.mjs";

const DIR = mkdtempSync(join(tmpdir(), "rf-ship-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

const fixture = (name, body) => {
  const p = join(DIR, name);
  writeFileSync(p, body);
  return p;
};

const ZIP = fixture("payload-2026.07.26-0830.zip", "PK\x03\x04 pretend payload bytes");
const ZIP_SHA = createHash("sha256").update(readFileSync(ZIP)).digest("hex");
const APP_ZIP = fixture("Internal App-0.16.3-arm64.zip", "PK\x03\x04 pretend app bytes");
const YML = fixture("latest-mac.yml", "version: 0.16.3\n");
const BLOCKMAP = fixture("Internal App-0.16.3-arm64.zip.blockmap", "\x00blockmap");
const CONFIG = fixture("config.json", '{"siteId":"hgy2n0ks"}');

const AT = new Date("2026-07-26T08:30:00.000Z");
const now = () => AT;

/** Records every upload in order. The third argument carries bucket/cache-control. */
function recorder() {
  const calls = [];
  return { calls, keys: () => calls.map((c) => c.key),
           upload: async (key, source, opts) => { calls.push({ key, source, opts }); } };
}

const OWNER = { Account: "000000000000", Arn: "arn:aws:iam::000000000000:user/awsctl-deployer" };
const TEAMMATE = { Account: "000000000000", Arn: "arn:aws:iam::000000000000:user/rf-deployer" };

// ── the version guard ──────────────────────────────────────────────────────────────────────────

test("a version starting with a dash is refused", () => {
  // A stray `./publish-update.sh --help` once published a real payload as version "--help" and
  // repointed the production manifest at it. Deployed apps poll that manifest, so this was a live
  // incident, not a typo.
  assert.strictEqual(validateVersion("--help").ok, false);
  assert.strictEqual(validateVersion("-x").ok, false);
  assert.match(validateVersion("--help").error, /not a flag/);
});

test("versions must be alphanumeric/dot/dash/underscore and <= 64 chars", () => {
  assert.strictEqual(validateVersion("2026.07.26-0830").ok, true);
  assert.strictEqual(validateVersion("gha-29979976614-1-macos-arm64-6a367368763c").ok, true);
  assert.strictEqual(validateVersion("a".repeat(64)).ok, true);
  assert.strictEqual(validateVersion("a".repeat(65)).ok, false);
  assert.strictEqual(validateVersion("has space").ok, false);
  assert.strictEqual(validateVersion("../../etc/passwd").ok, false);
  assert.strictEqual(validateVersion("").ok, false);
  assert.strictEqual(validateVersion(undefined).ok, false);
});

test("the flag lands in the version slot on the command line too", () => {
  // The incident arrived through argv, not through a function call. `rf-ship <product> <channel>
  // [VERSION]` must refuse the same input the shell script refused, and print usage while doing it.
  const bad = parseArgv(["desktop-app", "payload", "--help"], now);
  assert.strictEqual(bad.error !== undefined, true);
  assert.match(bad.error, /not a flag/);
  assert.match(bad.error, /usage: rf-ship/);

  assert.deepStrictEqual(parseArgv(["--help"], now), { help: true });
  assert.deepStrictEqual(
    parseArgv(["cli-tool-macos", "bin"], now),
    { product: "cli-tool-macos", channel: "bin", version: "2026.07.26-0830" });
});

// ── the route table, from the publisher's side ─────────────────────────────────────────────────

test("plan routes internal to the Stack B bucket and every other product to Stack A", () => {
  // Isolation is enforced by IAM, not by this table — but a publisher that aims the Internal App
  // build at Stack A would put it in the bucket the teammate can read, which is the exact thing the
  // second stack exists to prevent.
  assert.strictEqual(plan("internal", "app").bucket, "internal-updates");
  for (const product of ["desktop-app", "cli-tool-macos", "cli-tool-windows"]) {
    assert.strictEqual(plan(product, product === "desktop-app" ? "payload" : "full").bucket,
      "app-updates");
  }
  assert.strictEqual(plan("cli-tool-windows", "bin").prefix, "cli-tool-windows/");
  assert.strictEqual(plan("internal", "app").prefix, "internal/");
});

test("companion-app publishes one app channel into Stack A under its own prefix", () => {
  // The Go/Wails desktop app, migrated off its standalone public Cloudflare R2 bucket. It shares
  // Stack A's bucket and IAM boundary but NOT desktop-app' prefix: same-prefix would mean a
  // desktop release overwrote app-manifest.json, which the Electron app's own `app` channel reads.
  const t = plan("companion-app", "app");
  assert.strictEqual(t.bucket, "app-updates");
  assert.strictEqual(t.prefix, "companion-app/");
  assert.strictEqual(t.manifestKey, "app-manifest.json");
  assert.notStrictEqual(t.prefix, plan("desktop-app", "app").prefix);

  // One channel only. The artifact IS the app — there is no payload/app split to make, and a typo
  // should say so rather than publishing to a channel nothing polls.
  assert.throws(() => plan("companion-app", "payload"), /does not publish a "payload" channel/);
  assert.throws(() => plan("companion-app", "config"), /does not publish a "config" channel/);
});

test("payload and app keep their historical manifest object names", () => {
  // Objects already published under these names are what the deployed fleet reads. Renaming them to
  // payload-manifest.json would strand every installed copy.
  assert.strictEqual(plan("desktop-app", "payload").manifestKey, "manifest.json");
  assert.strictEqual(plan("desktop-app", "app").manifestKey, "app-manifest.json");
  assert.strictEqual(plan("desktop-app", "beta").manifestKey, "beta-manifest.json");
  assert.strictEqual(plan("cli-tool-macos", "full").manifestKey, "full-manifest.json");
  assert.strictEqual(plan("desktop-app", "config").manifestKey, null);
});

test("plan refuses an unknown product or a channel that product does not publish", () => {
  assert.throws(() => plan("nope", "payload"), /unknown product/);
  assert.throws(() => plan("internal", "payload"), /does not publish/);
  assert.throws(() => plan("cli-tool-macos", "web"), /does not publish/);
});

// ── the manifest contract ──────────────────────────────────────────────────────────────────────

test("buildManifest computes sizeBytes and sha256 from the real file", () => {
  const m = buildManifest({ version: "2026.07.26-0830", filePath: ZIP, notes: "n", now });
  assert.strictEqual(m.sha256, ZIP_SHA);
  assert.strictEqual(m.sizeBytes, readFileSync(ZIP).length);
  assert.strictEqual(m.key, "payload-2026.07.26-0830.zip");
  assert.strictEqual(m.publishedAt, "2026-07-26T08:30:00Z");
});

test("buildManifest emits exactly the contract's seven keys, in order, and never a url", () => {
  // The feed rewrites `key` into a presigned URL at request time. A manifest that already carried a
  // URL would hand out a durable link, which is the whole reason the bucket is private.
  const m = buildManifest({ version: "1.0.0", filePath: ZIP, now });
  assert.deepStrictEqual(Object.keys(m),
    ["version", "key", "sha256", "sizeBytes", "notes", "publishedAt", "minHostVersion"]);
  assert.strictEqual(m.minHostVersion, null);
  assert.ok(!("url" in m));
});

test("buildManifest refuses a key that is a URL or a nested path", () => {
  const base = { version: "1.0.0", filePath: ZIP, now };
  assert.throws(() => buildManifest({ ...base, key: "https://example.test/p.zip" }), /object key/);
  assert.throws(() => buildManifest({ ...base, key: "sub/p.zip" }), /object key/);
  assert.throws(() => buildManifest({ ...base, key: "../p.zip" }), /object key/);
});

test("buildManifest refuses a digest that is not 64 hex chars", () => {
  // Every client compares the bytes it downloaded against this string. A truncated or upper-cased
  // digest from a misbehaving hasher means no client ever matches and every update fails at once.
  assert.throws(
    () => buildManifest({ version: "1.0.0", filePath: ZIP, hashFile: () => "deadbeef", now }),
    /64 hex/);
  const m = buildManifest({ version: "1.0.0", filePath: ZIP, hashFile: () => "A".repeat(64), now });
  assert.strictEqual(m.sha256, "a".repeat(64));
});

test("statSync and hashFile are parameters, not module exports", () => {
  // Reassigning module.exports.fn does not work when the caller closes over the local binding —
  // see packages/desktop-app/remoteconfig.js:36. The seams are arguments for that reason.
  const m = buildManifest({
    version: "1.0.0", filePath: "/does/not/exist.zip",
    statSync: () => ({ size: 42 }), hashFile: () => "b".repeat(64), now });
  assert.strictEqual(m.sizeBytes, 42);
  assert.strictEqual(m.sha256, "b".repeat(64));
});

// ── publish ordering ───────────────────────────────────────────────────────────────────────────

test("the manifest is uploaded LAST", async () => {
  // Manifest first means clients briefly see a manifest pointing at an object that is not there
  // yet, and every one of them fails its update in the same window.
  const r = recorder();
  const out = await publish({ product: "desktop-app", channel: "payload",
    version: "2026.07.26-0830", filePath: ZIP, upload: r.upload, now });
  assert.deepStrictEqual(r.keys(), [
    "desktop-app/payload-2026.07.26-0830.zip",
    "desktop-app/manifest.json",
  ]);
  assert.strictEqual(out.manifest.sha256, ZIP_SHA);
});

test("electron-updater's latest-mac.yml goes up after the zip it points at", async () => {
  // latest-mac.yml is Internal App's manifest — the client reads it, not ours. It has the same
  // ordering hazard, so it lands after the artifact and before our manifest, and the blockmap
  // (which the differential download reads first) lands before both.
  const r = recorder();
  await publish({ product: "internal", channel: "app", version: "0.16.3", filePath: APP_ZIP,
    sidecars: [YML, BLOCKMAP], upload: r.upload, whoami: async () => OWNER, now });
  assert.deepStrictEqual(r.keys(), [
    "internal/Internal App-0.16.3-arm64.zip.blockmap",
    "internal/Internal App-0.16.3-arm64.zip",
    "internal/latest-mac.yml",
    "internal/app-manifest.json",
  ]);
});

test("the manifest goes up with cache-control no-cache", async () => {
  // A cached manifest outlives the presigned URL the feed builds from it and hands clients a dead
  // link — the same reason the feed itself answers no-store.
  const r = recorder();
  await publish({ product: "desktop-app", channel: "payload", version: "1.0.0",
    filePath: ZIP, upload: r.upload, now });
  const manifest = r.calls.at(-1);
  assert.strictEqual(manifest.opts.cacheControl, "no-cache");
  assert.strictEqual(manifest.opts.contentType, "application/json");
  assert.strictEqual(manifest.opts.bucket, "app-updates");
  assert.deepStrictEqual(JSON.parse(manifest.source.text).sha256, ZIP_SHA);
});

// ── guards run before a single byte moves ──────────────────────────────────────────────────────

test("a bad version uploads nothing and never reaches the artifact", async () => {
  // filePath does not exist: if the guard ran after staging, this would fail with ENOENT instead.
  const r = recorder();
  await assert.rejects(
    publish({ product: "desktop-app", channel: "payload", version: "--help",
      filePath: "/does/not/exist.zip", upload: r.upload, now }),
    /not a flag/);
  assert.deepStrictEqual(r.keys(), []);
});

test("a failing preflight check uploads nothing", async () => {
  // The python allowlist check. An OTA publish that ships run_stream.py without a module it imports
  // bricks the creator on every deployed machine at once, and the failure surfaces as a per-run
  // {"type":"fatal","msg":"import failed"} rather than anything visible at publish time. ship.sh
  // calls the publisher directly and never runs npm test, so this has to bite here.
  const r = recorder();
  await assert.rejects(
    publish({ product: "desktop-app", channel: "payload", version: "1.0.0", filePath: ZIP,
      upload: r.upload, now,
      preflight: [{ name: "payload allowlist",
                    check: () => ["publish-update.sh does not copy internal/secrets.py"] }] }),
    /secrets\.py/);
  assert.deepStrictEqual(r.keys(), []);
});

test("a passing preflight check publishes normally", async () => {
  const r = recorder();
  await publish({ product: "desktop-app", channel: "payload", version: "1.0.0",
    filePath: ZIP, upload: r.upload, now,
    preflight: [{ name: "payload allowlist", check: () => [] }] });
  assert.strictEqual(r.keys().length, 2);
});

test("publish without an injected upload throws rather than reaching AWS", async () => {
  await assert.rejects(
    publish({ product: "desktop-app", channel: "payload", version: "1.0.0", filePath: ZIP }),
    /upload seam/);
});

// ── the Stack B identity guard ─────────────────────────────────────────────────────────────────

test("internal refuses unless the resolved identity is the Stack B deployer", async () => {
  // The teammate's credentials must not reach Internal App even by accident, and the refusal has to
  // say so — an opaque AccessDenied from S3 reads like a broken bucket policy.
  const r = recorder();
  await assert.rejects(
    publish({ product: "internal", channel: "app", version: "0.16.3", filePath: APP_ZIP,
      sidecars: [YML, BLOCKMAP], upload: r.upload, whoami: async () => TEAMMATE, now }),
    /awsctl-deployer/);
  assert.deepStrictEqual(r.keys(), []);
});

test("internal refuses when the identity cannot be resolved at all", async () => {
  const r = recorder();
  for (const whoami of [undefined, async () => { throw new Error("no credentials"); }]) {
    await assert.rejects(
      publish({ product: "internal", channel: "app", version: "0.16.3", filePath: APP_ZIP,
        sidecars: [YML, BLOCKMAP], upload: r.upload, whoami, now }),
      /internal/);
  }
  assert.deepStrictEqual(r.keys(), []);
});

test("an assumed role for the Stack B deployer is accepted", async () => {
  const r = recorder();
  await publish({ product: "internal", channel: "app", version: "0.16.3", filePath: APP_ZIP,
    sidecars: [YML, BLOCKMAP], upload: r.upload, now,
    whoami: async () => ({ Arn: "arn:aws:sts::000000000000:assumed-role/awsctl-deployer/s" }) });
  assert.strictEqual(r.keys().at(-1), "internal/app-manifest.json");
});

test("the identity guard does not fire for Stack A products", async () => {
  const r = recorder();
  await publish({ product: "cli-tool-macos", channel: "bin", version: "1.0.0", filePath: ZIP,
    upload: r.upload, now });
  assert.deepStrictEqual(r.keys(), ["cli-tool-macos/payload-2026.07.26-0830.zip",
                                    "cli-tool-macos/bin-manifest.json"]);
});

// ── surface-specific requirements ──────────────────────────────────────────────────────────────

test("internal refuses to publish without latest-mac.yml", async () => {
  // electron-updater reads latest-mac.yml, not our manifest. A build published without it is
  // invisible to every installed copy, which looks identical to "no update available".
  const r = recorder();
  await assert.rejects(
    publish({ product: "internal", channel: "app", version: "0.16.3", filePath: APP_ZIP,
      sidecars: [BLOCKMAP], upload: r.upload, whoami: async () => OWNER, now }),
    /latest-mac\.yml/);
  assert.deepStrictEqual(r.keys(), []);
});

test("the config channel publishes config.json inline, with no manifest and no version", async () => {
  // Surface #3. The feed serves this object's bytes directly at /v1/{product}/config.json, so there
  // is nothing to presign and nothing to version — a rotation is identified by content.
  const r = recorder();
  const out = await publish({ product: "desktop-app", channel: "config", filePath: CONFIG,
    upload: r.upload, now });
  assert.deepStrictEqual(r.keys(), ["desktop-app/config.json"]);
  assert.strictEqual(out.manifest, null);
  assert.strictEqual(r.calls[0].opts.cacheControl, "no-cache");
});
