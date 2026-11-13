// Content-addressed vector stores, shared by buildIndex.js (letters:
// embeddings.*) and buildChunkIndex.js (passages: chunk_embeddings.*).
//
// <base>.bin holds one float32 row per text, in the order of the text file;
// <base>.keys.json holds sha1(text) per row. A build therefore takes every
// vector whose exact text it has seen before, from this data dir's previous
// store or from any dir in EMBED_REUSE_FROM (comma-separated, e.g. the last
// release), and sends only new or changed texts to the embedding provider.
// Newly embedded rows are appended to <base>.progress.{bin,keys} as they
// arrive, so an interrupted run resumes where it stopped.
//
// Stores written before keys.json existed are reused through `legacyKeys`,
// which derives the keys from that dir's text file when row i = line i can be
// vouched for (see the callers).

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, writeFile, rename, rm, open, stat, truncate } from "node:fs/promises";
import path from "node:path";
import { EMBED_PROVIDER, EMBED_MODEL, embedTexts, modelFamily } from "../server/embed.js";

export const keyOf = (text) => createHash("sha1").update(text).digest("hex");

const readJson = async (file) => JSON.parse(await readFile(file, "utf8"));

async function loadStore(dir, base, legacyKeys) {
  const metaFile = path.join(dir, `${base}.meta.json`);
  const binFile = path.join(dir, `${base}.bin`);
  if (!existsSync(metaFile) || !existsSync(binFile)) return null;
  const meta = await readJson(metaFile);
  const buf = await readFile(binFile);
  const rows = Math.min(meta.count ?? Infinity, Math.floor(buf.byteLength / (meta.dim * 4)));
  const keysFile = path.join(dir, `${base}.keys.json`);
  let keys;
  if (existsSync(keysFile)) keys = (await readJson(keysFile)).keys;
  else {
    keys = await legacyKeys(dir, meta, rows);
    if (!keys) return null;
    console.log(`  ${dir}: no ${base}.keys.json, row i taken as line i of its text file (${keys.length} rows)`);
  }
  const n = Math.min(rows, keys.length);
  return { dir, model: meta.model, dim: meta.dim, keys: keys.slice(0, n), vectors: new Float32Array(buf.buffer, buf.byteOffset, n * meta.dim) };
}

// Rows embedded by an interrupted run of this build.
async function loadProgress(dataDir, base, dim) {
  const keysFile = path.join(dataDir, `${base}.progress.keys`);
  const binFile = path.join(dataDir, `${base}.progress.bin`);
  if (!existsSync(keysFile) || !existsSync(binFile) || !dim) return null;
  const keys = (await readFile(keysFile, "utf8")).split("\n").filter(Boolean);
  const size = (await stat(binFile)).size;
  const n = Math.min(keys.length, Math.floor(size / (dim * 4)));
  if (n * dim * 4 !== size) await truncate(binFile, n * dim * 4); // partial row from a crash
  const buf = await readFile(binFile);
  return { dir: `${dataDir} (progress)`, model: EMBED_MODEL, dim, keys: keys.slice(0, n), vectors: new Float32Array(buf.buffer, buf.byteOffset, n * dim) };
}

