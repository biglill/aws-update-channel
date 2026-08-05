#!/usr/bin/env node
// rf-ship — one publisher for all ten update surfaces.
//
// This replaces publish-update.sh + ship.sh, and it carries their guards across rather than
// starting clean. Each of those guards was written in response to something that already happened:
// publishing is the one operation whose mistakes reach every deployed machine at once, because the
// manifest it writes is what the fleet polls on every launch.
//
// The S3 upload is an INJECTED PARAMETER with no default. That is deliberate: a caller that forgets
// to supply one gets a loud throw instead of quietly reaching a live bucket, and the test suite can
// exercise every ordering and refusal path without credentials.
import { createHash } from "node:crypto";
import { readFileSync, statSync as fsStatSync } from "node:fs";
import { basename, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Stack A is the shared workspace bucket the teammate can publish into; Stack B holds Internal App
// and nothing else. Isolation is enforced by IAM — this table only decides where rf-ship AIMS, and
// aiming an Internal App build at Stack A would drop it in the bucket the teammate can read.
const STACK_A = "app-updates";
const STACK_B = "internal-updates";

const PRODUCTS = {
  "desktop-app": { bucket: STACK_A, prefix: "desktop-app/",
                         channels: ["payload", "app", "config", "beta", "web"] },
  "cli-tool-macos":     { bucket: STACK_A, prefix: "cli-tool-macos/", channels: ["bin", "full"] },
  "cli-tool-windows":   { bucket: STACK_A, prefix: "cli-tool-windows/", channels: ["bin", "full"] },
  // The Go/Wails desktop app. One channel: the artifact IS the app, a single ~25 MB .exe, so
  // there is no payload/app split to make. `app` is also in the feed's LARGE_CHANNELS, which is
  // what gets it a 1-hour presigned URL instead of 15 minutes — a 25 MB download on a slow line
  // outlasts the short TTL, and an expiry mid-transfer costs the client the whole thing.
  "companion-app": { bucket: STACK_A, prefix: "companion-app/", channels: ["app"] },
  "internal":       { bucket: STACK_B, prefix: "internal/", channels: ["app"] },
};

// Files a surface must publish alongside its artifact, matched by suffix. Internal App's client
// reads latest-mac.yml and never looks at our manifest, so a build without one is invisible to
// every installed copy — a failure mode indistinguishable from "no update available".
const REQUIRED_SIDECARS = { "internal:app": ["latest-mac.yml", ".blockmap"] };

// Only this principal may write Stack B. Overridable per call so the check is testable and so a
// rename does not need a code change.
const STACK_B_DEPLOYER = "awsctl-deployer";

const USAGE = `usage: rf-ship <product> <channel> [VERSION]
  desktop-app    payload | app | config | beta | web
  companion-app  app
  cli-tool-macos        bin | full
  cli-tool-windows      bin | full
  internal          app`;

// ── version validation ─────────────────────────────────────────────────────────────────────────

// Ported from publish-update.sh:20-28. Same charset, same 64-char ceiling.
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** @returns {{ok: boolean, error?: string}} */
export function validateVersion(version) {
  const v = String(version ?? "");
  // A stray `./publish-update.sh --help` once published a real payload as version "--help" and
  // repointed the production manifest at it. Deployed apps poll that manifest, so a junk version is
  // a live incident, not a typo. The dash gets its own branch because the message has to explain
  // what actually went wrong — the charset error alone reads like a bad character.
  if (v.startsWith("-")) {
    return { ok: false, error: `refusing to publish version ${v} — this takes a VERSION, not a flag` };
  }
  if (!VERSION_RE.test(v)) {
    return { ok: false,
             error: `refusing to publish version ${JSON.stringify(v)} — must be alphanumeric/` +
                    `dot/dash/underscore, <=64 chars` };
  }
  return { ok: true };
}

// ── where a surface publishes ──────────────────────────────────────────────────────────────────

// payload and app keep their historical object names. Every object already in the bucket and every
// deployed client that asks for one by name depends on them; renaming to payload-manifest.json
// would strand the installed fleet with no channel left to receive its own fix.
function manifestObjectFor(channel) {
  if (channel === "config") return null;
  if (channel === "payload") return "manifest.json";
  if (channel === "app") return "app-manifest.json";
  return `${channel}-manifest.json`;
}

/** @returns {{bucket: string, prefix: string, manifestKey: string|null, artifacts: string[]}} */
export function plan(product, channel) {
  const p = PRODUCTS[product];
  if (!p) {
    throw new Error(`unknown product ${JSON.stringify(product)} — one of ` +
                    Object.keys(PRODUCTS).join(", "));
  }
  if (!p.channels.includes(channel)) {
    throw new Error(`${product} does not publish a ${JSON.stringify(channel)} channel — one of ` +
                    p.channels.join(", "));
  }
  return {
    bucket: p.bucket,
    prefix: p.prefix,
    manifestKey: manifestObjectFor(channel),
    artifacts: REQUIRED_SIDECARS[`${product}:${channel}`] || [],
  };
}

// ── the manifest ───────────────────────────────────────────────────────────────────────────────

const sha256File = (filePath) => createHash("sha256").update(readFileSync(filePath)).digest("hex");

// `date -u +%Y-%m-%dT%H:%M:%SZ`, which is what every already-published manifest carries.
const stamp = (d) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * The manifest carries a KEY, never a URL. The feed rewrites it into a short-lived presigned link
 * at request time, so no durable download URL is ever handed out — that is the whole reason the
 * bucket is private.
 *
 * @param {object}   o
 * @param {Function} [o.statSync]  injected as a PARAMETER, not read off module.exports — reassigning
 *   an export does not work when the caller closes over the local binding (remoteconfig.js:36).
 * @param {Function} [o.hashFile]  same.
 */
export function buildManifest({ version, key, filePath, notes = "", minHostVersion = null,
                                statSync = fsStatSync, hashFile = sha256File,
                                now = () => new Date() }) {
  const v = validateVersion(version);
  if (!v.ok) throw new Error(v.error);

  const objectKey = key || basename(filePath);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(objectKey) || objectKey.includes("/") ||
      objectKey.includes("..")) {
    throw new Error(`refusing to publish ${JSON.stringify(objectKey)} — the manifest carries a bare ` +
                    `S3 object key, which the feed concatenates onto the product prefix and rewrites ` +
                    `into a presigned URL`);
  }

  const sha256 = String(hashFile(filePath)).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`refusing to publish a sha256 of ${JSON.stringify(sha256)} — expected 64 hex ` +
                    `chars. Every client compares its download against this string, so a malformed ` +
                    `one fails every update at once rather than none`);
  }

  return {
    version: String(version),
    key: objectKey,
    sha256,
    sizeBytes: statSync(filePath).size,
    notes,
    publishedAt: stamp(now()),
    minHostVersion: minHostVersion ?? null,
  };
}

