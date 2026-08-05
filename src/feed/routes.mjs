// Pure route parsing — no AWS, no IO, no env. Kept separate from the handler so the one piece of
// logic a deployed client's URL actually hits can be exhaustively tested without mocking anything.
const CHANNELS = new Set(["payload", "app", "config", "beta", "bin", "full", "web"]);

// Legacy flat routes are PERMANENT aliases. Deployed builds have them compiled into updater.js;
// removing one strands every installed copy with no channel left to receive its own fix.
const LEGACY = {
  "manifest.json":     { kind: "manifest", product: "desktop-app", channel: "payload" },
  "app-manifest.json": { kind: "manifest", product: "desktop-app", channel: "app" },
  "config":            { kind: "config",   product: "desktop-app", channel: null },
  "config.json":       { kind: "config",   product: "desktop-app", channel: null },
  "web":           { kind: "legacy-web", product: "desktop-app", channel: null },
};

const hit = (kind, product, channel = null, filename = null) => ({ kind, product, channel, filename });

export function parseRoute(rawPath) {
  const path = String(rawPath || "").replace(/^\/+/, "");
  if (!path) return null;

  const legacy = Object.prototype.hasOwnProperty.call(LEGACY, path) ? LEGACY[path] : null;
  if (legacy) return hit(legacy.kind, legacy.product, legacy.channel);

  const parts = path.split("/");
  if (parts[0] !== "v1" || parts.length < 3) return null;
  const product = parts[1];
  if (!product || product === "." || product === "..") return null;

  if (parts[2] === "config.json" && parts.length === 3) return hit("config", product);

  if (parts[2] === "manifest" && parts.length === 4) {
    const channel = parts[3].replace(/\.json$/, "");
    return CHANNELS.has(channel) ? hit("manifest", product, channel) : null;
  }

  // /f/<filename> — exactly one segment. The filename is concatenated onto an S3 prefix, so a
  // nested path or a `..` must never reach GetObject.
  if (parts[2] === "f" && parts.length === 4) {
    const filename = parts[3];
    if (!filename || filename.includes("..") || filename.includes("/")) return null;
    return hit("file", product, null, filename);
  }

  return null;
}

export const KNOWN_CHANNELS = CHANNELS;
