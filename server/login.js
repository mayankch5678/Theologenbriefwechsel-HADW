// Editor mode: a visitor who is logged in to the THBW website as an editor
// gets the editor features of the chatbot (archive-wide classify_letters
// runs, no per-device question limit). Visitors are guests and never log in
// here; the data stays public-only either way.
//
// The chatbot is served on the same origin as the website
// (https://thbw.hadw-bw.de/chat), so the page can read the login token the
// THBW client keeps in localStorage ("token", a JWT from POST
// /api/v1/auth/login) and sends it with each request as `x-access-token`.
// The browser only ever sends the token; whether it is valid and which role
// it carries is decided here, by asking the THBW API:
//
//   GET {THBW_API_URL}/Mitarbeiter/{_id from the token}  x-access-token: <token>
//
// The THBW API verifies every token it is sent before any route runs
// (server/src/api/config/express.js): a bad signature or an expired token is
// answered with 402 "Failed to authenticate token"; a valid one reaches the
// route, which returns the CURRENT account (password masked), so a role
// changed since the login counts at once. Because that route is also open
// without a token, a 200 alone would not prove anything if the API ever
// stopped checking tokens on GET requests; so the same request is sent once
// more with the token's signature altered, and the token is accepted only if
// that copy is refused. No JWT secret is shared with the chatbot.
//
//   THBW_API_URL   the THBW API, e.g. https://thbw.hadw-bw.de/api/v1.
//                  Unset: editor mode is off and every visitor is a guest.
//   EDITOR_ROLES   THBW roles that count as editors (default
//                  Admin,Mitarbeiter,Hiwi: the roles that may edit in THBW;
//                  Gast accounts can log in there but only read).
//
// Results are cached in memory per token (as a SHA-256 hash, never the
// token): 5 minutes when valid (at most until the token expires), 1 minute
// when refused. Nothing is logged that identifies the editor.

import { createHash } from "node:crypto";

const TIMEOUT_MS = 4000;
const VALID_TTL_MS = 5 * 60_000;
const REFUSED_TTL_MS = 60_000;
const ERROR_TTL_MS = 10_000;
const CACHE_MAX = 1000;
const JWT = /^[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}\.[A-Za-z0-9_-]{2,}$/;

// A token's header and payload, or null when it is no plausible THBW token
// (no network call for those). Read without verifying: only the THBW API
// decides whether it is genuine.
function peek(token) {
  if (typeof token !== "string" || token.length > 8192 || !JWT.test(token)) return null;
  try {
    const [head, body] = token.split(".", 2).map((part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
    if (head?.alg !== "HS256" || typeof body?._id !== "string" || !/^[a-f0-9]{24}$/i.test(body._id) || typeof body.exp !== "number") return null;
    return { id: body._id, exp: body.exp * 1000 };
  } catch {
    return null;
  }
}

// The same token with its signature changed (first character swapped).
function tampered(token) {
  const cut = token.lastIndexOf(".") + 1;
  return token.slice(0, cut) + (token[cut] === "A" ? "B" : "A") + token.slice(cut + 1);
}

export function createEditorAuth({ apiUrl = process.env.THBW_API_URL, roles = process.env.EDITOR_ROLES } = {}) {
  const base = (apiUrl || "").trim().replace(/\/+$/, "");
  const allowed = new Set((roles || "Admin,Mitarbeiter,Hiwi").split(",").map((s) => s.trim()).filter(Boolean));
  const cache = new Map(); // sha256(token) -> { until, session }
  const stats = { editors: 0, refused: 0, errors: 0 };
  const guest = (reason) => ({ editor: null, loggedIn: false, reason });

  const get = (url, token) => fetch(url, { headers: { "x-access-token": token, accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });

  async function ask(token, claim) {
    const url = `${base}/Mitarbeiter/${claim.id}`;
    const [real, fake] = await Promise.all([get(url, token), get(url, tampered(token))]);
    await fake.body?.cancel();
    if ([401, 402, 403, 404].includes(real.status)) {
      await real.body?.cancel();
      return guest("refused");
    }
    if (real.status !== 200) throw new Error(`THBW API answered ${real.status}`);
    if (fake.ok) throw new Error("THBW API accepted a token with a broken signature; editor mode refused");
    const doc = await real.json();
    if (String(doc?._id) !== claim.id) throw new Error("THBW API returned another account");
    const role = doc.role?.v;
    const name = doc.name?.v || doc.short?.v || "";
    // A Gast account is logged in but no editor; a departed one (ausgeschieden)
    // can no longer log in to THBW and is treated as a guest here too.
    if (!allowed.has(role)) return role === "Gast" ? { editor: null, loggedIn: true, reason: "role" } : guest("role");
    return { editor: { name, role }, loggedIn: true };
  }

  async function verify(token) {
    if (!base) return guest("off");
    const claim = peek(token);
    if (!claim) return guest("malformed");
    if (claim.exp <= Date.now()) return guest("expired");
    const key = createHash("sha256").update(token).digest("base64url");
    const hit = cache.get(key);
    if (hit && hit.until > Date.now()) return hit.session;
    let session;
    let ttl;
    try {
      session = await ask(token, claim);
      ttl = session.editor ? Math.min(VALID_TTL_MS, claim.exp - Date.now()) : REFUSED_TTL_MS;
      stats[session.editor ? "editors" : "refused"]++;
    } catch (err) {
      // Unreachable or unexpected answers fail closed: the visitor is a guest.
      stats.errors++;
      console.warn(`editor check failed: ${err?.name === "TimeoutError" ? `no answer from ${base} within ${TIMEOUT_MS / 1000} s` : err?.message || err}`);
      session = guest("error");
      ttl = ERROR_TTL_MS;
    }
    cache.delete(key);
    cache.set(key, { until: Date.now() + ttl, session });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
    return session;
  }

  // Sets req.editor ({name, role} or null) and req.login (the full session)
  // for API requests; the abuse guard and the agent read req.editor.
  async function middleware(req, res, next) {
    req.editor = null;
    req.login = guest("none");
    const token = req.get("x-access-token");
    if (!token || !/\/api\//.test(req.path)) return next();
    try {
      req.login = await verify(token.trim());
      req.editor = req.login.editor;
      next();
    } catch (err) {
      next(err);
    }
  }

  return { enabled: Boolean(base), verify, middleware, stats: () => ({ enabled: Boolean(base), roles: [...allowed], ...stats }) };
}
