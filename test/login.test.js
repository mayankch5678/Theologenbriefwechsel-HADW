// node --test test/editor.test.js — editor mode: THBW login tokens checked
// against a fake THBW API that behaves like the real one (its express.js:
// every request with a token is verified first, 402 for a bad signature or
// an expired token; GET /Mitarbeiter/:id is open and masks the password).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";

process.env.RATE_LIMIT_QUESTIONS = "1";
const { default: express } = await import("express");
const { createEditorAuth } = await import("../server/editor.js");
const { createAbuseGuard } = await import("../server/abuse.js");

const SECRET = "test-secret";
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
function mint(payload, secret = SECRET) {
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 86400, ...payload });
  return `${head}.${body}.${createHmac("sha256", secret).update(`${head}.${body}`).digest("base64url")}`;
}
function verifyJwt(token) {
  const [head, body, sig] = String(token).split(".");
  if (createHmac("sha256", SECRET).update(`${head}.${body}`).digest("base64url") !== sig) throw new Error("invalid signature");
  const p = JSON.parse(Buffer.from(body, "base64url"));
  if (p.exp * 1000 <= Date.now()) throw new Error("jwt expired");
  return p;
}

const accounts = {
  "6b005aa517fb9f3e586eb24a": { name: "Test Redaktion", role: "Admin" },
  "6b005ab8ed7a173ea642f1ba": { name: "Test Gast", role: "Gast" },
  "6b005ab8ed7a173ea642f1bc": { name: "Ehemalig", role: "ausgeschieden" }, // role changed after the login
};
const tokenFor = (id) => mint({ _id: id, role: { v: "Admin" }, name: { v: "aus dem Token" } });

let hits = 0;
let verifies = true; // false: an API that stopped checking tokens
let thbw;
let base;
before(async () => {
  const api = express();
  api.use((req, res, next) => {
    hits++;
    const token = req.headers["x-access-token"];
    if (!token || !verifies) return next();
    try {
      req.decoded = verifyJwt(token);
      next();
    } catch (err) {
      res.status(402).json({ success: false, message: err.message, text: "Failed to authenticate token." });
    }
  });
  api.get("/api/v1/Mitarbeiter/:id", (req, res) => {
    const a = accounts[req.params.id];
    if (!a) return res.status(404).json({ error: true, message: "nicht gefunden" });
    res.json({ _id: req.params.id, name: { v: a.name }, short: { v: "TR" }, role: { v: a.role }, password: { v: "****" } });
  });
  thbw = api.listen(0);
  await new Promise((r) => thbw.once("listening", r));
  base = `http://127.0.0.1:${thbw.address().port}/api/v1`;
});
after(() => thbw.close());

test("a valid editor token gives editor mode with the current account; the answer is cached", async () => {
  const auth = createEditorAuth({ apiUrl: base });
  const token = tokenFor("6b005aa517fb9f3e586eb24a");
  hits = 0;
  assert.deepEqual(await auth.verify(token), { editor: { name: "Test Redaktion", role: "Admin" }, loggedIn: true });
  assert.equal(hits, 2); // the token, and the same token with a broken signature
  await auth.verify(token);
  assert.equal(hits, 2);
});

test("roles: Gast is logged in but no editor; a departed account is a guest at once", async () => {
  const auth = createEditorAuth({ apiUrl: base });
  assert.deepEqual(await auth.verify(tokenFor("6b005ab8ed7a173ea642f1ba")), { editor: null, loggedIn: true, reason: "role" });
  // the token still says Admin; the THBW account says ausgeschieden
  assert.deepEqual(await auth.verify(tokenFor("6b005ab8ed7a173ea642f1bc")), { editor: null, loggedIn: false, reason: "role" });
});

test("forged, expired and malformed tokens are guests", async () => {
  const auth = createEditorAuth({ apiUrl: base });
  const forged = mint({ _id: "6b005aa517fb9f3e586eb24a" }, "guessed-secret");
  assert.equal((await auth.verify(forged)).editor, null);
  assert.equal((await auth.verify(forged)).reason, "refused");
  hits = 0;
  const expired = mint({ _id: "6b005aa517fb9f3e586eb24a", exp: Math.floor(Date.now() / 1000) - 60 });
  assert.deepEqual(await auth.verify(expired), { editor: null, loggedIn: false, reason: "expired" });
  assert.deepEqual(await auth.verify("not.a.token!"), { editor: null, loggedIn: false, reason: "malformed" });
  assert.equal(hits, 0); // neither reached the THBW API
  // a role claimed in the token does not count: an unknown account is refused
  assert.equal((await auth.verify(mint({ _id: "0123456789abcdef01234567", role: { v: "Admin" } }))).editor, null);
});

test("an API that accepts a broken signature, or no API at all, means guest", async () => {
  verifies = false;
  try {
    const auth = createEditorAuth({ apiUrl: base });
    const session = await auth.verify(tokenFor("6b005aa517fb9f3e586eb24a"));
    assert.equal(session.editor, null);
    assert.equal(auth.stats().errors, 1);
  } finally {
    verifies = true;
  }
  const down = createEditorAuth({ apiUrl: "http://127.0.0.1:9/api/v1" });
  assert.equal((await down.verify(tokenFor("6b005aa517fb9f3e586eb24a"))).editor, null);
  const off = createEditorAuth({ apiUrl: "" });
  assert.deepEqual(await off.verify(tokenFor("6b005aa517fb9f3e586eb24a")), { editor: null, loggedIn: false, reason: "off" });
});

test("behind the guard, an editor has no question limit; a guest has", async () => {
  const auth = createEditorAuth({ apiUrl: base });
  const guard = createAbuseGuard();
  const app = express();
  app.use(express.json());
  app.use(auth.middleware);
  app.use(guard.middleware);
  app.post("/api/agent", (req, res) => res.json({ editor: req.editor }));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const url = `http://127.0.0.1:${server.address().port}/api/agent`;
  const ask = (headers = {}) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: '{"message":"Frage"}' });
  try {
    const editor = { "x-access-token": tokenFor("6b005aa517fb9f3e586eb24a") };
    for (let i = 0; i < 3; i++) {
      const res = await ask(editor);
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).editor, { name: "Test Redaktion", role: "Admin" });
    }
    // a forged token is a guest: device cookie first, then limit 1
    const forged = { "x-access-token": mint({ _id: "6b005aa517fb9f3e586eb24a" }, "guessed-secret") };
    const first = await ask(forged);
    assert.equal(first.status, 403);
    const cookie = first.headers.get("set-cookie").split(";")[0];
    assert.equal((await ask({ ...forged, cookie })).status, 200);
    assert.equal((await ask({ ...forged, cookie })).status, 429);
  } finally {
    server.close();
  }
});
