// The feed client both Electron hosts run on launch.
//
// CommonJS, with a `{"type": "commonjs"}` package.json beside it: the rest of the kit is ESM, but
// packages/desktop-app is "type": "commonjs" and require()s this file. Without that scope
// marker Node resolves it under the kit's module scope and `module.exports` is not defined.
//
// This is updater.js's contract generalised over the /v1/ route table. Three properties carry over
// because each was arrived at the hard way:
//   * check() never throws. It runs on launch, so a check that can reject is a check that can stop
//     the app from starting.
//   * A revoked token, an unpublished channel and an unreachable feed are three different messages,
//     because they have three different remedies.
//   * Version comparison is numeric. A lexical compare puts 1.2.10 below 1.2.9 and silently stops
//     offering updates on the tenth patch of any line.
//
// Transport stays with the host. verifySha256() takes a Buffer the caller already has rather than
// fetching one itself, because the app channel is 417 MB and the web channel 433 MB —
// appupdater.js streams those to disk, and a client that buffered them in memory would regress that.
const https = require("node:https");
const crypto = require("node:crypto");

const DEFAULT_TIMEOUT_MS = 30000;
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);

const base = (api) => String(api || "").replace(/\/+$/, "");

const manifestUrl = (api, product, channel) => `${base(api)}/v1/${product}/manifest/${channel}.json`;
const configUrl = (api, product) => `${base(api)}/v1/${product}/config.json`;
// The /f/ segment is what keeps a filename out of the channel slot — electron-updater points its
// feed base here and derives sibling URLs from it, so the prefix cannot move.
const fileUrl = (api, product, filename) =>
  `${base(api)}/v1/${product}/f/${encodeURIComponent(filename)}`;

/** -1 | 0 | 1, numeric-aware. `1.2.10` is above `1.2.9`; a lexical compare says the reverse. */
function compareVersions(a, b) {
  const c = String(a ?? "").localeCompare(String(b ?? ""), undefined,
    { numeric: true, sensitivity: "base" });
  return c < 0 ? -1 : c > 0 ? 1 : 0;
}

/**
 * @returns {{ok: boolean, got: string}} `got` is reported even on a mismatch so the caller can log
 *   expected-vs-got. An absent or blank `expected` is never ok — a manifest that lost its sha256
 *   must not read as verified, since that field is the only thing standing between a corrupt
 *   archive and an extraction over a working install.
 */
function verifySha256(buffer, expected) {
  const got = crypto.createHash("sha256").update(buffer).digest("hex");
  const want = String(expected ?? "").trim().toLowerCase();
  return { ok: want.length === got.length && want === got, got };
}

/**
 * The real network seam, and check()'s default. Handed to check() as a PARAMETER — reassigning
 * module.exports.fetchJson does nothing, because check() closes over this binding (remoteconfig.js:36).
 */
function fetchJson(url, { token = null, timeoutMs = DEFAULT_TIMEOUT_MS, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const headers = { accept: "application/json", "user-agent": "app-update-kit" };
    if (token) headers.authorization = `Bearer ${token}`;
    const req = https.get(url, { headers }, (res) => {
      if (REDIRECT_CODES.has(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url);
        // Drop the bearer across an origin change. The /f/ route 302s to a presigned S3 URL that
        // already carries its own auth, so forwarding the feed token there would hand it to a host
        // that never needed it.
        const carry = next.origin === new URL(url).origin ? token : null;
        return resolve(fetchJson(next.toString(),
          { token: carry, timeoutMs, redirects: redirects - 1 }));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(Object.assign(new Error(`HTTP ${res.statusCode}`),
          { statusCode: res.statusCode }));
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { reject(new Error("malformed manifest JSON")); }
      });
    });
    req.on("error", reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error("update check timed out")));
  });
}

// Hosts keep their own transport — updater.js rejects with a bare `new Error("HTTP 401")` and no
// statusCode property — so the status has to be recoverable from the message as well.
function statusOf(err) {
  const direct = Number(err && (err.statusCode ?? err.status));
  if (Number.isInteger(direct) && direct > 0) return direct;
  const text = String((err && err.message) || err);
  return Number((/\bHTTP (\d{3})\b/.exec(text) || [])[1]) || 0;
}

const messageOf = (err) => String((err && err.message) || err);

/**
 * Ask the feed whether `channel` has something newer than what this machine is running.
 * Never throws; every failure answers {available: false, error}.
 *
 * @param {object}   o
 * @param {string}   o.api             feed base, e.g. https://xxxx.execute-api.us-east-2.amazonaws.com
 * @param {string}   o.token           bearer token for the feed
 * @param {string}   o.product         a product this stack serves
 * @param {string}   o.channel         payload | app | config | beta | bin | full | web
 * @param {string}   [o.currentVersion] what this machine has for THIS channel
 * @param {string}   [o.hostVersion]   the installed app's own version, compared against the
 *   manifest's `minHostVersion`; defaults to currentVersion. They are two different identities —
 *   updater.js compares payloadVersion against payload-version.json but minAppVersion against the
 *   .app — and collapsing them would withhold a payload update because the payload was old.
 * @param {Function} [o.fetchJson]     injected network seam, (url, {token}) => Promise<object>
 * @returns {Promise<{available:boolean, current?:string, latest?:string, notes?:string,
 *   needsFullReinstall?:boolean, minHostVersion?:string|null, manifest?:object,
 *   notConfigured?:boolean, error?:string}>}
 */
async function check({ api, token, product, channel, currentVersion = "0", hostVersion,
                       fetchJson: get = fetchJson } = {}) {
  try {
    if (!api) return { available: false, notConfigured: true, error: "no update endpoint configured" };

    let m;
    try {
      m = await get(manifestUrl(api, product, channel), { token });
    } catch (e) {
      const status = statusOf(e);
      if (status === 401) {
        return { available: false, error: "update endpoint rejected this build's token — it may have been revoked" };
      }
      if (status === 404) return { available: false, error: `nothing published yet on the ${channel} channel` };
      return { available: false, error: messageOf(e) };
    }

    // The feed replaces `key` with a presigned `url` and deletes it. A manifest with no url means
    // the object was served raw, which is not something a client can act on.
    if (!m || !m.version || !m.url) return { available: false, error: "manifest missing version/url" };

    const current = String(currentVersion ?? "0");
    const host = hostVersion === undefined || hostVersion === null ? current : String(hostVersion);
    const floor = m.minHostVersion || null;
    const newer = compareVersions(m.version, current) > 0;
    const tooOld = !!floor && compareVersions(host, floor) < 0;

    return {
      available: newer && !tooOld,
      current,
      latest: String(m.version),
      notes: m.notes || "",
      needsFullReinstall: !!(newer && tooOld),
      minHostVersion: floor,
      manifest: m,
    };
  } catch (e) {
    return { available: false, error: messageOf(e) };
  }
}

module.exports = {
  check,
  verifySha256,
  compareVersions,
  manifestUrl,
  configUrl,
  fileUrl,
  // Exported to be read, not replaced: check() closes over its own binding, so swapping this export
  // out has no effect. Pass a seam through check({fetchJson}) instead.
  fetchJson,
};
