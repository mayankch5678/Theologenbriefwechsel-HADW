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
  const classifier = createClassifier({ records, publicIndices, dataDir, llms: [llm], fieldValues: (r) => r.senders });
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
