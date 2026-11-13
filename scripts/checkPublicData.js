// Proves that DATA_DIR holds nothing of a letter that is not public. Reads
// the visibility of every letter from MongoDB (read-only) and checks every
// file in DATA_DIR, recursively:
//
//   1. id fields: every letter id in corpus, fulltext, chunks, classify caches
//      and regest findings belongs to a letter that is `offen` in MongoDB
//   2. references: no "Brief-ID 12345"-style reference to a non-public letter
//      in any text
//   3. every other 5-digit number, in text and in the binary vector files, is
//      compared with the non-public ids; matches that are not references
//      (bibliographic numbers such as "VD16 ZV 24459") are listed with their
//      context for review and do not fail the check
//   4. layout: one vector per corpus line and per chunk, corpus all `offen`
//
// Exit 1 on any finding in 1, 2 or 4. Writes DATA_DIR/public-check.json with
// the counts (no ids).
//
//   PUBLIC_ONLY=1 DATA_DIR=... node scripts/checkPublicData.js

import { MongoClient } from "mongodb";
import { readFile, readdir, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../server/config.js";
import { referencedIds } from "./publicData.js";

const MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017";
const ID_RUN = /(?<![0-9A-Za-z])(\d{5})(?![0-9A-Za-z])/g;

async function walk(dir) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

async function main() {
  const client = new MongoClient(MONGO_URI, { readPreference: "primary", serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const offenIds = new Set();
  const hiddenIds = new Set();
  for await (const d of client.db("letters").collection("briefs").find({}, { projection: { "short.v": 1, "sichtbar.v": 1 } })) {
    if (!d.short?.v) continue;
    (d.sichtbar?.v === "offen" ? offenIds : hiddenIds).add(String(d.short.v));
  }
  await client.close();
  console.log(`MongoDB: ${offenIds.size} offen, ${hiddenIds.size} not public. Checking ${DATA_DIR}`);

  const failures = [];
  const coincidences = [];
  const files = {};
  const rel = (f) => path.relative(DATA_DIR, f);
  const fail = (msg) => failures.push(msg);

  // --- layout and id fields of the known files ------------------------------
  const lines = async (f) => (existsSync(f) ? (await readFile(f, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)) : null);
  const corpus = await lines(path.join(DATA_DIR, "corpus.jsonl"));
  if (!corpus) {
    console.error("no corpus.jsonl in DATA_DIR");
    process.exit(1);
  }
  const corpusIds = new Set(corpus.map((r) => String(r.id)));
  const idCheck = (name, ids) => {
    let bad = 0;
    for (const id of ids) {
      if (hiddenIds.has(id) || !offenIds.has(id)) {
        bad++;
        if (bad <= 5) fail(`${name}: letter ${hiddenIds.has(id) ? "not public" : "unknown to MongoDB"} (${id})`);
      }
    }
    files[name] = { ...(files[name] || {}), rows: ids.length, idFieldHits: bad };
  };
  idCheck("corpus.jsonl", [...corpusIds]);
  const notOffen = corpus.filter((r) => r.sichtbar !== "offen").length;
  if (notOffen) fail(`corpus.jsonl: ${notOffen} records with sichtbar other than offen`);
  const fulltext = (await lines(path.join(DATA_DIR, "fulltext.jsonl"))) || [];
  idCheck("fulltext.jsonl", fulltext.map((r) => String(r.id)));
  if (fulltext.some((r) => r.sichtbar !== "offen")) fail("fulltext.jsonl: records with sichtbar other than offen");
  const chunks = (await lines(path.join(DATA_DIR, "chunks.jsonl"))) || [];
  idCheck("chunks.jsonl", chunks.map((c) => String(c.letterId)));
  const regestCheck = (await lines(path.join(DATA_DIR, "regest-check.jsonl"))) || [];
  idCheck("regest-check.jsonl", regestCheck.map((d) => String(d.id)));
  // Derived files may only describe letters of this corpus.
  const outsideCorpus = (name, ids) => {
    const n = ids.filter((id) => !corpusIds.has(id)).length;
    if (n) fail(`${name}: ${n} letters that are not in corpus.jsonl`);
  };
  outsideCorpus("fulltext.jsonl", fulltext.map((r) => String(r.id)));
  outsideCorpus("chunks.jsonl", chunks.map((c) => String(c.letterId)));
  outsideCorpus("regest-check.jsonl", regestCheck.map((d) => String(d.id)));
  if (existsSync(path.join(DATA_DIR, "classify"))) {
    for (const f of (await readdir(path.join(DATA_DIR, "classify"))).filter((f) => f.endsWith(".jsonl"))) {
      const ids = ((await lines(path.join(DATA_DIR, "classify", f))) || []).map((d) => String(d.id));
      idCheck(`classify/${f}`, ids);
      outsideCorpus(`classify/${f}`, ids);
    }
  }
  if (existsSync(path.join(DATA_DIR, "places.json"))) {
    const used = new Set(corpus.flatMap((r) => [...(r.placesSent || []), ...(r.placesReceived || []), ...(r.keywordPlaces || [])]));
    const extra = Object.keys(JSON.parse(await readFile(path.join(DATA_DIR, "places.json"), "utf8"))).filter((n) => !used.has(n));
    if (extra.length) fail(`places.json: ${extra.length} place names that no public letter uses`);
  }
  for (const [base, count] of [["embeddings", corpus.length], ["chunk_embeddings", chunks.length]]) {
    const metaFile = path.join(DATA_DIR, `${base}.meta.json`);
    if (!existsSync(metaFile)) continue;
    const meta = JSON.parse(await readFile(metaFile, "utf8"));
    const bytes = (await stat(path.join(DATA_DIR, `${base}.bin`))).size;
    if (meta.count !== count || bytes !== count * meta.dim * 4) fail(`${base}: ${bytes / (meta.dim * 4)} vectors, meta ${meta.count}, expected ${count}`);
  }

  // --- every number in every file -------------------------------------------
  for (const file of await walk(DATA_DIR)) {
    const name = rel(file);
    if (name === "public-check.json") continue;
    const entry = (files[name] ||= {});
    if (file.endsWith(".bin")) {
      const buf = await readFile(file);
      let hits = 0;
      let run = 0;
      for (let i = 0; i <= buf.length; i++) {
        const isDigit = i < buf.length && buf[i] >= 0x30 && buf[i] <= 0x39;
        if (isDigit) run++;
        else {
          if (run === 5 && hiddenIds.has(buf.toString("latin1", i - 5, i))) hits++;
          run = 0;
        }
      }
      entry.binaryCoincidences = hits;
      if (hits) coincidences.push({ file: name, context: `${hits} byte sequences in float32 vector data` });
      continue;
    }
    // JSON files: every string value (ids, regests, quotes, subject labels);
    // numbers there are counts and lengths, and the id fields were checked
    // above. Anything else is scanned as plain text.
    const text = await readFile(file, "utf8");
    const strings = [];
    const collect = (x) => {
      if (typeof x === "string") strings.push(x);
      else if (Array.isArray(x)) x.forEach(collect);
      else if (x && typeof x === "object") Object.values(x).forEach(collect);
    };
    if (file.endsWith(".jsonl")) for (const line of text.split("\n")) line && collect(JSON.parse(line));
    else if (file.endsWith(".json")) collect(JSON.parse(text));
    else strings.push(...text.split("\n"));
    let refHits = 0;
    let other = 0;
    for (const s of strings) {
      const refs = referencedIds(s);
      for (const id of refs) {
        if (hiddenIds.has(id)) {
          refHits++;
          fail(`${name}: reference to non-public letter ${id}`);
        }
      }
      for (const m of s.matchAll(ID_RUN)) {
        const id = m[1];
        if (!hiddenIds.has(id) || refs.includes(id)) continue;
        // A number that happens to equal a non-public id ("VD16 ZV 24459").
        other++;
        coincidences.push({ file: name, context: s.slice(Math.max(0, m.index - 50), m.index + 12).replace(/\s+/g, " ") });
      }
    }
    entry.refHits = refHits;
    entry.coincidences = other;
  }

  const result = {
    ok: failures.length === 0,
    checkedAt: new Date().toISOString(),
    letters: corpus.length,
    nonPublicIdsChecked: hiddenIds.size,
    failures: failures.length,
    coincidences: coincidences.length,
    files,
  };
  await writeFile(path.join(DATA_DIR, "public-check.json"), JSON.stringify(result, null, 1) + "\n");

  for (const [name, e] of Object.entries(files)) {
    const parts = [];
    if (e.rows !== undefined) parts.push(`${e.rows} ids, ${e.idFieldHits} not public`);
    if (e.refHits !== undefined) parts.push(`${e.refHits} references to non-public letters`);
    if (e.coincidences) parts.push(`${e.coincidences} other numbers equal to a non-public id`);
    if (e.binaryCoincidences !== undefined) parts.push(`${e.binaryCoincidences} digit runs equal to a non-public id`);
    console.log(`  ${name.padEnd(34)} ${parts.join("; ")}`);
  }
  if (coincidences.length) {
    const unique = new Map();
    for (const c of coincidences) unique.set(c.context, (unique.get(c.context) || 0) + 1);
    console.log(`\n${coincidences.length} numbers equal a non-public letter id without being a reference to it (${unique.size} distinct contexts, review):`);
    for (const [context, n] of [...unique].slice(0, 60)) console.log(`  ${String(n).padStart(3)}x …${context}…`);
    if (unique.size > 60) console.log(`  … ${unique.size - 60} more contexts`);
  }
  if (failures.length) {
    console.error(`\nFAILED (${failures.length}):\n  ${failures.slice(0, 30).join("\n  ")}`);
    process.exit(1);
  }
  console.log(`\nOK: no id, reference or record of a non-public letter in ${DATA_DIR}.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