// ── the Stack B identity guard ─────────────────────────────────────────────────────────────────

/** The principal name out of an sts:GetCallerIdentity ARN, for a user or an assumed role. */
function principalName(arn) {
  const tail = String(arn || "").split(":").slice(5).join(":");
  return (/^user\/(?:.*\/)?([^/]+)$/.exec(tail) || /^assumed-role\/([^/]+)\//.exec(tail) || [])[1]
    || null;
}

// S3 answers a cross-stack publish with AccessDenied, which reads like a broken bucket policy and
// sends the operator to the wrong place. Resolve the identity first and say plainly what is wrong.
async function stackBIdentityProblems(whoami, expected) {
  if (typeof whoami !== "function") {
    return [`internal publishes into ${STACK_B}, which only ${expected} may write, and no ` +
            `identity resolver was supplied — refusing rather than finding out from S3`];
  }
  let who;
  try {
    who = await whoami();
  } catch (e) {
    return [`internal: could not resolve the AWS identity (${e.message || e}) — refusing rather ` +
            `than letting S3 answer with an opaque AccessDenied`];
  }
  const arn = (who && (who.Arn || who.arn)) || "";
  if (principalName(arn) !== expected) {
    return [`internal may only be published by ${expected}; the loaded credentials resolve to ` +
            `${arn || "an unrecognised principal"}`];
  }
  return [];
}

// ── publishing ─────────────────────────────────────────────────────────────────────────────────

// latest-mac.yml is Internal App's manifest — its client reads that, not ours — so it inherits the
// same ordering hazard and goes up after the artifact it points at.
const isFeedManifestSidecar = (p) => /^latest.*\.ya?ml$/i.test(basename(p));

/**
 * @param {object}   o
 * @param {Function} o.upload  (key, source, opts) => Promise. `source` is {filePath} or {text};
 *   `opts` carries {bucket, cacheControl, contentType}. No default — see the file header.
 * @param {Array<{name: string, check: () => string[]}>} [o.preflight]
 * @param {Function} [o.whoami]  () => Promise<{Arn}>, required for internal.
 * @returns {Promise<{bucket, prefix, manifest: object|null, uploaded: string[]}>}
 */
export async function publish({
  product, channel, version, filePath, notes, minHostVersion,
  sidecars = [], preflight = [], upload, whoami, expectedDeployer = STACK_B_DEPLOYER,
  statSync, hashFile, now, log = () => {},
}) {
  if (typeof upload !== "function") {
    throw new Error("publish() needs an injected upload seam — there is deliberately no default, " +
                    "so a caller that forgets one cannot reach S3");
  }
  const target = plan(product, channel);

  // Everything below runs before a single byte is staged or uploaded, and every problem is
  // collected so one run surfaces all of them. publish-update.sh runs its allowlist check up here
  // for the same reason: ship.sh calls the publisher directly and never runs npm test, so a guard
  // that fires late — or only in the test suite — protects nobody.
  const problems = [];
  if (channel !== "config") {
    const v = validateVersion(version);
    if (!v.ok) problems.push(v.error);
  }
  for (const { name, check } of preflight) {
    for (const p of check()) problems.push(`${name}: ${p}`);
  }
  for (const required of target.artifacts) {
    if (!sidecars.some((s) => basename(s).endsWith(required))) {
      problems.push(`${product}/${channel} must publish a ${required} sidecar — the client reads ` +
                    `it instead of our manifest, so a build without one is invisible to every ` +
                    `installed copy`);
    }
  }
  if (product === "internal") {
    problems.push(...await stackBIdentityProblems(whoami, expectedDeployer));
  }
  if (problems.length) {
    throw new Error(`refusing to publish ${product}/${channel}:\n` +
                    problems.map((p) => `  - ${p}`).join("\n"));
  }

  const uploaded = [];
  const put = async (name, source, opts = {}) => {
    const key = target.prefix + name;
    await upload(key, source, { bucket: target.bucket, ...opts });
    uploaded.push(key);
    log(`uploaded s3://${target.bucket}/${key}`);
  };

  // config has no manifest and no version: the feed serves these bytes inline at
  // /v1/{product}/config.json, so there is nothing to presign and a rotation is identified by
  // content. This is how a key rotation reaches every machine — edit .env, publish once.
  if (channel === "config") {
    await put("config.json", { filePath },
              { cacheControl: "no-cache", contentType: "application/json" });
    return { bucket: target.bucket, prefix: target.prefix, manifest: null, uploaded };
  }

  const manifest = buildManifest({
    version, filePath, notes: notes ?? `${channel} update`, minHostVersion,
    statSync, hashFile, now });

  for (const s of sidecars.filter((s) => !isFeedManifestSidecar(s))) {
    await put(basename(s), { filePath: s });
  }
  await put(manifest.key, { filePath });
  for (const s of sidecars.filter(isFeedManifestSidecar)) {
    await put(basename(s), { filePath: s }, { cacheControl: "no-cache" });
  }
  // Last, always. Manifest first means clients briefly see a manifest pointing at an object that is
  // not there yet, and every one of them fails its update inside the same window.
  await put(target.manifestKey, { text: JSON.stringify(manifest, null, 2) + "\n" },
            { cacheControl: "no-cache", contentType: "application/json" });

  return { bucket: target.bucket, prefix: target.prefix, manifest, uploaded };
}

// ── the command line ───────────────────────────────────────────────────────────────────────────

const defaultVersion = (d) =>
  d.toISOString().replace(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}).*$/, "$1.$2.$3-$4$5");

