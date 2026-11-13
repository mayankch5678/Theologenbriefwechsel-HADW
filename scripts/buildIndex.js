// Embeds every letter of DATA_DIR/corpus.jsonl (the `text` field) with
// bge-m3 into a flat binary vector store: embeddings.bin (row i = corpus
// line i, float32) + embeddings.meta.json + embeddings.keys.json.
//
// Incremental (scripts/vectorStore.js): a letter whose text was embedded
// before keeps its vector, from this data dir or from EMBED_REUSE_FROM (e.g.
// the previous release); only new or changed texts are embedded, by local
// Ollama (default) or Netways (EMBED_PROVIDER=netways, about 10,000 tokens a
// minute on 2026-11-13, so a full archive would take about 6 h there).
// Resumable: an interrupted run keeps what it embedded.
//
//   npm run build:index
//   EMBED_REUSE_FROM=/srv/thbw-chat/data/current DATA_DIR=... npm run build:index

import { readFile } from "node:fs/promises";
import path from "node:path";
import { DATA_DIR } from "../server/config.js";
import { buildStore, keyOf } from "./vectorStore.js";

const corpusLines = async (dir) =>
  (await readFile(path.join(dir, "corpus.jsonl"), "utf8")).split("\n").filter(Boolean);

// A store from before embeddings.keys.json: buildIndex always wrote row i for
// corpus line i, so the keys are that dir's corpus texts, provided the counts
// agree. That assumes the corpus was not rebuilt with changed texts after the
// embedding run; on 2026-11-13 a 65-letter sample of data/ matched its stored
// vectors at cosine >= 0.9998 (re-embedded via Netways).
async function legacyKeys(dir, meta, rows) {
  let lines;
  try {
    lines = await corpusLines(dir);
  } catch {
    return null;
  }
  if (lines.length !== rows) {
    console.log(`  ${dir}: ${rows} vectors but ${lines.length} corpus lines; not reused`);
    return null;
  }
  return lines.map((l) => keyOf(JSON.parse(l).text));
}

async function main() {
  const texts = (await corpusLines(DATA_DIR)).map((l) => JSON.parse(l).text);
  await buildStore({ dataDir: DATA_DIR, base: "embeddings", texts, legacyKeys });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
