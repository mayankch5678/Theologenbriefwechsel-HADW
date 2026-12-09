// Load protection for the public service. There is no question limit per
// visitor and no cookie (decided 2026-12-09): Netways costs nothing per
// request and the site has few users, so only floods and oversized requests
// are stopped. In memory, one process; nothing is persisted, nothing about
// the client (address, cookie, account) is looked at.
//
//   AGENT_MAX_CONCURRENT     questions answered at once, all clients together
//                            (default 4): /api/agent, /api/agent/stream,
//                            /api/chat and /api/retrieve each hold a slot
//                            until their response ends; more get 429 "busy"
//   MAX_MESSAGE_CHARS        longest accepted question (default 2000; 0 = no limit)
//   MAX_HISTORY_ENTRIES      history turns passed on to the handler (default 12;
//                            older turns are dropped, not rejected)
//   MAX_HISTORY_ENTRY_CHARS  each passed history turn is cut to this (default 4000)
//
// The request body limit (BODY_LIMIT) is express.json's, in server.js.

const int = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number >= 0, not "${raw}"`);
  return n;
};

const de = (n) => n.toLocaleString("de-DE");

// Read-only GET endpoints that never start model work.
const FREE_GETS = new Set(["/api/health", "/api/questions", "/api/agent/jobs", "/api/session"]);

export function createAbuseGuard() {
  const cfg = {
    maxConcurrent: int("AGENT_MAX_CONCURRENT", 4),
    maxMessage: int("MAX_MESSAGE_CHARS", 2000),
    historyEntries: int("MAX_HISTORY_ENTRIES", 12),
    historyEntryChars: int("MAX_HISTORY_ENTRY_CHARS", 4000),
  };
  let active = 0;
  const rejected = { busy: 0, size: 0 };

  const reject = (res, status, code, error, retryAfter) => {
    if (retryAfter) res.set("Retry-After", String(retryAfter));
    res.status(status).json({ error, code, ...(retryAfter ? { retryAfter } : {}) });
  };

  function middleware(req, res, next) {
    // The API path whether or not a prefix is still on the URL.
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

    if (cfg.maxConcurrent > 0) {
      if (active >= cfg.maxConcurrent) {
        rejected.busy++;
        return reject(res, 429, "busy", "Der Recherche-Assistent ist gerade ausgelastet. Bitte versuchen Sie es in einer Minute erneut.", 60);
      }
      active++;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          active--;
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
    questionsAtOnce: { active, max: cfg.maxConcurrent || null },
    maxMessageChars: cfg.maxMessage,
    rejected: { ...rejected },
  });

  return { middleware, bodyErrors, stats, cfg };
}
