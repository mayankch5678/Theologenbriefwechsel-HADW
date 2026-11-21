// Abuse protection for the public service. Netways has no per-request cost and
// the site has few users, so this only stops floods and oversized requests.
// In memory, one process; nothing is persisted.
//
//   RATE_LIMIT_QUESTIONS     questions per client and window on every question
//                            endpoint (/api/chat, /api/agent, ...). Default 20
//                            with NODE_ENV=production, otherwise 0 = off, so the
//                            local evals are not throttled.
//   RATE_LIMIT_RETRIEVE      /api/retrieve calls per client and window (default
//                            60 with NODE_ENV=production, otherwise off). The
//                            UI calls it before /api/chat, so it gets its own
//                            budget; it still costs a Netways embedding.
//   RATE_LIMIT_WINDOW_MIN    window in minutes (default 10)
//   AGENT_MAX_CONCURRENT     agent requests open at once, all clients (default 4)
//   MAX_MESSAGE_CHARS        longest accepted question (default 2000; 0 = no limit)
//   MAX_HISTORY_ENTRIES      history turns passed on to the handler (default 12;
//                            older turns are dropped, not rejected)
//   MAX_HISTORY_ENTRY_CHARS  each passed history turn is cut to this (default 4000)
//
// The client is req.ip: the socket address, or the X-Forwarded-For client when
// TRUST_PROXY names the proxy (server.js). Addresses are kept only as salted
// hashes in memory and never logged.

import { createHash, randomBytes } from "node:crypto";
import { PRODUCTION } from "./config.js";

const int = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number >= 0, not "${raw}"`);
  return n;
};

const de = (n) => n.toLocaleString("de-DE");

// Read-only GET endpoints that never start model work.
const FREE_GETS = new Set(["/api/health", "/api/questions", "/api/agent/jobs"]);

export function createAbuseGuard() {
  const cfg = {
    questions: int("RATE_LIMIT_QUESTIONS", PRODUCTION ? 20 : 0),
    retrieve: int("RATE_LIMIT_RETRIEVE", PRODUCTION ? 60 : 0),
    windowMin: int("RATE_LIMIT_WINDOW_MIN", 10) || 10,
    agentMax: int("AGENT_MAX_CONCURRENT", 4),
    maxMessage: int("MAX_MESSAGE_CHARS", 2000),
    historyEntries: int("MAX_HISTORY_ENTRIES", 12),
    historyEntryChars: int("MAX_HISTORY_ENTRY_CHARS", 4000),
  };
  const windowMs = cfg.windowMin * 60_000;
  const salt = randomBytes(16);
  const clientKey = (ip) => createHash("sha256").update(salt).update(String(ip)).digest("base64url").slice(0, 22);

  // bucket name -> Map clientKey -> timestamps (ms) inside the window
  const buckets = { questions: new Map(), retrieve: new Map() };
  const MAX_CLIENTS = 50_000; // bounds memory when addresses are sprayed (IPv6)
  let agentActive = 0;
  const rejected = { rate: 0, busy: 0, size: 0 };

  function take(bucket, key, limit, now) {
    const map = buckets[bucket];
    const fresh = (map.get(key) || []).filter((t) => now - t < windowMs);
    if (fresh.length >= limit) {
      map.set(key, fresh);
      return Math.max(1, Math.ceil((fresh[0] + windowMs - now) / 1000));
    }
    fresh.push(now);
    map.set(key, fresh);
    if (map.size > MAX_CLIENTS) {
      let drop = Math.ceil(MAX_CLIENTS / 10);
      for (const k of map.keys()) {
        map.delete(k);
        if (--drop === 0) break;
      }
    }
    return 0;
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const map of Object.values(buckets)) {
      for (const [k, ts] of map) if (!ts.length || now - ts[ts.length - 1] >= windowMs) map.delete(k);
    }
  }, 60_000);
  sweep.unref();

  const reject = (res, status, code, error, retryAfter) => {
    if (retryAfter) res.set("Retry-After", String(retryAfter));
    res.status(status).json({ error, code, ...(retryAfter ? { retryAfter } : {}) });
  };

  function middleware(req, res, next) {
    // The API path whether or not a /chat prefix is still on the URL (nginx
    // strips it; the app may also rewrite it before or after this guard).
    const api = req.path.match(/\/api\/.*$/)?.[0];
    if (!api) return next();
    const message = req.body?.message ?? req.query?.message;
    const isQuestion = req.method === "POST" || (req.method === "GET" && message !== undefined && !FREE_GETS.has(api));
    if (!isQuestion) return next();

    if (cfg.maxMessage && typeof message === "string" && message.length > cfg.maxMessage) {
      rejected.size++;
      return reject(res, 413, "message_too_long", `Die Frage ist zu lang (höchstens ${de(cfg.maxMessage)} Zeichen). Bitte kürzen Sie sie.`);
    }
    // History is trimmed, not rejected: the handlers only use the last few
    // turns anyway, and a long conversation must not suddenly fail.
    if (Array.isArray(req.body?.history)) {
      req.body.history = req.body.history
        .slice(-cfg.historyEntries)
        .map((t) => (t && typeof t.content === "string" && t.content.length > cfg.historyEntryChars ? { ...t, content: t.content.slice(0, cfg.historyEntryChars) } : t));
    }

    const bucket = api.startsWith("/api/retrieve") ? "retrieve" : "questions";
    const limit = cfg[bucket];
    // Logged-in THBW editors (req.editor, set by server/editor.js from a
    // verified token) have no question limit; size limits and the agent
    // concurrency cap below still apply.
    if (limit > 0 && !req.editor) {
      const wait = take(bucket, clientKey(req.ip), limit, Date.now());
      if (wait) {
        rejected.rate++;
        const minutes = Math.max(1, Math.ceil(wait / 60));
        return reject(
          res,
          429,
          "rate_limited",
          `Zu viele Anfragen in kurzer Zeit (höchstens ${de(limit)} in ${de(cfg.windowMin)} Minuten). Bitte versuchen Sie es in etwa ${minutes === 1 ? "einer Minute" : `${minutes} Minuten`} erneut.`,
          wait
        );
      }
    }

    if (api.startsWith("/api/agent") && cfg.agentMax > 0) {
      if (agentActive >= cfg.agentMax) {
        rejected.busy++;
        return reject(res, 429, "busy", "Der Recherche-Assistent ist gerade ausgelastet. Bitte versuchen Sie es in einer Minute erneut.", 60);
      }
      agentActive++;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          agentActive--;
        }
      };
      res.on("finish", release);
      res.on("close", release);
    }
    next();
  }

  // Body-parser errors (express.json) as JSON the UI can show, not an HTML page.
  function bodyErrors(err, req, res, next) {
    if (err?.type === "entity.too.large") {
      rejected.size++;
      return reject(res, 413, "too_large", "Die Anfrage ist zu groß.");
    }
    if (err?.type === "entity.parse.failed") return reject(res, 400, "bad_json", "Die Anfrage konnte nicht gelesen werden (kein gültiges JSON).");
    next(err);
  }

  const stats = () => ({
    rateLimit: cfg.questions ? `${cfg.questions} questions / ${cfg.windowMin} min` : "off",
    retrieveLimit: cfg.retrieve ? `${cfg.retrieve} / ${cfg.windowMin} min` : "off",
    agentRuns: { active: agentActive, max: cfg.agentMax || null },
    maxMessageChars: cfg.maxMessage,
    rejected: { ...rejected },
  });

  return { middleware, bodyErrors, stats, cfg };
}
