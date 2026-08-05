// The update feed. One handler, deployed once per stack; the stacks differ only in BUCKET,
// PRODUCTS and ACCESS_TOKENS, so isolation between them rests on IAM rather than on a branch in
// here being right.
//
// Route parsing (routes.mjs) and token scoping (auth.mjs) live next door because both are pure and
// worth testing exhaustively. What is left here is the part that touches S3, and it does so through
// two narrow seams — `getObjectText` and `sign` — rather than an S3Client, so the tests need no AWS
// SDK shapes and the kit keeps zero dependencies.
import { parseRoute } from "./routes.mjs";
import { parseTokenMap, authorize } from "./auth.mjs";

// Hundreds of megabytes on a slow line outlast a 15-minute link, and an expiry mid-download costs
// the client the whole transfer. The recovered live handler hardcoded 3600 on the app and web
// routes and honoured URL_TTL_SECONDS only on the payload route — TTL was a property of the route,
// so a new route inherited whichever number its author copied. It is a property of the channel now.
const LARGE_CHANNELS = new Set(["app", "full", "web"]);

// payload and app keep their historical object names: those are the objects already sitting in the
// bucket, and renaming them to payload-manifest.json would make every published build invisible.
const manifestObject = (channel) =>
  channel === "payload" ? "manifest.json"
    : channel === "app" ? "app-manifest.json"
      : `${channel}-manifest.json`;

// The prefix is derived from the product, never from an env var. The live function carries
// PREFIX=desktop-app/, which is exactly this default for the one product it serves — so
// deploying the kit over it changes nothing today, and a stale PREFIX cannot later capture the
// cli-tool-macos/ and cli-tool-windows/ prefixes the same stack is about to gain. ship.mjs derives
// publish prefixes the same way, so publisher and feed agree by construction.
const prefixFor = (product) => `${product}/`;

