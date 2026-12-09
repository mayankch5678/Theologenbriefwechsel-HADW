// Chunk-level index over the primary-source text: verbatim transcriptions
// (transkription.volltext) and editorial commentary (erlaeuterung) from
// DATA_DIR/fulltext.jsonl, written by buildCorpus.js.
//
// This is a SECOND index next to the letter-level one (embeddings.bin ↔
// corpus.jsonl line i). Letters run to 127k chars and bge-m3 caps at ~8k
// tokens, so whole-letter vectors would silently truncate; chunks of 800
// chars with 150 overlap (the parameters the parallel rag/ v1 pipeline
// settled on) keep every passage reachable and let the server show the
// *matching* passage as evidence instead of the first 1,500 chars.
//
// Every letter of the corpus, intern ones too: logged-in visitors search
// all letters (decided 2026-11-27); the server keeps passages of non-public
// letters away from guests (server/scope.js). A data dir built with
// PUBLIC_ONLY=1 holds only offen letters, so only those are chunked there.
//
// Output: chunks.jsonl (chunk i ↔ vector i in chunk_embeddings.bin) +
// chunk_embeddings.meta.json + chunk_embeddings.keys.json. Incremental and
// resumable like buildIndex.js (scripts/vectorStore.js): unchanged passages
// keep their vectors, from this data dir or EMBED_REUSE_FROM.

import { readFile, writeFile, rename } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { DATA_DIR } from "../server/config.js";
import { buildStore, keyOf } from "./vectorStore.js";
import { readJsonl, readCorpus } from "./publicData.js";

const CHUNK_SIZE = Number(process.env.CHUNK_SIZE || 800);
const CHUNK_OVERLAP = Number(process.env.CHUNK_OVERLAP || 150);

// Fixed-size windows with overlap, snapped back to the last whitespace so a
// chunk never ends mid-word. Early-modern transcriptions have no reliable
// paragraph structure to split on, so windows are the honest choice.
function chunkText(text) {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= CHUNK_SIZE) return clean ? [clean] : [];
  const chunks = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + CHUNK_SIZE, clean.length);
    if (end < clean.length) {
      const ws = clean.lastIndexOf(" ", end);
      if (ws > start + CHUNK_SIZE / 2) end = ws;
    }
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(end - CHUNK_OVERLAP, start + 1);
  }
  return chunks;
}

const sha1 = (text) => createHash("sha1").update(text).digest("hex");

// A store from before chunk_embeddings.keys.json: its meta recorded the sha1
// of the chunks.jsonl it embedded, so row i = line i is verifiable.
async function legacyKeys(dir, meta, rows) {
  let raw;
  try {
    raw = await readFile(path.join(dir, "chunks.jsonl"), "utf8");
  } catch {
    return null;
  }
  if (meta.chunksSha1 !== sha1(raw)) {
    console.log(`  ${dir}: chunks.jsonl changed since its vectors were built; not reused`);
    return null;
  }
  return raw.split("\n").filter(Boolean).slice(0, rows).map((l) => keyOf(JSON.parse(l).text));
}

async function main() {
  const corpusIds = new Set((await readCorpus(DATA_DIR)).map((r) => String(r.id)));
  const lines = [];
  let letters = 0;
  for (const r of await readJsonl(path.join(DATA_DIR, "fulltext.jsonl"))) {
    if (!corpusIds.has(String(r.id))) continue;
    letters++;
    for (const [kind, text] of [
      ["volltext", r.volltext],
      ["erlaeuterung", r.erlaeuterung],
    ]) {
      if (!text) continue;
      chunkText(text).forEach((chunk, seq) => {
        lines.push({ chunkId: `${r.id}__${kind}__${String(seq).padStart(3, "0")}`, letterId: r.id, kind, seq, text: chunk });
      });
    }
  }
  const content = lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
  console.log(`Chunked ${letters} letters into ${lines.length} chunks.`);

  // Vectors first (the old chunks.jsonl is still a reuse source), then the
  // chunk file they belong to.
  await buildStore({
    dataDir: DATA_DIR,
    base: "chunk_embeddings",
    texts: lines.map((l) => l.text),
    legacyKeys,
    extraMeta: { chunksSha1: sha1(content), chunkSize: CHUNK_SIZE, chunkOverlap: CHUNK_OVERLAP },
  });
  const file = path.join(DATA_DIR, "chunks.jsonl");
  await writeFile(`${file}.tmp`, content, "utf8");
  await rename(`${file}.tmp`, file);
  console.log(`Wrote ${lines.length} chunks to ${file}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