/** @returns {{product, channel, version} | {help: true} | {error: string}} */
export function parseArgv(argv, now = () => new Date()) {
  const [product, channel, version] = argv;
  if (!product || product === "-h" || product === "--help") return { help: true };
  // The incident arrived through argv: the version slot took whatever was in it. Refuse the same
  // input the shell script refused, and print usage while doing it, because a flag here means the
  // operator was reaching for help.
  const v = version ?? defaultVersion(now());
  const ok = validateVersion(v);
  if (!ok.ok) return { error: `${ok.error}\n${USAGE}` };
  return { product, channel, version: v };
}

/** Builds the real seams and runs one publish. Never imported by the tests. */
async function main(argv) {
  const parsed = parseArgv(argv);
  if (parsed.help) { process.stdout.write(USAGE + "\n"); return 0; }
  if (parsed.error) { process.stderr.write(parsed.error + "\n"); return 2; }

  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const scratch = mkdtempSync(join(tmpdir(), "rf-ship-"));

  const upload = async (key, source, opts) => {
    let from = source.filePath;
    if (from === undefined) {
      from = join(scratch, basename(key));
      writeFileSync(from, source.text);
    }
    const args = ["s3", "cp", from, `s3://${opts.bucket}/${key}`, "--only-show-errors"];
    if (opts.cacheControl) args.push("--cache-control", opts.cacheControl);
    if (opts.contentType) args.push("--content-type", opts.contentType);
    execFileSync("aws", args, { stdio: "inherit" });
  };
  const whoami = async () =>
    JSON.parse(execFileSync("aws", ["sts", "get-caller-identity"], { encoding: "utf8" }));

  // The kit carries no product configuration, so it cannot reach into desktop-app for
  // tools/check-payload-modules.js itself. The caller points at its own checks instead — the
  // python allowlist guard is only worth anything if it is wired here rather than left a parameter
  // nobody passes.
  const preflight = [];
  if (process.env.RF_SHIP_PREFLIGHT) {
    const mod = await import(pathToFileURL(resolve(process.env.RF_SHIP_PREFLIGHT)).href);
    preflight.push(...(mod.default || mod.preflight || []));
  }

  try {
    await publish({ ...parsed, filePath: process.env.RF_SHIP_ARTIFACT,
                    sidecars: (process.env.RF_SHIP_SIDECARS || "").split(",").filter(Boolean),
                    notes: process.env.RF_PUBLISH_NOTES, upload, whoami, preflight,
                    log: (m) => process.stdout.write(`▸ ${m}\n`) });
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
