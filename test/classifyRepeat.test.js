// node --test test/classifyRepeat.test.js — once classify_letters has met a
// running background job, a further call in the same answer does not query
// again but tells the model to answer with the interim result (Qwen polled
// eight times in one run, 2026-11-21). The job itself was confirmed by the
// visitor before (server/classify.js start()).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Slow fake batch model: the background job is still running when the
// scripted chat model asks again.
let requests = 0;
const batch = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    requests++;
    const ids = [...JSON.parse(raw).messages[1].content.matchAll(/### Brief (\d+)/g)].map((m) => m[1]);
    const content = JSON.stringify({ ergebnisse: ids.map((id) => ({ id, label: "ja", zitat: "äußert sich" })) });
    setTimeout(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "stub", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] }));
    }, 300);
  });
});
await new Promise((r) => batch.listen(0, "127.0.0.1", r));
process.env.CLASSIFY_SYNC_MAX = "5"; // 20 letters: a background job
process.env.CLASSIFY_PUBLIC_MAX = "off";
process.env.CLASSIFY_BATCH = "10";
process.env.LLM_BATCH_PROVIDER = "custom";
process.env.LLM_BASE_URL = `http://127.0.0.1:${batch.address().port}`;
process.env.LLM_API_KEY = "test";
process.env.CHAT_MODEL = "stub";
const { createAgent } = await import("../server/agent.js");
const { CONFIRM } = await import("../server/classify.js");

const records = Array.from({ length: 20 }, (_, i) => ({
  id: String(30000 + i), url: "u", long: `Brief ${i}`, senders: ["Absender"], recipients: ["Empfänger"], dateIso: "1570-01-01",
  regest: `Regest ${i}: der Absender äußert sich.`, regestSynthetic: false, keywordSubjects: [], sichtbar: "offen",
}));
const call = (id) => ({ index: 0, id, type: "function", function: { name: "classify_letters", arguments: JSON.stringify({ criterion: "Äußert sich der Absender?", labels: [{ name: "ja", description: "äußert sich" }, { name: "nein", description: "äußert sich nicht" }] }) } });
const script = [[call("c1")], [call("c2")], [call("c3")], ["Zwischenstand."]];
let n = 0;
const client = {
  chat: { completions: { async create() {
    const reply = script[n++] || ["(no more script)"];
    return { async *[Symbol.asyncIterator]() { for (const d of reply) yield { choices: [{ delta: typeof d === "string" ? { content: d } : { tool_calls: [d] } }] }; } };
  } } },
};

const dataDir = await mkdtemp(path.join(tmpdir(), "classify-repeat-"));
after(async () => {
  batch.close();
  await rm(dataDir, { recursive: true });
});

test("a repeated call during a running job is answered from the first result, without a new query", async () => {
  const agent = await createAgent({ scope: "all", records, indices: records.map((_, i) => i), dataDir, hybridSearch: async () => ({ hits: [], retrieved: {} }), client, model: "stub", extractCitedIds: () => [], normalize: (s) => s.toLowerCase() });
  // offered, then confirmed: the job runs
  const offered = await agent.tools.classify_letters(JSON.parse(call("c0").function.arguments), { loggedIn: true });
  assert.equal(offered.status, "bestaetigung_noetig");
  assert.equal(requests, 0);
  assert.ok((await agent.startClassify(offered[CONFIRM].id)).job);
  const out = await agent.run("Wer äußert sich?");
  const summaries = out.trace.map((t) => t.summary);
  assert.equal(summaries.length, 3);
  assert.ok(summaries.every((s) => s.startsWith("laeuft")), summaries.join(" | "));
  assert.equal(out.answer, "Zwischenstand.");
  // the job itself runs once: 2 batches of 10 letters, however often the model asked
  while (agent.jobs().some((j) => !j.finished)) await new Promise((r) => setTimeout(r, 50));
  assert.equal(requests, 2);
  assert.equal(agent.jobs()[0].done, 20);
});
