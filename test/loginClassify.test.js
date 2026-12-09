// node --test test/loginClassify.test.js — the agent of logged-in visitors
// may run a classify_letters criterion that the guests' agent may not
// (CLASSIFY_PUBLIC_MAX), and their caches stay apart; driven through
// agent.run with a scripted chat model and a local fake batch model.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// The fake batch model labels every letter it is sent "ja", with a quote.
let sent = 0;
const batch = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw);
    const ids = [...body.messages[1].content.matchAll(/### Brief (\d+)/g)].map((m) => m[1]);
    sent += ids.length;
    const content = JSON.stringify({ ergebnisse: ids.map((id) => ({ id, label: "ja", zitat: "äußert sich" })) });
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "stub", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
  });
});
await new Promise((r) => batch.listen(0, "127.0.0.1", r));
process.env.CLASSIFY_PUBLIC_MAX = "5";
process.env.LLM_BATCH_PROVIDER = "custom";
process.env.LLM_BASE_URL = `http://127.0.0.1:${batch.address().port}`;
process.env.LLM_API_KEY = "test";
process.env.CHAT_MODEL = "stub";
const { createAgent } = await import("../server/agent.js");

const records = Array.from({ length: 20 }, (_, i) => ({
  id: String(20000 + i),
  url: "u",
  long: `Brief ${i}`,
  senders: [`Absender ${i % 3}`],
  recipients: ["Empfänger"],
  dateIso: "1560-01-01",
  regest: `Regest ${i}: der Absender äußert sich zur Sache.`,
  regestSynthetic: false,
  keywordSubjects: [],
  sichtbar: "offen",
}));
const normalize = (s) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
const classifyCall = {
  index: 0,
  id: "c1",
  type: "function",
  function: { name: "classify_letters", arguments: JSON.stringify({ criterion: "Äußert sich der Absender zur Sache?", labels: [{ name: "ja", description: "äußert sich" }, { name: "nein", description: "äußert sich nicht" }], min_letters: 1 }) },
};
// Every run: one classify_letters call over all 20 letters, then an answer.
function chatClient() {
  let n = 0;
  return {
    chat: {
      completions: {
        async create() {
          const reply = n++ % 2 === 0 ? [classifyCall] : ["Antwort."];
          return {
            async *[Symbol.asyncIterator]() {
              for (const d of reply) yield { choices: [{ delta: typeof d === "string" ? { content: d } : { tool_calls: [d] } }] };
            },
          };
        },
      },
    },
  };
}

let dataDir;
let guest;
let user;
const make = (scope, dir) => createAgent({ scope, records, indices: records.map((_, i) => i), dataDir: dir, hybridSearch: async () => ({ hits: [], retrieved: {} }), client: chatClient(), model: "stub", extractCitedIds: () => [], normalize });
before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "login-classify-"));
  guest = await make("public", dataDir);
  user = await make("all", dataDir);
});
after(async () => {
  batch.close();
  await rm(dataDir, { recursive: true });
});

const classifyResult = (out) => out.trace.find((t) => t.tool === "classify_letters").summary;

test("a guest cannot start a run over more uncached regests than the cap", async () => {
  const out = await guest.run("Wer äußert sich zur Sache?");
  assert.match(classifyResult(out), /^nicht_verfuegbar/);
  assert.equal(sent, 0);
});

test("a logged-in visitor can (a small set runs at once); the caches of the two scopes stay apart", async () => {
  const out = await user.run("Wer äußert sich zur Sache?");
  assert.match(classifyResult(out), /^fertig: 20\/20 klassifiziert/);
  assert.equal(sent, 20);
  const again = await user.run("Wer äußert sich zur Sache?");
  assert.match(classifyResult(again), /^fertig: 20\/20 klassifiziert/);
  assert.equal(sent, 20); // from the cache, no further model call
  // the guests' agent does not read the logged-in cache
  assert.match(classifyResult(await guest.run("Wer äußert sich zur Sache?")), /^nicht_verfuegbar/);
  assert.equal(sent, 20);
});

test("nothing in the call can make the guests' agent a logged-in one", async () => {
  const out = await guest.run("Wer äußert sich zur Sache?", [], { editor: true, loggedIn: true });
  assert.match(classifyResult(out), /^nicht_verfuegbar/);
});
