// Checks a full data dir (every letter, offen and intern; the service needs
// one since logged-in visitors search all letters, decided 2026-11-27)
// against MongoDB (read-only) before the service may use it:
//
//   1. visibility: every letter of corpus.jsonl exists in MongoDB with the
//      same sichtbar value, and every MongoDB letter is in the corpus. The
//      guest scope is the corpus' offen letters, so this is what keeps an
//      intern letter out of it.
//   2. guest scope: the same check the server runs at startup
//      (server/scope.js): built from the corpus, with references to
//      non-public letters masked, it holds no intern letter and no reference
//      to one, across records, transcriptions, commentary and passages
//   3. classify caches: classify/public/ holds only offen letters; every
//      cache file of both scopes only letters of the corpus
//   4. layout: one vector per corpus line and per passage; derived files
//      describe only letters of the corpus
//
// Exit 1 on any finding. Writes DATA_DIR/data-check.json with the counts
// (no ids), which /api/health reports.
//
//   DATA_DIR=... node scripts/checkData.js

import { MongoClient } from "mongodb";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../server/config.js";
import { buildGuestView, checkGuestView } from "../server/scope.js";
import { readJsonl } from "./publicData.js";

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017";

async function main() {
  const client = new MongoClient(MONGO_URI, { readPreference: "primary", serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const sichtbarOf = new Map();
  for await (const d of client.db("letters").collection("briefs").find({}, { projection: { "short.v": 1, "sichtbar.v": 1 } })) {
    if (d.short?.v) sichtbarOf.set(String(d.short.v), d.sichtbar?.v || "unbekannt");
  }
  await client.close();
  const offenInDb = [...sichtbarOf.values()].filter((v) => v === "offen").length;
  console.log(`MongoDB: ${sichtbarOf.size} letters, ${offenInDb} offen. Checking ${DATA_DIR}`);

  const failures = [];
  const fail = (msg) => failures.push(msg);
  const counts = {};

  const corpus = await readJsonl(path.join(DATA_DIR, "corpus.jsonl"));
  if (!corpus.length) {
    console.error("no corpus.jsonl in DATA_DIR");
    process.exit(1);
  }
  const meta = existsSync(path.join(DATA_DIR, "corpus.meta.json")) ? JSON.parse(await readFile(path.join(DATA_DIR, "corpus.meta.json"), "utf8")) : {};
  if (meta.publicOnly) fail("corpus.meta.json: a public-only build; the service needs a full build");

  // 1. visibility
  const corpusIds = new Set(corpus.map((r) => String(r.id)));
  let mismatch = 0;
  let unknown = 0;
  for (const r of corpus) {
    const db = sichtbarOf.get(String(r.id));
    if (db === undefined) unknown++;
    else if (db !== r.sichtbar) mismatch++;
  }
  const missing = [...sichtbarOf.keys()].filter((id) => !corpusIds.has(id)).length;
  if (unknown) fail(`corpus.jsonl: ${unknown} letters unknown to MongoDB`);
  if (mismatch) fail(`corpus.jsonl: ${mismatch} letters whose sichtbar differs from MongoDB (rebuild the corpus)`);
  if (missing) fail(`corpus.jsonl: ${missing} MongoDB letters missing (rebuild the corpus)`);
  if (corpusIds.size !== corpus.length) fail("corpus.jsonl: duplicate ids");
  counts.letters = corpus.length;
  counts.offen = corpus.filter((r) => r.sichtbar === "offen").length;

  // 2. guest scope, as the server builds and checks it
  const view = buildGuestView(corpus);
  const fulltext = await readJsonl(path.join(DATA_DIR, "fulltext.jsonl"));
  const chunks = await readJsonl(path.join(DATA_DIR, "chunks.jsonl"));
  const texts = [];
  for (const r of fulltext) {
    if (!view.publicIds.has(String(r.id))) continue;
    texts.push([`fulltext ${r.id}`, view.mask(r.volltext) || ""], [`fulltext ${r.id}`, view.mask(r.erlaeuterung) || ""]);
  }
  for (const c of chunks) if (view.publicIds.has(String(c.letterId))) texts.push([`chunk ${c.chunkId}`, view.mask(c.text) || ""]);
  try {
    counts.guestScope = checkGuestView({ records: corpus, view, texts });
  } catch (err) {
    fail(err.message);
  }
  if (view.indices.length !== offenInDb) fail(`guest scope: ${view.indices.length} letters, MongoDB has ${offenInDb} offen`);

  // 3. classify caches
  const classifyRoot = path.join(DATA_DIR, "classify");
  counts.classify = {};
  for (const scope of ["public", "all"]) {
    const dir = path.join(classifyRoot, scope);
    if (!existsSync(dir)) continue;
    for (const f of (await readdir(dir)).filter((f) => f.endsWith(".jsonl"))) {
      const ids = (await readJsonl(path.join(dir, f))).map((d) => String(d.id));
      const outside = ids.filter((id) => !corpusIds.has(id)).length;
      const notOffen = scope === "public" ? ids.filter((id) => !view.publicIds.has(id)).length : 0;
      if (outside) fail(`classify/${scope}/${f}: ${outside} letters not in the corpus`);
      if (notOffen) fail(`classify/${scope}/${f}: ${notOffen} letters that are not offen`);
      counts.classify[`${scope}/${f}`] = ids.length;
    }
  }
  if (existsSync(classifyRoot)) {
    const legacy = (await readdir(classifyRoot)).filter((f) => f.endsWith(".jsonl"));
    if (legacy.length) fail(`classify/: ${legacy.length} cache files outside public/ and all/ (old layout; scripts/carryOver.js moves them)`);
  }

  // 4. layout
  const outsideCorpus = (name, ids) => {
    const n = ids.filter((id) => !corpusIds.has(id)).length;
    if (n) fail(`${name}: ${n} letters that are not in corpus.jsonl`);
  };
  outsideCorpus("fulltext.jsonl", fulltext.map((r) => String(r.id)));
  outsideCorpus("chunks.jsonl", chunks.map((c) => String(c.letterId)));
  outsideCorpus("regest-check.jsonl", (await readJsonl(path.join(DATA_DIR, "regest-check.jsonl"))).map((d) => String(d.id)));
  for (const [base, count] of [["embeddings", corpus.length], ["chunk_embeddings", chunks.length]]) {
    const metaFile = path.join(DATA_DIR, `${base}.meta.json`);
    if (!existsSync(metaFile)) continue;
    const m = JSON.parse(await readFile(metaFile, "utf8"));
    const bytes = (await stat(path.join(DATA_DIR, `${base}.bin`))).size;
    if (m.count !== count || bytes !== count * m.dim * 4) fail(`${base}: ${bytes / (m.dim * 4)} vectors, meta ${m.count}, expected ${count}`);
  }

  const result = { ok: failures.length === 0, checkedAt: new Date().toISOString(), failures: failures.length, ...counts };
  await writeFile(path.join(DATA_DIR, "data-check.json"), JSON.stringify(result, null, 1) + "\n");
  console.log(`  letters ${counts.letters} (offen ${counts.offen}); guest scope ${counts.guestScope ? `${counts.guestScope.letters} letters, ${counts.guestScope.texts} texts checked` : "FAILED"}`);
  for (const [name, n] of Object.entries(counts.classify)) console.log(`  classify/${name.padEnd(30)} ${n} rows`);
  if (failures.length) {
    console.error(`\nFAILED (${failures.length}):\n  ${failures.slice(0, 30).join("\n  ")}`);
    process.exit(1);
  }
  console.log(`\nOK: visibility matches MongoDB; the guest scope holds no intern letter and no reference to one.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