// Batches: Ollama takes 32 texts per request, 8 in flight. Netways counts
// tokens per minute, so requests stay small (~4k tokens) and go one at a time.
function batches(items) {
  const out = [];
  if (EMBED_PROVIDER === "netways") {
    const MAX_CHARS = 14000;
    let cur = [];
    let chars = 0;
    for (const it of items) {
      if (cur.length && (chars + it.text.length > MAX_CHARS || cur.length >= 64)) {
        out.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push(it);
      chars += it.text.length;
    }
    if (cur.length) out.push(cur);
  } else {
    const size = Number(process.env.EMBED_BATCH_SIZE || 32);
    for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  }
  return out;
}

// texts: the texts of the new store, in row order. extraMeta: fields written
// into <base>.meta.json besides model/dim/count. Returns { reused, embedded }.
export async function buildStore({ dataDir, base, texts, legacyKeys, extraMeta = {} }) {
  const keys = texts.map(keyOf);
  const reuseDirs = (process.env.EMBED_REUSE_FROM || "").split(",").map((d) => d.trim()).filter(Boolean).map((d) => path.resolve(d));

  const sources = [];
  for (const dir of [dataDir, ...reuseDirs]) {
    const s = await loadStore(dir, base, legacyKeys);
    if (!s) continue;
    if (modelFamily(s.model) !== modelFamily(EMBED_MODEL)) {
      console.log(`  ${dir}: vectors are ${s.model}, not ${EMBED_MODEL}; not reused`);
      continue;
    }
    sources.push(s);
  }
  let dim = sources[0]?.dim || 0;
  const progress = await loadProgress(dataDir, base, dim);
  if (progress) sources.push(progress);

  const where = new Map(); // key -> [source, row]
  for (const s of sources) {
    if (s.dim !== dim) continue;
    s.keys.forEach((k, row) => where.has(k) || where.set(k, [s, row]));
  }
  const missing = [];
  const queued = new Set();
  keys.forEach((k, i) => {
    if (!where.has(k) && !queued.has(k)) {
      queued.add(k);
      missing.push({ key: k, text: texts[i] });
    }
  });
  const reusedRows = keys.filter((k) => where.has(k)).length;
  console.log(
    `${base}: ${texts.length} rows, ${reusedRows} reused from ${sources.length} source(s), ${missing.length} texts to embed ` +
      `(${EMBED_PROVIDER} ${EMBED_MODEL}).`
  );

  if (missing.length) {
    if (!dim) dim = (await embedTexts(["dimension probe"], { maxWaitMs: 600000 }))[0].length;
    const binHandle = await open(path.join(dataDir, `${base}.progress.bin`), "a");
    const keyHandle = await open(path.join(dataDir, `${base}.progress.keys`), "a");
    let done = 0;
    const started = Date.now();
    const work = batches(missing);
    let next = 0;
    const worker = async () => {
      while (next < work.length) {
        const batch = work[next++];
        const vecs = await embedTexts(batch.map((b) => b.text), { maxWaitMs: 600000 });
        const flat = new Float32Array(batch.length * dim);
        vecs.forEach((v, k) => {
          if (v.length !== dim) throw new Error(`expected ${dim}-dim vectors, got ${v.length}`);
          flat.set(v, k * dim);
        });
        // vectors first, keys second: a crash in between leaves an orphan row
        // that loadProgress truncates away.
        await binHandle.write(Buffer.from(flat.buffer));
        await keyHandle.write(batch.map((b) => b.key).join("\n") + "\n");
        batch.forEach((b, k) => where.set(b.key, [{ dim, vectors: flat }, k]));
        done += batch.length;
        const rate = done / ((Date.now() - started) / 1000);
        if (next % 10 === 0 || done === missing.length) {
          console.log(`  embedded ${done}/${missing.length} (${rate.toFixed(1)}/s, ~${Math.round((missing.length - done) / rate)} s left)`);
        }
      }
    };
    const inFlight = EMBED_PROVIDER === "netways" ? 1 : Number(process.env.EMBED_CONCURRENCY || 8);
    try {
      await Promise.all(Array.from({ length: Math.min(inFlight, work.length) }, worker));
    } finally {
      await binHandle.close();
      await keyHandle.close();
    }
  }

  const out = new Float32Array(texts.length * dim);
  keys.forEach((k, i) => {
    const [s, row] = where.get(k);
    out.set(s.vectors.subarray(row * dim, (row + 1) * dim), i * dim);
  });
  const binFile = path.join(dataDir, `${base}.bin`);
  await writeFile(`${binFile}.tmp`, Buffer.from(out.buffer));
  await writeFile(path.join(dataDir, `${base}.keys.json.tmp`), JSON.stringify({ keys }));
  const meta = {
    model: EMBED_MODEL,
    dim,
    count: texts.length,
    total: texts.length,
    ...extraMeta,
    reused: reusedRows,
    embedded: missing.length,
    updatedAt: new Date().toISOString(),
  };
  await writeFile(path.join(dataDir, `${base}.meta.json.tmp`), JSON.stringify(meta));
  await rename(`${binFile}.tmp`, binFile);
  await rename(path.join(dataDir, `${base}.keys.json.tmp`), path.join(dataDir, `${base}.keys.json`));
  await rename(path.join(dataDir, `${base}.meta.json.tmp`), path.join(dataDir, `${base}.meta.json`));
  await rm(path.join(dataDir, `${base}.progress.bin`), { force: true });
  await rm(path.join(dataDir, `${base}.progress.keys`), { force: true });
  console.log(`Wrote ${texts.length} x ${dim} vectors to ${binFile}`);
  return { reused: reusedRows, embedded: missing.length };
}
