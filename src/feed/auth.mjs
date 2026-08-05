// Token authentication and per-product scoping.
//
// Two properties matter here:
//  1. A token reaches only the products it is entitled to. This is what lets one handler serve two
//     stacks without sharing a blast radius, and what stops a teammate's desktop-app build from
//     pulling Internal App.
//  2. Comparison leaks nothing through timing — INCLUDING length. The previously deployed handler
//     returned early on a length mismatch; hashing both sides to a fixed width removes that.
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (s) => createHash("sha256").update(String(s), "utf8").digest();

/**
 * @param {string} raw            the ACCESS_TOKENS env value
 * @param {string[]} fallbackProducts  products granted when `raw` is a bare comma-separated list
 * @returns {Map<string, Set<string>>}
 */
export function parseTokenMap(raw, fallbackProducts = []) {
  const out = new Map();
  const text = String(raw ?? "").trim();
  if (!text) return out;

  // Preferred form: {"token": ["product", ...]}
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [token, products] of Object.entries(parsed)) {
        if (!token || !Array.isArray(products)) continue;
        out.set(token, new Set(products.map(String)));
      }
      return out;
    }
    // Valid JSON but not an object (array, string, number) — not a token map. Fall through to
    // legacy parsing rather than silently granting nothing.
  } catch {
    // not JSON — legacy form
  }

  // Legacy form: "tok_a, tok_b". The live function still uses this, so a deploy that lands before
  // the env var is migrated must keep serving.
  for (const token of text.split(",").map((t) => t.trim()).filter(Boolean)) {
    out.set(token, new Set(fallbackProducts.map(String)));
  }
  return out;
}

export function authorize(tokenMap, presented, product) {
  if (!presented || !product || !tokenMap || tokenMap.size === 0) return false;
  const presentedDigest = digest(presented);

  let allowed = null;
  // Walk every entry so the work done does not depend on WHERE a match occurs.
  for (const [token, products] of tokenMap) {
    if (timingSafeEqual(digest(token), presentedDigest)) allowed = products;
  }
  if (!allowed) return false;
  return allowed.has("*") || allowed.has(product);
}
