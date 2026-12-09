// node --test test/abuse.test.js — the load guard in front of a stub app:
// no cookie and no question limit per visitor; the global concurrency cap;
// size limits.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.AGENT_MAX_CONCURRENT = "1";
process.env.MAX_MESSAGE_CHARS = "50";
process.env.MAX_HISTORY_ENTRIES = "2";
process.env.MAX_HISTORY_ENTRY_CHARS = "10";

const { default: express } = await import("express");
const { createAbuseGuard } = await import("../server/abuse.js");

let base;
let server;
let release = null; // answers the request that is being held open
const seen = [];

function app() {
  const guard = createAbuseGuard();
  const a = express();
  a.use(express.json({ limit: "1kb" }));
  a.use(guard.bodyErrors);
  a.use(guard.middleware);
  a.get("/api/health", (req, res) => res.json({ ok: true }));
  a.post("/api/chat", (req, res) => {
    seen.push(req.body);
    res.json({ ok: true });
  });
  for (const p of ["/api/agent", "/api/retrieve"]) {
    a.post(p, (req, res) => {
      if (req.body.hold) release = () => res.json({ ok: true });
      else res.json({ ok: true });
    });
  }
  return a;
}

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

before(async () => {
  server = app().listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test("no cookie and no limit per visitor: many questions in a row are answered", async () => {
  for (let i = 0; i < 30; i++) {
    const res = await post("/api/chat", { message: "Frage" });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("set-cookie"), null);
  }
});

test("health is never limited", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await fetch(base + "/api/health")).status, 200);
});

test("too long questions get 413, history is trimmed", async () => {
  const res = await post("/api/chat", { message: "x".repeat(51) });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).code, "message_too_long");
  seen.length = 0;
  const history = [1, 2, 3, 4].map((n) => ({ role: "user", content: `turn ${n} ` + "y".repeat(20) }));
  assert.equal((await post("/api/chat", { message: "ok", history })).status, 200);
  assert.deepEqual(seen[0].history.map((t) => t.content), ["turn 3 yyy", "turn 4 yyy"]);
});

test("broken and oversized bodies get JSON errors", async () => {
  const bad = await post("/api/chat", "{not json");
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "bad_json");
  const big = await post("/api/chat", { message: "a", pad: "z".repeat(2000) });
  assert.equal(big.status, 413);
  assert.equal((await big.json()).code, "too_large");
});

test("only AGENT_MAX_CONCURRENT questions run at once, on every question endpoint", async () => {
  const first = post("/api/agent", { message: "lange Frage", hold: true });
  while (!release) await new Promise((r) => setTimeout(r, 10));
  for (const p of ["/api/agent", "/api/chat", "/api/retrieve"]) {
    const res = await post(p, { message: "noch eine" });
    assert.equal(res.status, 429, p);
    assert.equal(res.headers.get("retry-after"), "60");
    assert.equal((await res.json()).code, "busy");
  }
  release();
  release = null;
  assert.equal((await first).status, 200);
  assert.equal((await post("/api/retrieve", { message: "danach" })).status, 200);
});

test("a client that goes away frees its slot", async () => {
  const controller = new AbortController();
  const gone = fetch(base + "/api/agent", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "lange Frage", hold: true }),
    signal: controller.signal,
  }).catch(() => {});
  while (!release) await new Promise((r) => setTimeout(r, 10));
  controller.abort();
  await gone;
  release = null; // never answered: the slot must come back through the closed connection
  let status;
  for (let i = 0; i < 50 && status !== 200; i++) {
    await new Promise((r) => setTimeout(r, 20));
    status = (await post("/api/agent", { message: "die nächste" })).status;
  }
  assert.equal(status, 200);
});
