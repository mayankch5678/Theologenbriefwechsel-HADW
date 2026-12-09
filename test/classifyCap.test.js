// node --test test/classifyCap.test.js — the public cap of classify_letters,
// with a stub model (no network).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClassifier } from "../server/classify.js";

const records = Array.from({ length: 40 }, (_, i) => ({
  id: String(10000 + i),
  long: `Brief ${i}`,
  senders: [`Absender ${i % 4}`],
  regest: `Regest ${i}: der Absender äußert sich zur Sache.`,
  regestSynthetic: false,
  sichtbar: "offen",
}));
const publicIndices = records.map((_, i) => i);
const criterion = "Äußert sich der Absender zur Sache?";
const labels = [
  { name: "ja", description: "äußert sich" },
  { name: "nein", description: "äußert sich nicht" },
];

// Answers every letter with "ja" and a quote; counts the letters it was sent.
function stubLlm() {
  const llm = { provider: "stub", model: "stub-model", extra: {}, sent: 0 };
  llm.client = {
    chat: {
      completions: {
        create: async ({ messages }) => {
          const ids = [...messages[1].content.matchAll(/### Brief (\d+)/g)].map((m) => m[1]);
          llm.sent += ids.length;
          return { choices: [{ message: { content: JSON.stringify({ ergebnisse: ids.map((id) => ({ id, label: "ja", zitat: "äußert sich" })) }) } }] };
        },
      },
    },
  };
  return llm;
}

async function setup() {
  const dataDir = await mkdtemp(path.join(tmpdir(), "classify-cap-"));
  const llm = stubLlm();
  const classifier = createClassifier({ records, dataDir, llms: [llm], fieldValues: (r) => r.senders });
  return { dataDir, llm, classifier };
}

test("a new criterion over more letters than the cap is refused without a model call", async () => {
  const { dataDir, llm, classifier } = await setup();
  const out = await classifier.classify({ criterion, labels, indices: publicIndices, maxNew: 10 });
  assert.equal(out.status, "nicht_verfuegbar");
  assert.match(out.hinweis, /höchstens 10/);
  assert.equal(llm.sent, 0);
  assert.deepEqual(classifier.jobs(), []);
  await rm(dataDir, { recursive: true });
});

test("a scope within the cap is classified at once", async () => {
  const { dataDir, llm, classifier } = await setup();
  const out = await classifier.classify({ criterion, labels, indices: publicIndices.slice(0, 8), maxNew: 10, min_letters: 1 });
  assert.equal(out.status, "fertig");
  assert.equal(out.klassifiziert, 8);
  assert.equal(llm.sent, 8);
  await rm(dataDir, { recursive: true });
});

test("a cached criterion answers above the cap; a cache with gaps answers as partial", async () => {
  const { dataDir, llm, classifier } = await setup();
  // full run with the cap lifted (what the offline top-up does)
  const full = await classifier.classify({ criterion, labels, indices: publicIndices.slice(0, 38), maxNew: Infinity, min_letters: 1 });
  assert.equal(full.klassifiziert, 38);
  const before = llm.sent;
  // two letters more than the cache holds, cap 1: 38 of 40 cached = 95 % -> partial, no call
  const partial = await classifier.classify({ criterion, labels, indices: publicIndices, maxNew: 1, min_letters: 1 });
  assert.equal(partial.status, "teilweise");
  assert.equal(partial.klassifiziert, 38);
  assert.equal(partial.ausstehend, 2);
  assert.equal(llm.sent, before);
  // within the cap, the two missing letters are read and the answer is complete
  const done = await classifier.classify({ criterion, labels, indices: publicIndices, maxNew: 5, min_letters: 1 });
  assert.equal(done.status, "fertig");
  assert.equal(done.klassifiziert, 40);
  assert.equal(llm.sent, before + 2);
  await rm(dataDir, { recursive: true });
});

test("a reworded criterion reuses the cache instead of counting as new", async () => {
  const { dataDir, llm, classifier } = await setup();
  await classifier.classify({ criterion, labels, indices: publicIndices, maxNew: Infinity, min_letters: 1 });
  const before = llm.sent;
  const out = await classifier.classify({ criterion: "Äußert sich der Absender hier zur Sache?", labels, indices: publicIndices, maxNew: 0, min_letters: 1 });
  assert.equal(out.status, "fertig");
  assert.equal(out.klassifiziert, 40);
  assert.equal(llm.sent, before);
  await rm(dataDir, { recursive: true });
});

test("a logged-in visitor's archive-wide run is offered, never started by the call, and starts on confirmation", async () => {
  const { dataDir, llm, classifier } = await setup();
  const { CONFIRM } = await import("../server/classify.js");
  // SYNC_MAX is 300 by default; a set of 40 runs at once, so lower it through a scope larger than SYNC_MAX
  const many = Array.from({ length: classifier.SYNC_MAX + 20 }, (_, i) => ({ id: String(50000 + i), long: `Brief ${i}`, senders: ["A"], regest: `Regest ${i}: äußert sich.`, regestSynthetic: false, sichtbar: i % 2 ? "intern" : "offen" }));
  const big = createClassifier({ records: many, scopeName: "all", dataDir, llms: [llm], fieldValues: (r) => r.senders });
  const idx = many.map((_, i) => i);
  const out = await big.classify({ criterion, labels, indices: idx, maxNew: Infinity, confirm: true });
  assert.equal(out.status, "bestaetigung_noetig");
  assert.equal(out.neu_zu_lesen, many.length);
  assert.ok(out.geschaetzte_dauer_min >= 1);
  const offer = out[CONFIRM];
  assert.equal(offer.briefe, many.length);
  assert.equal(JSON.stringify(out).includes(offer.id), false); // the model never sees the id
  assert.equal(llm.sent, 0);
  assert.deepEqual(big.jobs(), []);
  // an unknown id starts nothing
  assert.equal((await big.start("00000000-0000-0000-0000-000000000000")).error, "expired");
  // the confirmation starts it; a second click joins the running job
  const started = await big.start(offer.id);
  assert.equal(started.job.total, many.length);
  while (big.jobs().some((j) => !j.finished)) await new Promise((r) => setTimeout(r, 20));
  assert.equal(llm.sent, many.length);
  // the cached criterion now answers at once, without an offer
  const again = await big.classify({ criterion, labels, indices: idx, maxNew: Infinity, confirm: true, min_letters: 1 });
  assert.equal(again.status, "fertig");
  assert.equal(again.klassifiziert, many.length);
  assert.equal(again[CONFIRM], undefined);
  // the guests' cache dir is untouched: scopes never share files
  const guest = createClassifier({ records: many, scopeName: "public", dataDir, llms: [llm], fieldValues: (r) => r.senders });
  const g = await guest.classify({ criterion, labels, indices: idx.filter((i) => many[i].sichtbar === "offen"), maxNew: 10 });
  assert.equal(g.status, "nicht_verfuegbar");
  await rm(dataDir, { recursive: true });
});

test("a cache covering most of the scope answers as partial and offers the rest", async () => {
  const { dataDir, llm, classifier } = await setup();
  const { CONFIRM } = await import("../server/classify.js");
  const many = Array.from({ length: 4000 }, (_, i) => ({ id: String(60000 + i), long: `Brief ${i}`, senders: ["A"], regest: `Regest ${i}`, regestSynthetic: false, sichtbar: "offen" }));
  const c = createClassifier({ records: many, scopeName: "all", dataDir, llms: [llm], fieldValues: (r) => r.senders });
  const idx = many.map((_, i) => i);
  // fill 3,600 of 4,000 (90 %) offline
  await c.classify({ criterion, labels, indices: idx.slice(0, 3600), maxNew: Infinity, wait: true });
  while (c.jobs().some((j) => !j.finished)) await new Promise((r) => setTimeout(r, 20));
  const sent = llm.sent;
  const out = await c.classify({ criterion, labels, indices: idx, maxNew: Infinity, confirm: true, min_letters: 1 });
  assert.equal(out.status, "teilweise");
  assert.equal(out.klassifiziert, 3600);
  assert.equal(out[CONFIRM].briefe, 400);
  assert.equal(out[CONFIRM].ergaenzung, true);
  assert.match(out.hinweis, /Auswertung starten/);
  assert.equal(llm.sent, sent);
  await rm(dataDir, { recursive: true });
});