// A mistyped TTL would otherwise presign with NaN and hand every client a link S3 rejects.
const seconds = (raw, fallback) => {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const respond = (statusCode, body, extraHeaders) => ({
  statusCode,
  headers: { "content-type": "application/json", "cache-control": "no-store", ...extraHeaders },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

// Same status, same body for a bad token and for a product the token does not hold, so the feed
// never confirms which products a stack serves.
const unauthorized = () => respond(401, { error: "unauthorized" });

/**
 * Did S3 refuse the read, as opposed to not having the object?
 *
 * These are opposite problems with opposite fixes and they must not share a message. S3 answers
 * AccessDenied — never NoSuchKey — for a key the caller has no s3:GetObject grant on, because
 * revealing existence to an unauthorised caller is itself a leak. So a prefix missing from the
 * function role looks EXACTLY like an empty channel from in here.
 *
 * That is not hypothetical: the live role was scoped to `desktop-app/*` alone while PRODUCTS
 * already named three products, so a correctly published cli-tool-macos/bin artifact was answered
 * with "nothing published on this channel yet" — sending the operator to re-publish an artifact
 * that was already sitting in the bucket. Any cli-tool-macos or cli-tool-windows release would have
 * been equally invisible.
 *
 * The distinction is safe to draw: a MISSING key under a prefix the role DOES hold returns
 * NoSuchKey, because there the grant matches the resource ARN and S3 evaluates existence normally.
 * So AccessDenied here means the scope is wrong, every time.
 */
const isDenied = (e) =>
  !!e && (e.name === "AccessDenied" || e.Code === "AccessDenied" ||
          (e.$metadata && e.$metadata.httpStatusCode === 403));

// A configuration fault, not a client fault: 502 so it cannot be mistaken for an empty channel, and
// worded so whoever reads it goes to the role rather than to the publisher.
const denied = (bucket, key) => respond(502, {
  error: "the feed's role cannot read this object — its s3:GetObject scope is missing this " +
         "product's prefix, so a published artifact here is invisible",
  object: `s3://${bucket}/${key}`,
});

const bearer = (event) => {
  const headers = (event && event.headers) || {};
  const raw = headers.authorization || headers.Authorization || "";
  return String(raw).replace(/^Bearer\s+/i, "").trim();
};

// An unknown path must cost a valid token before it discloses that it is unknown: otherwise
// comparing 401 against 404 enumerates the whole route table with no credential at all. Any product
// the stack serves is enough — the caller has already proved it belongs here.
function authorizeAnyProduct(tokenMap, presented, products) {
  let ok = authorize(tokenMap, presented, "*");
  for (const product of products) if (authorize(tokenMap, presented, product)) ok = true;
  return ok;
}

/**
 * @param {object}   [o]
 * @param {{getObjectText: (bucket: string, key: string) => Promise<string>}} [o.s3]
 *   throws when the object is absent.
 * @param {(bucket: string, key: string, expiresIn: number) => Promise<string>} [o.sign]
 * @param {object}   [o.env]
 */
export function createHandler({ s3, sign, env = process.env } = {}) {
  const aws = awsSeams();
  const store = s3 || aws.s3;
  const presign = sign || aws.sign;

  const bucket = env.BUCKET;
  const products = String(env.PRODUCTS || "").split(",").map((p) => p.trim()).filter(Boolean);
  // A bare comma-separated ACCESS_TOKENS grants the stack's own products, so the kit keeps serving
  // if it is deployed before the env var is migrated to the JSON map.
  const tokenMap = parseTokenMap(env.ACCESS_TOKENS, products);
  const shortTtl = seconds(env.URL_TTL_SECONDS, 900);
  const largeTtl = seconds(env.URL_TTL_LARGE_SECONDS, 3600);

  return async function feed(event) {
    const route = parseRoute((event && event.rawPath) || "/");
    const presented = bearer(event);

    if (!route) {
      return authorizeAnyProduct(tokenMap, presented, products)
        ? respond(404, { error: "not found" })
        : unauthorized();
    }
    if (!authorize(tokenMap, presented, route.product)) return unauthorized();

    const prefix = prefixFor(route.product);

    if (route.kind === "config") {
      // Returned verbatim and never presigned: a few hundred bytes the client needs the value of,
      // fetched on every launch and never written to disk.
      try {
        return respond(200, await store.getObjectText(bucket, `${prefix}config.json`));
      } catch (e) {
        if (isDenied(e)) return denied(bucket, `${prefix}config.json`);
        return respond(404, { error: "no config published" });
      }
    }

    if (route.kind === "legacy-web") {
      // This shape is frozen. Deployed web-fetch.js parses exactly {url, expiresIn}
      // (web-fetch.js:63), so returning a manifest here breaks every install that has one.
      // The manifest form of the same channel is /v1/desktop-app/manifest/web.json,
      // read only by clients new enough to ask for it.
      const url = await presign(bucket, `${prefix}chromium.zip`, largeTtl);
      return respond(200, { url, expiresIn: largeTtl });
    }

    if (route.kind === "file") {
      // electron-updater derives sibling URLs from its feed base, so this serves the 123 MB zip as
      // well as latest-mac.yml — the long TTL, for the same reason LARGE_CHANNELS exists.
      const url = await presign(bucket, prefix + route.filename, largeTtl);
      return respond(302, { url }, { location: url });
    }

    let raw;
    const manifestKey = prefix + manifestObject(route.channel);
    try {
      raw = await store.getObjectText(bucket, manifestKey);
    } catch (e) {
      if (isDenied(e)) return denied(bucket, manifestKey);
      return respond(404, { error: "nothing published on this channel yet" });
    }

    let manifest;
    try {
      manifest = JSON.parse(raw);
    } catch {
      // Distinct from the 404 above: a truncated or half-written manifest is a publisher error, and
      // reporting it as "nothing published yet" sends whoever is debugging after a missing upload
      // rather than a bad one.
      return respond(502, { error: "stored manifest is not valid JSON" });
    }

    // The manifest carries a key; the client gets a short-lived URL. No durable download link is
    // ever handed out, which is the entire reason the bucket is private.
    if (manifest && manifest.key) {
      const expiresIn = LARGE_CHANNELS.has(route.channel) ? largeTtl : shortTtl;
      manifest.url = await presign(bucket, prefix + manifest.key, expiresIn);
      delete manifest.key;
    }
    return respond(200, manifest);
  };
}

// The real seams. The SDK imports are dynamic and inside the factory so that importing this module
// never loads @aws-sdk/* — the kit installs no dependencies, and the nodejs20.x runtime provides
// those packages to the deployed function instead (the deploy zip is index.mjs alone).
function awsSeams() {
  let loaded = null;
  const aws = () => (loaded ??= (async () => {
    const { S3Client, GetObjectCommand } = await import("@aws-sdk/client-s3");
    const { getSignedUrl } = await import("@aws-sdk/s3-request-presigner");
    return { client: new S3Client({}), GetObjectCommand, getSignedUrl };
  })());

  return {
    s3: {
      async getObjectText(bucket, key) {
        const { client, GetObjectCommand } = await aws();
        const obj = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return obj.Body.transformToString();
      },
    },
    sign: async (bucket, key, expiresIn) => {
      const { client, GetObjectCommand, getSignedUrl } = await aws();
      return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn });
    },
  };
}

export const handler = createHandler();
