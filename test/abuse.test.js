// node --test test/abuse.test.js — the abuse guard in front of a stub app.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";

process.env.RATE_LIMIT_QUESTIONS = "3";
process.env.RATE_LIMIT_RETRIEVE = "5";
process.env.RATE_LIMIT_WINDOW_MIN = "10";
process.env.AGENT_MAX_CONCURRENT = "1";
process.env.MAX_MESSAGE_CHARS = "50";
process.env.MAX_HISTORY_ENTRIES = "2";
process.env.MAX_HISTORY_ENTRY_CHARS = "10";

const { default: express } = await import("express");
const { createAbuseGuard } = await import("../server/abuse.js");

let base;
let server;
let releaseAgent;
const seen = [];

function app(trust) {
  const guard = createAbuseGuard();
  const a = express();
  a.set("trust proxy", trust);
  a.use(express.json({ limit: "1kb" }));
  a.use(guard.bodyErrors);
  a.use(guard.middleware);
  a.get("/api/health", (req, res) => res.json({ ok: true }));
  a.post("/api/chat", (req, res) => {
    seen.push(req.body);
    res.json({ ok: true });
  });
  a.post("/api/retrieve", (req, res) => res.json({ ok: true }));
  a.post("/api/agent", (req, res) => {
    releaseAgent = () => res.json({ ok: true });
  });
  return a;
}

const post = (path, body, headers = {}) =>
  fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

before(async () => {
  server = app("loopback").listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

test("questions are limited per client, with a German message and Retry-After", async () => {
  const ip = { "X-Forwarded-For": "203.0.113.7" };
  for (let i = 0; i < 3; i++) assert.equal((await post("/api/chat", { message: "Frage" }, ip)).status, 200);
  const res = await post("/api/chat", { message: "Frage" }, ip);
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) > 0);
  const body = await res.json();
  assert.equal(body.code, "rate_limited");
  assert.match(body.error, /Zu viele Anfragen/);
  // another client behind the trusted proxy has its own budget
  assert.equal((await post("/api/chat", { message: "Frage" }, { "X-Forwarded-For": "203.0.113.8" })).status, 200);
  // the retrieve endpoint has its own budget too
  assert.equal((await post("/api/retrieve", { message: "Frage" }, ip)).status, 200);
});

test("a /chat prefix left on the URL does not bypass the limit", async () => {
  const ip = { "X-Forwarded-For": "203.0.113.50" };
  for (let i = 0; i < 3; i++) await post("/api/chat", { message: "Frage" }, ip);
  const res = await post("/chat/api/chat", { message: "Frage" }, ip);
  assert.equal(res.status, 429);
});

test("health is never limited", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await fetch(base + "/api/health")).status, 200);
});

test("too long questions get 413, history is trimmed", async () => {
  const res = await post("/api/chat", { message: "x".repeat(51) }, { "X-Forwarded-For": "198.51.100.1" });
  assert.equal(res.status, 413);
  assert.equal((await res.json()).code, "message_too_long");
  seen.length = 0;
  const history = [1, 2, 3, 4].map((n) => ({ role: "user", content: `turn ${n} ` + "y".repeat(20) }));
  assert.equal((await post("/api/chat", { message: "ok", history }, { "X-Forwarded-For": "198.51.100.2" })).status, 200);
  assert.deepEqual(seen[0].history.map((t) => t.content), ["turn 3 yyy", "turn 4 yyy"]);
});

test("broken and oversized bodies get JSON errors", async () => {
  const bad = await post("/api/chat", "{not json", { "X-Forwarded-For": "198.51.100.3" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, "bad_json");
  const big = await post("/api/chat", { message: "a", pad: "z".repeat(2000) }, { "X-Forwarded-For": "198.51.100.4" });
  assert.equal(big.status, 413);
  assert.equal((await big.json()).code, "too_large");
});

test("only AGENT_MAX_CONCURRENT agent requests run at once", async () => {
  const first = post("/api/agent", { message: "lange Frage" }, { "X-Forwarded-For": "192.0.2.1" });
  while (!releaseAgent) await new Promise((r) => setTimeout(r, 10));
  const second = await post("/api/agent", { message: "noch eine" }, { "X-Forwarded-For": "192.0.2.2" });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).code, "busy");
  releaseAgent();
  assert.equal((await first).status, 200);
  releaseAgent = null;
  const third = post("/api/agent", { message: "danach" }, { "X-Forwarded-For": "192.0.2.3" });
  while (!releaseAgent) await new Promise((r) => setTimeout(r, 10));
  releaseAgent();
  assert.equal((await third).status, 200);
});

test("without TRUST_PROXY, X-Forwarded-For does not pick the bucket", async () => {
  const plain = app(false).listen(0);
  await new Promise((r) => plain.once("listening", r));
  const url = `http://127.0.0.1:${plain.address().port}/api/chat`;
  const send = (xff) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": xff }, body: '{"message":"Frage"}' });
  for (let i = 0; i < 3; i++) assert.equal((await send(`10.0.0.${i}`)).status, 200);
  assert.equal((await send("10.0.0.99")).status, 429); // all came from the same socket address
  plain.close();
});
