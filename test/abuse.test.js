// node --test test/abuse.test.js — the abuse guard in front of a stub app:
// question limits per device (cookie), not per IP address; the agent
// concurrency cap; size limits.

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

function app({ trust = false, editorHeader = false } = {}) {
  const guard = createAbuseGuard();
  const a = express();
  a.set("trust proxy", trust);
  a.use(express.json({ limit: "1kb" }));
  a.use(guard.bodyErrors);
  // stands in for server/editor.js, which sets req.editor from a verified token
  if (editorHeader) a.use((req, res, next) => ((req.editor = req.get("x-test-editor") ? { name: "R", role: "Admin" } : null), next()));
  a.use(guard.middleware);
  a.get("/api/health", (req, res) => res.json({ ok: true }));
  for (const p of ["/api/chat", "/chat/api/chat"]) {
    a.post(p, (req, res) => {
      seen.push(req.body);
      res.json({ ok: true });
    });
  }
  a.post("/api/retrieve", (req, res) => res.json({ ok: true }));
  a.post("/api/agent", (req, res) => {
    releaseAgent = () => res.json({ ok: true });
  });
  return a;
}
async function listen(a) {
  const s = a.listen(0);
  await new Promise((r) => s.once("listening", r));
  return { s, url: `http://127.0.0.1:${s.address().port}` };
}

const post = (path, body, headers = {}, at = base) =>
  fetch(at + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
// A browser's first question: refused, with the device cookie to send again.
async function newDevice(at = base, path = "/api/chat", headers = {}) {
  const res = await post(path, { message: "Frage" }, headers, at);
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, "device_required");
  const set = res.headers.get("set-cookie");
  return { cookie: set.split(";")[0], set };
}

before(async () => {
  ({ s: server, url: base } = await listen(app()));
});
after(() => server.close());

test("the first question sets a session cookie for the device and is refused, so a script without cookies gets nothing", async () => {
  const res = await post("/api/chat", { message: "Frage" });
  assert.equal(res.status, 403);
  const body = await res.json();
  assert.equal(body.code, "device_required");
  assert.match(body.error, /technisch notwendiges Cookie/);
  const set = res.headers.get("set-cookie");
  assert.match(set, /^thbw_device=[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{22}; Path=\/; HttpOnly; SameSite=Strict$/); // session cookie, no Secure over http
  assert.ok(!/Max-Age|Expires/i.test(set));
  // without the cookie, every further attempt is refused the same way
  for (let i = 0; i < 3; i++) assert.equal((await post("/api/chat", { message: "Frage" })).status, 403);
});

test("questions are limited per device, with a German message and Retry-After", async () => {
  const { cookie } = await newDevice();
  for (let i = 0; i < 3; i++) assert.equal((await post("/api/chat", { message: "Frage" }, { cookie })).status, 200);
  const res = await post("/api/chat", { message: "Frage" }, { cookie });
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) > 0);
  const body = await res.json();
  assert.equal(body.code, "rate_limited");
  assert.match(body.error, /Zu viele Anfragen/);
  // another browser at the same address (the institute's shared IP) has its own budget
  const other = await newDevice();
  assert.equal((await post("/api/chat", { message: "Frage" }, { cookie: other.cookie })).status, 200);
  // the retrieve endpoint has its own budget too
  assert.equal((await post("/api/retrieve", { message: "Frage" }, { cookie })).status, 200);
});

test("the address plays no part: a new X-Forwarded-For does not reset a device", async () => {
  const { s, url } = await listen(app({ trust: "loopback" }));
  try {
    const { cookie } = await newDevice(url);
    for (let i = 0; i < 3; i++) assert.equal((await post("/api/chat", { message: "Frage" }, { cookie, "X-Forwarded-For": `203.0.113.${i}` }, url)).status, 200);
    assert.equal((await post("/api/chat", { message: "Frage" }, { cookie, "X-Forwarded-For": "198.51.100.9" }, url)).status, 429);
  } finally {
    s.close();
  }
});

test("a forged or altered cookie is no device", async () => {
  const { cookie } = await newDevice();
  const [name, value] = cookie.split("=");
  const [id] = value.split(".");
  for (const fake of [`${name}=${id}.${"A".repeat(22)}`, `${name}=${"B".repeat(22)}.${value.split(".")[1]}`, `${name}=x`]) {
    const res = await post("/api/chat", { message: "Frage" }, { cookie: fake });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, "device_required");
  }
});

test("the cookie path is the chatbot's: /chat/ via the prefix or nginx's X-Forwarded-Prefix; Secure behind an HTTPS proxy", async () => {
  assert.match((await newDevice(base, "/chat/api/chat")).set, /; Path=\/chat\/;/);
  assert.match((await newDevice(base, "/api/chat", { "X-Forwarded-Prefix": "/chat" })).set, /; Path=\/chat\/;/);
  assert.match((await newDevice(base, "/api/chat", { "X-Forwarded-Prefix": "/chat; Domain=evil" })).set, /; Path=\/;/); // not a path: ignored
  const { s, url } = await listen(app({ trust: "loopback" }));
  try {
    assert.match((await newDevice(url, "/api/chat", { "X-Forwarded-Proto": "https" })).set, /; Secure$/);
  } finally {
    s.close();
  }
});

test("a /chat prefix left on the URL does not bypass the limit", async () => {
  const { cookie } = await newDevice();
  for (let i = 0; i < 3; i++) await post("/api/chat", { message: "Frage" }, { cookie });
  assert.equal((await post("/chat/api/chat", { message: "Frage" }, { cookie })).status, 429);
});

test("editors need no device and have no question limit", async () => {
  const { s, url } = await listen(app({ editorHeader: true }));
  try {
    for (let i = 0; i < 6; i++) assert.equal((await post("/api/chat", { message: "Frage" }, { "x-test-editor": "1" }, url)).status, 200);
    assert.equal((await post("/api/chat", { message: "Frage" }, {}, url)).status, 403); // a guest at the same address
  } finally {
    s.close();
  }
});

test("with the limits off (development, the refresh script's eval) no cookie is needed", async () => {
  const saved = process.env.RATE_LIMIT_QUESTIONS;
  process.env.RATE_LIMIT_QUESTIONS = "0";
  const { s, url } = await listen(app());
  process.env.RATE_LIMIT_QUESTIONS = saved;
  try {
    for (let i = 0; i < 5; i++) assert.equal((await post("/api/chat", { message: "Frage" }, {}, url)).status, 200);
  } finally {
    s.close();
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
  const { cookie } = await newDevice();
  const history = [1, 2, 3, 4].map((n) => ({ role: "user", content: `turn ${n} ` + "y".repeat(20) }));
  assert.equal((await post("/api/chat", { message: "ok", history }, { cookie })).status, 200);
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

test("only AGENT_MAX_CONCURRENT agent requests run at once, whatever the device", async () => {
  const a = await newDevice(base, "/api/agent");
  const b = await newDevice(base, "/api/agent");
  const first = post("/api/agent", { message: "lange Frage" }, { cookie: a.cookie });
  while (!releaseAgent) await new Promise((r) => setTimeout(r, 10));
  const second = await post("/api/agent", { message: "noch eine" }, { cookie: b.cookie });
  assert.equal(second.status, 429);
  assert.equal((await second.json()).code, "busy");
  releaseAgent();
  assert.equal((await first).status, 200);
  releaseAgent = null;
  const third = post("/api/agent", { message: "danach" }, { cookie: b.cookie });
  while (!releaseAgent) await new Promise((r) => setTimeout(r, 10));
  releaseAgent();
  assert.equal((await third).status, 200);
});
