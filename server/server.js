// Hybrid RAG API for the ThBw correspondence archive.
// Retrieval: brute-force cosine similarity over bge-m3 embeddings (query
// vectors from local Ollama or Netways, server/embed.js).
// Generation: the provider from server/llm.js (Netways Qwen in production,
// DeepSeek by default in development) — the retrieved context and the
// question are sent to it to produce the answer.
// Every answer is grounded in retrieved letters and returns their source
// citations (thbw.hadw-bw.de URL + regest/CMIF excerpt) so a researcher can
// trace back to and cross-check the original archive record.

import { DATA_DIR, PRODUCTION, ROOT } from "./config.js";
import express from "express";
import cors from "cors";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createAgent } from "./agent.js";
import { CLASSIFY_PUBLIC_MAX } from "./classify.js";
import { streamAgent } from "./agentStream.js";
import { sanitizeContext } from "./pageContext.js";
import { createLlm } from "./llm.js";
import { EMBED_PROVIDER, EMBED_MODEL, embedTexts } from "./embed.js";
import { createReranker } from "./rerank.js";
import { createAbuseGuard } from "./abuse.js";
import { createLoginCheck } from "./login.js";
import { buildGuestView, checkGuestView } from "./scope.js";
import { AGENT_LOG, AGENT_LOG_FILE, logAgentRun } from "./agentLog.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "..", "public");

// EMBED_PROVIDER=netways embeds queries with Netways' hosted BAAI/bge-m3,
// the same model the index was built with (server/embed.js), so no local
// Ollama and no index rebuild.
const llm = createLlm();
const CHAT_MODEL = llm.model;
const TOP_K = Number(process.env.TOP_K || 30); // embedding-only fallback path
// When the keyword path already produced hits (curated tags / names / dates
// answered the question), the embedding path is only a supplement — letting
// it add its full top-30 anyway was the main residual precision drain
// (~28 extras on a 4-letter gold set). With keyword hits present, only this
// many embedding-only extras are considered.
const EMBED_EXTRA_K = Number(process.env.EMBED_EXTRA_K || 10);
// How many of the in-context letters get their transcription excerpt
// included. Caps prompt growth: excerpts are up to 1,500 chars each.
const VOLLTEXT_IN_CONTEXT = Number(process.env.VOLLTEXT_IN_CONTEXT || 8);
// Chunk-level index over transcriptions/commentary (scripts/buildChunkIndex.js).
// Top chunks are mapped back to their letters and join the embedding path;
// the matching passage is what the model then sees as evidence.
const CHUNK_TOP_K = Number(process.env.CHUNK_TOP_K || 20);
const CHUNK_EXTRA_K = Number(process.env.CHUNK_EXTRA_K || 10); // letters chunks may add
// 0.5 let "Hallo, wie geht es dir?" pull in 10 letters via commentary passages
// (top chunk cosine 0.576; measured 2026-09-25 after rebuilding the chunk
// index). Real content questions top out at 0.59–0.64, so 0.6 restores the
// refusal but leaves the chunk layer contributing only for strong matches.
const CHUNK_MIN_SCORE = Number(process.env.CHUNK_MIN_SCORE || 0.6);
// Optional cross-encoder rerank (server/rerank.js: the rerank/server.py
// sidecar, or Netways with RERANK_PROVIDER=netways). When available,
// embedding-only extras are re-scored against the question and those below
// RERANK_MIN are dropped — the residual precision drain after the keyword
// fixes. Keyword-backed hits (curated tags, names, dates) are never dropped.
// Calibrated on the eval set (test/calibrateRerank.js, 2026-08): across 51
// gold questions not one embedding-only extra was a gold letter, and their
// rerank scores had median 0.005 and p90 0.78. 0.3 drops the ~78% that the
// cross-encoder rates irrelevant while keeping the extras it endorses — the
// tag-derived gold cannot see the value of untagged-but-relevant letters,
// so the threshold deliberately stops short of dropping everything.
const reranker = createReranker();
const RERANK_MIN = Number(process.env.RERANK_MIN || 0.3);
const RERANK_MAX_DOCS = Number(process.env.RERANK_MAX_DOCS || 80);
// The keyword path returns every match, but the prompt can't: a broad subject
// matches thousands of letters and would overflow the chat model's context.
// Only what we send to DeepSeek is capped — the API response stays uncapped.
const CONTEXT_MAX = Number(process.env.CONTEXT_MAX || 60);
const MIN_SUBJECT_LEN = 4; // guards against junk matches on very short subjects
// A matched subject carried by more letters than this is a genus term
// ("Briefe", "Katechismus", "Nachrichten") — unioning its whole bucket is
// what pushed precision to 8% (558 sources for a 45-letter question). Such
// terms are dropped from the keyword path; the embedding path still covers
// the query. Curated enumerable subjects sit well below this line.
const MAX_SUBJECT_BUCKET = Number(process.env.MAX_SUBJECT_BUCKET || 150);
// Relevance floor for *embedding-only* hits. bge-m3 cosine scores live in a
// narrow high band — measured on this corpus: greeting/off-topic queries top
// out at 0.44–0.49 while genuine questions reach 0.59–0.64 — so 0.5 is the
// empirical knee (the old 0.3 admitted 98.8% of the corpus and filtered
// nothing). Keyword hits are exempt: they are deterministic matches against
// the editors' own tags and routinely score 0.30–0.45 on cosine.
const MIN_SCORE = Number(process.env.MIN_SCORE || 0.5);
const PORT = Number(process.env.PORT || 5055);

const deepseek = llm.client; // name kept: the generation calls below predate the provider switch

// The full corpus (every letter, offen and intern) and its vectors; row i of
// embeddings.bin belongs to records[i].
let records = [];
let vectors = null;
let dim = 0;
// The two retrieval scopes over it (server/scope.js): `public` for guests,
// `all` for visitors logged in to THBW. Every retrieval path walks only its
// scope's indices and reads only its scope's (for guests: masked) records,
// so an intern letter cannot reach a guest's answer or citation on any path.
// Per scope (buildScope below):
//   indices        record indices the scope may return
//   recs           records as the scope shows them (guests: references to
//                  non-public letters masked)
//   subjectIndex   normalized keyword subject -> indices carrying it
//   senderIndex / recipientIndex  normalized name -> indices. Person names
//                  never were in the keyword path — "Welche Briefe schrieb X
//                  an Y?" used to rely on embeddings alone and scored 0%
//                  recall whenever the canonical name carries brackets,
//                  titles or is a collective ("[Ludwig, Herzog von
//                  Württemberg]", "Württembergische Theologen").
//   yearIndex      year (from dateIso) -> indices. "Welche Briefe stammen aus
//                  dem Jahr 1563?" is a database filter, not a similarity
//                  search — top-K retrieval structurally cannot enumerate 384
//                  letters (§6.7).
//   briefIdIndex   letter id ("18494") -> index, for direct-lookup questions
//   regestIndex / regestStems  see indexRegestWords
const scopes = { public: null, all: null };
let guestView = null; // buildGuestView(records): masked records and the mask
let guestCheck = null; // checkGuestView's counts, for /api/health
// Chunk index (optional): chunks[i] <-> chunkVectors[i*chunkDim ...].
let chunks = [];
let chunkVectors = null;
let chunkNorms = null;
let chunkDim = 0;
let rerankEnabled = false;
// What the data dir says about itself (corpus.meta.json from build:corpus,
// data-check.json from scripts/checkData.js), for the startup checks and
// /api/health.
let dataInfo = {};

async function loadDataInfo() {
  const read = async (name) => {
    const file = path.join(DATA_DIR, name);
    return existsSync(file) ? JSON.parse(await readFile(file, "utf8")) : null;
  };
  dataInfo = { corpus: await read("corpus.meta.json"), check: await read("data-check.json") };
}

// The hard check of the guest scope (server/scope.js), over everything a
// guest's tools can reach: records, transcriptions and commentary, passages.
// The server does not start when it fails.
async function checkGuestScope() {
  const texts = [];
  const ftFile = path.join(DATA_DIR, "fulltext.jsonl");
  if (existsSync(ftFile)) {
    for (const line of (await readFile(ftFile, "utf8")).split("\n")) {
      if (!line) continue;
      const r = JSON.parse(line);
      if (!guestView.publicIds.has(String(r.id))) continue;
      texts.push([`fulltext ${r.id}`, guestView.mask(r.volltext) || ""], [`fulltext ${r.id}`, guestView.mask(r.erlaeuterung) || ""]);
    }
  }
  for (const c of chunks) if (guestView.publicIds.has(String(c.letterId))) texts.push([`chunk ${c.chunkId}`, guestView.mask(c.text) || ""]);
  guestCheck = checkGuestView({ records, view: guestView, texts });
  console.log(`Guest scope checked: ${guestCheck.letters} offen letters, ${guestCheck.texts} texts, no intern letter and no reference to one.`);
}

// Case- and punctuation-insensitive form used on both sides of the match.
function normalize(s) {
  return s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

// Crude German stemming, applied identically on both sides of a match:
// fold umlauts, strip one inflectional suffix. "Kometen" -> "komet",
// "Träume" -> "traum". Whole-word matching was inflection-blind: a question
// about "Kometen" found 4 of 24 letters tagged "Komet".
function stemWord(w) {
  let s = w.replace(/ä/g, "a").replace(/ö/g, "o").replace(/ü/g, "u").replace(/ß/g, "ss");
  if (s.length > 5 && /(en|er|em|es)$/.test(s)) s = s.slice(0, -2);
  else if (s.length > 4 && /[ens]$/.test(s)) s = s.slice(0, -1);
  return s;
}
function stemPhrase(s) {
  return normalize(s).split(" ").filter(Boolean).map(stemWord).join(" ");
}

// Question scaffolding and function words that must never become search
// terms for the regest text path.
const STOPWORDS = new Set(
  (
    "welche welcher welches wer was wie wann wo warum briefe brief erwähnen erwähnt erwähnung nennen nennt " +
    "gibt geben zu über von an der die das den dem des ein eine einen einem einer und oder mit in im aus " +
    "jahr jahre jahren schrieb schreibt schrieben betreffen betrifft handeln behandeln thema sind ist " +
    "werden wurde wurden große großen groß alle diese dieser dieses dies etwas nicht auch noch sich " +
    "bei nach vor für durch als auf um wegen zwischen unter ohne gegen seinem seiner seine sein ihrem " +
    "ihrer ihre ihr dass wird hat haben hatte hatten kann können soll sollen will wollen " +
    "viele vielen enthält enthalten insgesamt beste besten gute guten sehr mehr meisten einige welchen"
  ).split(" ")
);

// Subjects are curated strings that often carry a parenthetical qualifier
// ("Augsburger Reichstag (1530)") or comma-separated qualifiers
// ("Heidelberger Katechismus, Frage 60"). Index the stripped form, the
// comma-base and each comma segment too, so a question naming only the base
// subject — or only the qualifier — still reaches the letters tagged with
// the qualified variant. Letter 25851 (tagged *only* "…, Frage 60") was
// unreachable by both "Heidelberger Katechismus" and "Frage 60" questions
// before this. Digit-only segments ("1563") are skipped: they would turn
// every year mention into a subject match.
function subjectForms(subject) {
  const forms = new Set([normalize(subject)]);
  const stripped = subject.replace(/\s*\([^)]*\)/g, "");
  if (stripped.trim()) forms.add(normalize(stripped));
  const segments = stripped.split(",");
  if (segments.length > 1) {
    for (const seg of segments) {
      const form = normalize(seg);
      // Derived segments must be multi-word phrases: a single-word base like
      // "bullinger" (from "Bullinger, Apologie des HK") would fire on every
      // question naming that person and drag the whole genus back in.
      if (/\p{L}/u.test(form) && form.includes(" ")) forms.add(form);
    }
  }
  return [...forms].filter((f) => f.length >= MIN_SUBJECT_LEN);
}

// Canonical names ("Heinrich Weickersreuter, Abt", "[Christoph, Herzog von
// Württemberg]") are indexed under their full normalized form, the part
// before the first comma (name without office/title), and — for multi-word
// names — the last name-word, so "Briefe von Andreae" still matches.
// normalize() already turns brackets and commas into spaces.
function personForms(name) {
  const forms = new Set([normalize(name)]);
  const base = normalize(name.split(",")[0]);
  if (base) forms.add(base);
  const words = base.split(" ").filter(Boolean);
  if (words.length > 1) forms.add(words[words.length - 1]);
  // Stemmed variants of every form so inflected questions still match.
  const out = [...forms].filter((f) => f.length >= MIN_SUBJECT_LEN);
  // Stemmed variants need one extra char of length: at 4 chars the stem of
  // the verb "Fasse" collided with the subject tag "Fass" (barrel) and put
  // 19 barrel letters ahead of an explicitly requested letter.
  for (const f of out.slice()) {
    const st = stemPhrase(f);
    if (st && st !== f && st.length >= MIN_SUBJECT_LEN + 1) out.push(st);
  }
  return [...new Set(out)];
}

// Stemmed word -> scope record indices whose regest (or editorial
// commentary) contains it (regestIndex). The third deterministic path: for
// content questions ("Welche Briefe erwähnen Gicht?") the answer key is
// literally "the regest mentions it" — embedding cosine on short generic
// queries scored 1% recall on exactly those letters. regestStems[i] is the
// stemmed regest+commentary text per record, for phrase checks.
const stemText = (text) => (text ? normalize(text).split(" ").filter(Boolean).map(stemWord) : []);
function indexRegestWords(S, i, stemmed) {
  if (!stemmed.length) return;
  S.regestStems[i] = (S.regestStems[i] || "") + " " + stemmed.join(" ") + " ";
  for (const key of new Set(stemmed.filter((w) => w.length >= 3))) {
    let bucket = S.regestIndex.get(key);
    if (!bucket) S.regestIndex.set(key, (bucket = new Set()));
    bucket.add(i);
  }
}

// The lookup tables of one scope (see `scopes` above). `share` is a scope
// built earlier over the same records: a record object both scopes hold
// unchanged reuses its stemmed text.
function buildScope(name, recs, indices, share = null) {
  const S = {
    name, recs, indices,
    subjectIndex: new Map(), senderIndex: new Map(), recipientIndex: new Map(),
    yearIndex: new Map(), briefIdIndex: new Map(), regestIndex: new Map(), regestStems: [],
  };
  const addTo = (index, name, i) => {
    for (const form of personForms(name)) {
      let bucket = index.get(form);
      if (!bucket) index.set(form, (bucket = []));
      bucket.push(i);
    }
  };
  for (const i of indices) {
    const r = recs[i];
    // Display labels plus the editors' synonym ring (Latin / early-modern
    // variant labels carried in subjectVariants) — a question phrased in a
    // period form still reaches the letters tagged with the modern label.
    const labels = [...(r.keywordSubjects || []), ...(r.subjectVariants || [])];
    for (const subject of labels) {
      for (const form of subjectForms(subject)) {
        let bucket = S.subjectIndex.get(form);
        if (!bucket) S.subjectIndex.set(form, (bucket = []));
        bucket.push(i);
      }
    }
    for (const name of r.senders || []) addTo(S.senderIndex, name, i);
    for (const name of r.recipients || []) addTo(S.recipientIndex, name, i);
    if (r.dateIso) {
      const year = r.dateIso.slice(0, 4);
      let bucket = S.yearIndex.get(year);
      if (!bucket) S.yearIndex.set(year, (bucket = []));
      bucket.push(i);
    }
    S.briefIdIndex.set(String(r.id), i);
    if (share && share.recs[i] === r && share.stemmed[i]) {
      for (const st of share.stemmed[i]) indexRegestWords(S, i, st);
    } else {
      const parts = [r.regestSynthetic ? [] : stemText(r.regest), stemText(r.erlaeuterung)];
      for (const st of parts) indexRegestWords(S, i, st);
      (S.stemmed ||= [])[i] = parts;
    }
  }
  if (share) delete share.stemmed; // only needed while the second scope is built
  return S;
}

async function loadIndex() {
  const raw = await readFile(path.join(DATA_DIR, "corpus.jsonl"), "utf8");
  records = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  if (dataInfo.corpus?.publicOnly) {
    throw new Error(
      `${DATA_DIR} is a public-only build (corpus.meta.json publicOnly=true). Logged-in visitors search every letter, ` +
        `so the service needs a full build: scripts/refresh-data.sh (Docs/DEPLOYMENT.md).`
    );
  }

  // Guests: masked copies of the public records, checked before anything
  // is served (server/scope.js).
  guestView = buildGuestView(records);
  const allIndices = records.map((_, i) => i);
  scopes.all = buildScope("all", records, allIndices);
  scopes.public = buildScope("public", guestView.recs, guestView.indices, scopes.all);

  const meta = JSON.parse(await readFile(path.join(DATA_DIR, "embeddings.meta.json"), "utf8"));
  dim = meta.dim;
  const buf = await readFile(path.join(DATA_DIR, "embeddings.bin"));
  vectors = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);

  if (meta.count !== records.length) {
    console.warn(
      `WARNING: embeddings.meta.json count (${meta.count}) != corpus.jsonl length (${records.length}). ` +
        `Re-run "npm run build:index" after regenerating the corpus.`
    );
  }
  console.log(
    `Loaded ${records.length} letters: guests search ${scopes.public.indices.length} (offen), ` +
      `logged-in visitors all ${scopes.all.indices.length}; ` +
      `${scopes.all.subjectIndex.size} keyword subjects, ${dim}-dim embeddings (model: ${meta.model}).`
  );
}

// Loads whatever part of the chunk index exists. A build in progress is
// usable up to meta.count (vectors are appended in chunks.jsonl order), so
// the server never has to wait for the full 15-minute embedding run.
async function loadChunkIndex() {
  const chunksFile = path.join(DATA_DIR, "chunks.jsonl");
  const metaFile = path.join(DATA_DIR, "chunk_embeddings.meta.json");
  const vecFile = path.join(DATA_DIR, "chunk_embeddings.bin");
  if (!existsSync(chunksFile) || !existsSync(metaFile) || !existsSync(vecFile)) {
    console.log("Chunk index not built (npm run build:chunks) — transcription passages not searchable.");
    return;
  }
  const meta = JSON.parse(await readFile(metaFile, "utf8"));
  const all = (await readFile(chunksFile, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const buf = await readFile(vecFile);
  const available = Math.min(meta.count, all.length, Math.floor(buf.byteLength / (meta.dim * 4)));
  chunkDim = meta.dim;
  chunks = all.slice(0, available);
  chunkVectors = new Float32Array(buf.buffer, buf.byteOffset, available * chunkDim);
  chunkNorms = new Float32Array(available);
  for (let i = 0; i < available; i++) {
    let s = 0;
    const base = i * chunkDim;
    for (let d = 0; d < chunkDim; d++) s += chunkVectors[base + d] * chunkVectors[base + d];
    chunkNorms[i] = Math.sqrt(s);
  }
  console.log(
    `Loaded chunk index: ${available}/${all.length} chunks embedded` +
      (available < all.length ? " (build in progress — partial)" : "") + "."
  );
}

async function probeRerank() {
  const reachable = await reranker.probe();
  // Netways is a remote service: a network blip during startup must not turn
  // rerank off for the life of the process (seen 2026-11-13: "fetch failed").
  // Each query already falls back to no rerank when its call fails. A local
  // sidecar that is not running stays off.
  rerankEnabled = reachable || reranker.provider === "netways";
  console.log(
    reachable
      ? `Rerank: ${reranker.label} (RERANK_MIN ${RERANK_MIN}).`
      : reranker.provider === "off"
        ? "Rerank off (RERANK_PROVIDER=off)."
        : reranker.provider === "netways"
          ? `Rerank: ${reranker.label} did not answer the startup probe; it stays on and each query falls back without it on failure.`
          : `Rerank (${reranker.label}) not reachable — skipping rerank.`
  );
}

// Waits up to 20 s for a Netways 429 window to clear (server/embed.js).
async function embedQuery(text) {
  return (await embedTexts([text], { maxWaitMs: 20000, timeoutMs: 30000 }))[0];
}

// Scores exactly the candidate records handed in and returns them ranked by
// cosine similarity, best first. Candidates always come from S.indices.
function rankByCosine(S, queryVec, candidateIndices) {
  let qNorm = 0;
  for (let d = 0; d < dim; d++) qNorm += queryVec[d] * queryVec[d];
  qNorm = Math.sqrt(qNorm);

  const hits = candidateIndices.map((i) => {
    const base = i * dim;
    let dot = 0;
    let vNorm = 0;
    for (let d = 0; d < dim; d++) {
      const v = vectors[base + d];
      dot += v * queryVec[d];
      vNorm += v * v;
    }
    const score = vNorm > 0 && qNorm > 0 ? dot / (Math.sqrt(vNorm) * qNorm) : 0;
    return { index: i, record: S.recs[i], score };
  });

  hits.sort((a, b) => b.score - a.score);
  return hits;
}

// Best-matching transcription/commentary passage per letter among the top
// chunks of the scope's letters. Returns Map<record index, {score, text, kind}>;
// guests get the passage with references to non-public letters masked.
function rankChunks(S, queryVec) {
  const best = new Map();
  if (!chunkVectors || !chunks.length) return best;
  let qNorm = 0;
  for (let d = 0; d < chunkDim; d++) qNorm += queryVec[d] * queryVec[d];
  qNorm = Math.sqrt(qNorm);
  const scored = new Array(chunks.length);
  for (let i = 0; i < chunks.length; i++) {
    const base = i * chunkDim;
    let dot = 0;
    for (let d = 0; d < chunkDim; d++) dot += chunkVectors[base + d] * queryVec[d];
    scored[i] = { i, score: chunkNorms[i] > 0 && qNorm > 0 ? dot / (chunkNorms[i] * qNorm) : 0 };
  }
  scored.sort((a, b) => b.score - a.score);
  for (const { i, score } of scored.slice(0, CHUNK_TOP_K)) {
    const c = chunks[i];
    const idx = S.briefIdIndex.get(String(c.letterId));
    if (idx === undefined) continue; // not a letter of this scope
    const text = S.name === "public" ? guestView.mask(c.text) : c.text;
    if (!best.has(idx) || best.get(idx).score < score) best.set(idx, { score, text, kind: c.kind });
  }
  return best;
}

// Cross-encoder pass over the merged hits (see RERANK_* above). Embedding-
// only extras below RERANK_MIN are dropped and the rest re-ordered by rerank
// score; keyword-backed hits keep their specificity order and are never
// dropped. Any failure of the sidecar degrades to "no rerank", never to an
// error.
async function applyRerank(query, hits) {
  if (!rerankEnabled || !hits.length) return { hits, reranked: false, dropped: 0 };
  // Only the embedding-only extras are scored: keyword-backed hits are never
  // dropped or reordered, so reranking them (up to 80 docs on a 396-source
  // year question) cost 5–10 s per query for nothing.
  const keywordBacked = hits.filter((h) => h.specificity > 0 || !h.reasons?.[0]?.startsWith("inhaltlich"));
  const extras = hits.filter((h) => !keywordBacked.includes(h)).slice(0, RERANK_MAX_DOCS);
  if (!extras.length) return { hits, reranked: true, dropped: 0 };
  const docs = extras.map((h) => ({
    id: String(h.record.id),
    text: [h.record.long, h.record.regest, h.chunkText].filter(Boolean).join("\n").slice(0, 1500),
  }));
  let scores;
  try {
    scores = await reranker.score(query, docs);
  } catch (err) {
    console.warn("Rerank failed, continuing without:", err.message);
    return { hits, reranked: false, dropped: 0 };
  }
  for (const h of extras) h.rerank = scores.get(String(h.record.id));
  const kept = extras.filter((h) => h.rerank === undefined || h.rerank >= RERANK_MIN);
  kept.sort((a, b) => (b.rerank ?? 0) - (a.rerank ?? 0));
  return { hits: [...keywordBacked, ...kept], reranked: true, dropped: extras.length - kept.length };
}

// Keyword pre-filter: a subject counts as a match when it appears inside the
// question, or the question appears inside it (both normalized). Matching in
// both directions catches "Briefe zum Augsburger Reichstag?" as well as a bare
// "Reichstag" query. Returns public record indices plus the subjects that hit.
function matchSubjects(S, query) {
  const q = normalize(query);
  if (!q) return { indices: [], subjects: [], droppedSubjects: [] };

  // Pad both sides so a subject only matches on whole words: without this,
  // the subject "Hand" matches inside "handeln" and drags in unrelated letters.
  const padded = ` ${q} `;

  const paddedStem = ` ${stemPhrase(query)} `;
  const candidates = [];
  for (const [form, bucket] of S.subjectIndex) {
    if (
      padded.includes(` ${form} `) ||
      paddedStem.includes(` ${form} `) ||
      (q.length >= MIN_SUBJECT_LEN && ` ${form} `.includes(padded))
    ) {
      candidates.push({ form, bucket });
    }
  }

  // Most-specific-wins: when "heidelberger katechismus" matched, the also-
  // matched "katechismus" (and the unavoidable "briefe" in a German question)
  // adds only its genus bucket — hundreds of unrelated letters. A matched
  // form contained word-for-word in a longer matched form is dropped; what
  // survives is then size-capped (see MAX_SUBJECT_BUCKET).
  const subjects = [];
  const droppedSubjects = [];
  // record index -> number of distinct matched forms it carries. A letter
  // matching both "heidelberger katechismus" and "frage 60" is a more
  // specific answer than one matching only the base subject.
  const matchCount = new Map();
  for (const c of candidates) {
    const covered = candidates.some(
      (o) => o.form !== c.form && ` ${o.form} `.includes(` ${c.form} `)
    );
    if (covered) {
      droppedSubjects.push(`${c.form} (covered by more specific match)`);
      continue;
    }
    const size = new Set(c.bucket).size;
    if (size > MAX_SUBJECT_BUCKET) {
      droppedSubjects.push(`${c.form} (${size} letters, generic)`);
      continue;
    }
    subjects.push(c.form);
    for (const i of new Set(c.bucket)) matchCount.set(i, (matchCount.get(i) || 0) + 1);
  }
  return { indices: [...matchCount.keys()], subjects, droppedSubjects, matchCount };
}

// Matches one side (sender or recipient) of the person index against the
// question, with the same most-specific-wins suppression as subjects.
function matchPersonSide(index, padded) {
  const candidates = [];
  for (const [form, bucket] of index) {
    if (padded.includes(` ${form} `)) candidates.push({ form, bucket });
  }
  return candidates.filter(
    (c) => !candidates.some((o) => o.form !== c.form && ` ${o.form} `.includes(` ${c.form} `))
  );
}

// Person retrieval. When the question names people on *both* sides
// ("Welche Briefe schrieb X an Y?"), the correct letters are exactly the
// intersection of X-as-sender and Y-as-recipient — small and precise, so it
// is taken uncapped (both directions of the correspondence match, since a
// name in the question hits both indexes). With only one side named, each
// matched name is treated like a subject: genus-sized buckets are dropped,
// and bare single-word forms ("beste" could be a surname) are ignored —
// too ambiguous without a second name to intersect with.
function matchPersons(S, query) {
  const q = normalize(query);
  if (!q) return { indices: [], persons: [] };
  const padded = ` ${q} `;

  const senders = matchPersonSide(S.senderIndex, padded);
  const recipients = matchPersonSide(S.recipientIndex, padded);
  const union = (kept) => {
    const s = new Set();
    for (const c of kept) for (const i of c.bucket) s.add(i);
    return s;
  };

  if (senders.length && recipients.length) {
    const s = union(senders);
    const r = union(recipients);
    const indices = [...s].filter((i) => r.has(i));
    const persons = [...new Set([...senders, ...recipients].map((c) => c.form))];
    // exact: both correspondents named — the answer is a closed set.
    return { indices, persons, exact: indices.length > 0 };
  }

  const indices = new Set();
  const persons = [];
  for (const c of [...senders, ...recipients]) {
    if (!c.form.includes(" ")) continue;
    if (new Set(c.bucket).size > MAX_SUBJECT_BUCKET) continue;
    persons.push(c.form);
    for (const i of c.bucket) indices.add(i);
  }
  return { indices: [...indices], persons, exact: false };
}

// Regest text path. Content terms = question words minus scaffolding and
// stopwords, stemmed. All terms must co-occur in a letter's regest (AND); if
// that yields nothing and there were several terms, fall back to any term
// (OR). Buckets larger than MAX_SUBJECT_BUCKET are genus words and are
// dropped, exactly like generic subjects.
function matchRegest(S, query) {
  const terms = [
    ...new Set(
      normalize(query)
        .split(" ")
        .filter((w) => w.length >= 4 && !STOPWORDS.has(w) && /\p{L}/u.test(w))
        .map(stemWord)
    ),
  ];
  if (!terms.length) return { indices: [], terms: [], droppedTerms: [] };
  // German compounds hide the head word: "Hexenprozess", "Traumgesicht",
  // "Gichtanfall". A term also matches index keys it is a prefix of (bounded
  // so "traum" does not reach absurd lengths).
  const bucketFor = (t) => {
    const out = new Set(S.regestIndex.get(t) || []);
    if (t.length >= 4) {
      for (const [key, bucket] of S.regestIndex) {
        if (key !== t && key.length <= t.length + 12 && key.startsWith(t)) for (const i of bucket) out.add(i);
      }
    }
    return out;
  };
  const buckets = terms.map((t) => ({ t, bucket: bucketFor(t) }));
  const usable = buckets.filter((b) => b.bucket.size > 0);
  if (!usable.length) return { indices: [], terms: [], droppedTerms: [] };

  // AND only. An OR fallback was tried and turned leftover adjectives into
  // hits ("beste" from the pizza question matched 9 regests). If a term is
  // absent from every regest the question simply has no regest-path answer.
  if (usable.length < terms.length) {
    return { indices: [], terms: [], droppedTerms: terms.filter((t) => !usable.some((b) => b.t === t)).map((t) => `${t} (not in any regest)`) };
  }
  const droppedTerms = [];
  let result = [...usable[0].bucket].filter((i) => usable.every((b) => b.bucket.has(i)));
  // Several terms must form a phrase, in order and adjacent (on stems):
  // bag-of-words AND turned "Heidelberger Katechismus" into 14 letters that
  // merely mention Heidelberg and some other catechism.
  if (usable.length > 1) {
    const phrase = ` ${usable.map((b) => b.t).join(" ")} `;
    result = result.filter((i) => (S.regestStems[i] || "").includes(phrase));
  }
  if (result.length > MAX_SUBJECT_BUCKET) {
    droppedTerms.push(`${usable.map((b) => b.t).join("+")} (${result.length} letters, generic)`);
    result = [];
  }
  return { indices: result, terms: usable.map((b) => b.t), droppedTerms };
}

// Deterministic year filter. Only fires on explicitly date-shaped phrasing
// ("aus dem Jahr 1563", "datiert 1563") — a bare year in a question usually
// qualifies a subject or an edition, not a date filter.
function matchYears(S, query) {
  if (!/\bjahr\w*\b|\bdatiert\b/i.test(query)) return { indices: [], years: [] };
  const years = [...new Set([...query.matchAll(/\b(1[4-6]\d\d)\b/g)].map((m) => m[1]))];
  const indices = new Set();
  const matched = [];
  for (const y of years) {
    const bucket = S.yearIndex.get(y);
    if (!bucket) continue;
    matched.push(y);
    for (const i of bucket) indices.add(i);
  }
  return { indices: [...indices], years: matched };
}

// Direct letter lookup: "Fasse den Brief 18494 zusammen." names its target
// exactly, so retrieval is a dictionary lookup, not a search. When the
// question references letter ids and NONE resolve to a public letter, the
// whole retrieval short-circuits to empty — answering a question about a
// nonexistent letter with 30 similar-sounding ones invites the model to
// pretend (the Brief-99999 failure).
function matchBriefIds(S, query) {
  const refs = [...query.matchAll(/\bbrief\w*\s+(?:nr\.?\s*)?(\d{3,6})\b/gi)].map((m) => m[1]);
  if (!refs.length) return { indices: [], refs: [], unresolved: false };
  const indices = [];
  for (const id of refs) {
    const i = S.briefIdIndex.get(id);
    if (i !== undefined) indices.push(i);
  }
  return { indices, refs, unresolved: indices.length === 0 };
}

// Hybrid retrieval over the records of one scope. There is no either/or: both
// retrievers always run. Every letter carrying a matched keyword subject
// (uncapped) is unioned with the embedding top-K, deduplicated by letter id,
// and the merged set is ranked by cosine similarity, then cut at MIN_SCORE.
//
// Running both always matters because plenty of ordinary German words are
// themselves curated subjects — "Briefe", "Jahr", "Nachrichten" — so a
// keyword-only path would let one of those replace a good embedding search
// with a handful of unrelated letters.
// Archive-level counting/statistics is not a retrieval question: no set of
// retrieved letters can answer "how many letters are there". Left to the
// model it was flaky — refusing on one run, counting the 40 letters that
// happen to mention "Archiv" on the next. Deterministic short-circuit.
const AGGREGATE_RE = /\b(wie ?viele|wieviel|anzahl|insgesamt|die meisten|am häufigsten|durchschnittlich)\b/i;
const AGGREGATE_ANSWER =
  "Diese Frage betrifft das gesamte Archiv (Zählung oder Statistik) und kann aus einzelnen Briefen nicht beantwortet werden. Für Zahlen über den Gesamtbestand nutzen Sie bitte die Suche und Filter der ThBw-Datenbank.";

function retrieve(S, queryVec, message) {
  if (AGGREGATE_RE.test(message)) {
    return {
      hits: [],
      aggregate: true,
      subjects: [],
      droppedSubjects: [],
      persons: [],
      years: [],
      briefIdRefs: [],
      regestTerms: [],
      droppedRegestTerms: [],
      keywordMatches: 0,
      chunkMatches: 0,
      belowFloor: 0,
    };
  }
  const briefIds = matchBriefIds(S, message);
  if (briefIds.unresolved) {
    // The question asked for specific letters that don't (publicly) exist —
    // nothing else can be the right answer.
    return {
      hits: [],
      subjects: [],
      droppedSubjects: [],
      persons: [],
      years: [],
      briefIdRefs: briefIds.refs,
      keywordMatches: 0,
      chunkMatches: 0,
      belowFloor: 0,
    };
  }

  // An explicitly referenced letter IS the answer: "Fasse den Brief 18494
  // zusammen." must not union in whatever else the sentence words match
  // (the verb "Fasse" stem-matched the tag "Fass" and 19 barrel letters
  // outranked the requested one).
  const idLookup = briefIds.indices.length > 0;
  const { indices, subjects, droppedSubjects, matchCount } = idLookup
    ? { indices: [], subjects: [], droppedSubjects: [], matchCount: new Map() }
    : matchSubjects(S, message);
  const { indices: personIndices, persons, exact: exactCorrespondence } = idLookup
    ? { indices: [], persons: [], exact: false }
    : matchPersons(S, message);
  const { indices: yearIndices, years } = idLookup ? { indices: [], years: [] } : matchYears(S, message);
  const ranked = rankByCosine(S, queryVec, S.indices);

  const keyword = new Set([...indices, ...personIndices, ...yearIndices, ...briefIds.indices]);
  // "Letters from X to Y", "letters of 1563", "Brief 18494" are closed-form
  // database questions — the structured path IS the answer. Fuzzy extras
  // (embedding neighbours, transcription passages that merely mention the
  // names) can only add noise there: with them on, person questions lost
  // 10–20 points of precision to letters whose transcription named X or Y.
  // Subject questions keep the fuzzy paths — an untagged but relevant
  // letter is exactly what they are for.
  const structured = exactCorrespondence || yearIndices.length > 0 || briefIds.indices.length > 0;
  // Regest text terms: a deterministic content path, off for closed-form
  // questions (names in a regest are not the correspondence asked for).
  const regest = structured ? { indices: [], terms: [], droppedTerms: [] } : matchRegest(S, message);
  for (const i of regest.indices) keyword.add(i);
  // Transcription/commentary passages: the top chunks, mapped to letters.
  // These join the embedding path (they are similarity evidence, not
  // curated matches) and carry the matching passage for the context.
  const chunkBest = rankChunks(S, queryVec);
  const chunkIndices = structured
    ? []
    : [...chunkBest.entries()]
        .filter(([, c]) => c.score >= CHUNK_MIN_SCORE)
        .sort((a, b) => b[1].score - a[1].score)
        .slice(0, CHUNK_EXTRA_K)
        .map(([i]) => i);
  const chunkSet = new Set(chunkIndices);
  // Why each letter is in the result — shown to the model, because a letter
  // buried under 42 tags was denied to carry the asked-for tag at all.
  const reasonByIndex = new Map();
  const addReason = (list, reason) => {
    for (const i of list) {
      if (!reasonByIndex.has(i)) reasonByIndex.set(i, []);
      reasonByIndex.get(i).push(reason);
    }
  };
  addReason(indices, "Schlagwort passt zur Frage");
  addReason(personIndices, "Absender/Empfänger passt zur Frage");
  addReason(yearIndices, `Jahr ${years.join("/")} passt zur Frage`);
  addReason(briefIds.indices, "Brief-Nummer in der Frage genannt");
  if (regest.terms.length) addReason(regest.indices, `Regest nennt: ${regest.terms.join(", ")}`);
  // With keyword evidence in hand the embedding path is a supplement, not
  // the main course — cap how many embedding-only extras it may add.
  const embedK = structured ? 0 : keyword.size ? EMBED_EXTRA_K : TOP_K;
  const topK = new Set(ranked.slice(0, embedK).map((h) => h.index));

  // `ranked` is already sorted, so walking it preserves cosine order and keeps
  // the best-scoring copy of any letter that both retrievers returned.
  const seenIds = new Set();
  const hits = [];
  let belowFloor = 0;
  for (const hit of ranked) {
    if (!keyword.has(hit.index) && !topK.has(hit.index) && !chunkSet.has(hit.index)) continue;
    if (seenIds.has(hit.record.id)) continue;
    seenIds.add(hit.record.id);
    const chunk = chunkBest.get(hit.index);
    // The floor gates only the fuzzy path: a keyword hit is backed by a
    // curated tag and stays in regardless of its cosine score. A letter
    // reached through a passage is judged on the passage score.
    if (!keyword.has(hit.index) && hit.score < MIN_SCORE && !chunkSet.has(hit.index)) {
      belowFloor++;
      continue;
    }
    if (chunk) {
      hit.chunkText = chunk.text;
      hit.chunkKind = chunk.kind;
      hit.chunkScore = chunk.score;
      if (chunk.score > hit.score) hit.score = chunk.score;
    }
    hit.reasons =
      reasonByIndex.get(hit.index) ||
      (chunkSet.has(hit.index)
        ? [`inhaltlich ähnliche Passage in ${chunk.kind === "volltext" ? "der Transkription" : "der Erläuterung"} (Embedding)`]
        : ["inhaltlich ähnlich (Embedding)"]);
    // Curated tag matches outrank regest-text matches: with CONTEXT_MAX
    // letters in the prompt, the editors' judgement goes first.
    hit.specificity =
      (briefIds.indices.includes(hit.index) ? 100 : 0) +
      2 * (matchCount.get(hit.index) || 0) +
      (personIndices.includes(hit.index) ? 2 : 0) +
      (regest.indices.includes(hit.index) ? 1 : 0);
    hits.push(hit);
  }

  // Context order = evidence order. Letters backed by curated matches come
  // before embedding-only extras, the most specifically matched first;
  // cosine only breaks ties. Letter 25851 — the one letter tagged
  // "…, Frage 60" — sat at position 55 of 57 by cosine and was overlooked
  // by the model in favour of a blanket "none of these mention Frage 60".
  hits.sort((a, b) => {
    const ka = keyword.has(a.index) ? 1 : 0;
    const kb = keyword.has(b.index) ? 1 : 0;
    return kb - ka || b.specificity - a.specificity || b.score - a.score;
  });

  return {
    hits,
    subjects,
    matchedForms: new Set(subjects),
    droppedSubjects,
    persons,
    years,
    briefIdRefs: briefIds.refs,
    regestTerms: regest.terms,
    droppedRegestTerms: regest.droppedTerms,
    keywordMatches: keyword.size,
    chunkMatches: chunkIndices.length,
    belowFloor,
  };
}

const MAX_TAGS_IN_CONTEXT = 12;

function buildContext(hits, matchedForms = new Set()) {
  return hits
    .map(({ record: r, reasons }, i) => {
      const n = i + 1;
      const who = [
        r.senders.length ? `Von: ${r.senders.join(", ")}` : null,
        r.recipients.length ? `An: ${r.recipients.join(", ")}` : null,
        r.dateDisplay ? `Datum: ${r.dateDisplay}` : null,
        r.placesSent.length ? `Absendeort: ${r.placesSent.join(", ")}` : null,
      ]
        .filter(Boolean)
        .join(" | ");
      const parts = [`[${n}] Brief ${r.id} (${r.url})`, who];
      if (reasons?.length) parts.push(`Treffer: ${reasons.join("; ")}`);
      // The editors' subject tags are why most letters are in the context at
      // all — and a tag is assigned on the editors' reading of the manuscript,
      // so the regest often never spells the subject out. The tags that
      // matched the question go first and separately: buried among 42 tags,
      // "Falsche Apostel" on letter 33960 and "Heidelberger Katechismus,
      // Frage 60" on 25851 were both overlooked and denied by the model.
      const tags = r.keywordSubjects || [];
      const variants = r.subjectVariants || [];
      const hitTags = [
        ...tags.filter((t) => subjectForms(t).some((f) => matchedForms.has(f))),
        ...variants.filter((v) => subjectForms(v).some((f) => matchedForms.has(f))),
      ];
      const otherTags = tags.filter((t) => !hitTags.includes(t));
      if (hitTags.length) parts.push(`Treffer-Schlagwort (Grund für die Auswahl): ${hitTags.join("; ")}`);
      if (otherTags.length) {
        const shown = otherTags.slice(0, MAX_TAGS_IN_CONTEXT).join("; ");
        const more =
          otherTags.length > MAX_TAGS_IN_CONTEXT ? ` (+${otherTags.length - MAX_TAGS_IN_CONTEXT} weitere)` : "";
        parts.push(`${hitTags.length ? "Weitere Schlagworte" : "Schlagworte (Editoren)"}: ${shown}${more}`);
      }
      if (r.incipit) parts.push(`Incipit: "${r.incipit}"`);
      // The synthetic flag finally reaches the model: prompt rule 6 asks it
      // to mark auto-generated summaries, which it could never do while the
      // context hid which regests were synthesised (handoff §6.5).
      parts.push(
        r.regestSynthetic
          ? `${r.regest}\n(Automatisch aus Metadaten generierte Zusammenfassung — kein editorisches Regest vorhanden.)`
          : r.regest
      );
      // Primary-source evidence for the top hits: the verbatim transcription
      // excerpt (early-modern German/Latin). Limited to the first few letters
      // so 60 excerpts can't blow up the prompt.
      // The passage that matched the question beats the first 1,500 chars.
      if (hits[i].chunkText) {
        const label = hits[i].chunkKind === "volltext" ? "Transkription (Treffer-Passage)" : "Editorische Erläuterung (Treffer-Passage)";
        parts.push(`${label}: ${hits[i].chunkText}`);
      } else if (r.volltext && i < VOLLTEXT_IN_CONTEXT) {
        parts.push(`Transkription (Auszug): ${r.volltext}`);
      }
      if (r.erlaeuterung && i < VOLLTEXT_IN_CONTEXT) {
        parts.push(`Editorische Erläuterung: ${r.erlaeuterung}`);
      }
      return parts.filter(Boolean).join("\n");
    })
    .join("\n\n");
}

const SYSTEM_PROMPT = `Du bist ein Assistent für das Briefarchiv der Theologenbriefwechsel der Kurpfalz (1550–1620). Antworte auf Deutsch, Englisch oder Französisch — in der Sprache, in der die Frage gestellt wurde.

STRIKTE REGELN:
1. Antworte NUR auf Basis der unten bereitgestellten Briefe. Erfinde NICHTS.
2. Jede Aussage MUSS mit einer Brief-ID belegt werden, z.B. [Brief 18495]. Nenne AUSSCHLIESSLICH Brief-IDs, die in den Quellenausschnitten vorkommen — erwähne keine anderen Nummern, auch nicht mit Einschränkung.
3. Nur wenn KEIN bereitgestellter Brief ein zur Frage passendes Treffer-Schlagwort trägt UND auch kein Regest die Frage beantwortet, sage klar: "Die vorliegenden Briefe enthalten dazu keine Informationen." Trägt auch nur ein Brief ein passendes Treffer-Schlagwort, dann IST dieser Brief die Antwort: Beginne mit ihm, nicht mit einer Verneinung. Du darfst anmerken, dass das Regest den Begriff nicht wörtlich nennt.
4. Unterscheide zwischen dem, was ein Brief explizit sagt (Regest), und Briefen, die nur Metadaten haben — kennzeichne letztere als "(nur Metadaten, kein Regest vorhanden)".
5. Fasse dich kurz und präzise. Keine Spekulationen, keine Hintergrundinformationen aus deinem eigenen Wissen.
5a. Dein Einleitungssatz darf der Liste nicht widersprechen: Wenn du Briefe aufführst, die etwas erwähnen, beginne nicht mit "Keiner der Briefe erwähnt …". Einschränkungen und Zweifel gehören HINTER die Liste, nicht davor.
6. Wenn ein Brief als automatisch generierte Zusammenfassung markiert ist, weise darauf hin.
7. Fragen der Form "Welche Briefe ..." (erwähnen X / schrieb X an Y / stammen aus Jahr Z) sind Aufzählungsfragen: Die bereitgestellten Briefe SIND das Suchergebnis aus dem gesamten Archiv. Liste sie VOLLSTÄNDIG auf (jeden passenden Brief, keine Auswahl, keine Kürzung — bei vielen Treffern eine kompakte Zeile pro Brief: Nummer, Absender, Empfänger, Datum, Kurzinhalt) — auch wenn zu einem Brief nur Metadaten vorliegen. Verweigere solche Fragen NICHT. Bei "X an Y" achte auf die Richtung: Absender X, Empfänger Y (siehe "Von:"/"An:"); Briefe der Gegenrichtung ggf. getrennt als solche kennzeichnen.
7b. Die Zeile "Treffer" nennt, warum ein Brief im Suchergebnis steht; "Treffer-Schlagwort" ist das Schlagwort, das zur Frage passt. Ein Brief mit Treffer-Schlagwort behandelt das gefragte Thema laut Editoren — führe ihn auf, auch wenn das Regest den Begriff nicht wörtlich nennt. Nennt die Frage einen speziellen Aspekt (z.B. "Frage 60"), dann prüfe JEDEN Brief auf ein Treffer-Schlagwort mit genau diesem Aspekt und führe diese Briefe zuerst und ausdrücklich auf — sie stehen in der Liste vorne.
7a. Nur bei echter Zahlen-Statistik über das GESAMTE Archiv (z.B. "Wie viele Briefe gibt es insgesamt?", "Wer schrieb die meisten Briefe?") antworte: "Diese Frage betrifft das gesamte Archiv und kann aus den bereitgestellten Briefen nicht beantwortet werden."
8. Wenn die Frage eine umfassende Zusammenfassung des ganzen Archivs oder eines ganzen Themengebiets verlangt, erkläre, dass du nur die bereitgestellten Briefe interpretieren kannst.
9. Wenn nach einem Brief gefragt wird, der nicht in den bereitgestellten Quellen enthalten ist, sage das klar — tu niemals so, als hättest du ihn gelesen.
10. Die Zeile "Schlagworte (Editoren)" enthält die von den Editoren der Edition vergebenen Sachschlagworte. Ein Brief, dessen Schlagwort zum gefragten Thema passt, BEHANDELT dieses Thema laut Editoren — auch wenn das Regest den Begriff nicht wörtlich nennt. Führe solche Briefe auf und stütze dich für den Inhalt auf das Regest.`;

function extractCitedIds(answer) {
  return [...new Set([...answer.matchAll(/Brief\s+(?:Nr\.?\s*)?(\d{3,6})/gi)].map((m) => m[1]))];
}

// Prompt rules alone do not reliably stop the model from citing letter
// numbers that are not in the sources (observed: digit-mutations of real
// ids on metadata-only questions). This is a deterministic guard: validate
// the citations, and on violation retry once with an explicit correction.
// A scholarly answer citing a nonexistent source is worse than no answer.
// The model's own refusal phrasing (rule 3). Checked on the opening of the
// answer only — a caveat later in the text is legitimate.
function opensWithRefusal(answer) {
  // Also catches "Keine der Quellen erwähnt Genf …" openings that then go on
  // to list a letter mentioning Genf — the contradiction the reviewer flagged.
  return /^\W*(die vorliegenden briefe enthalten dazu keine informationen|kein(e|er)?\s+(der|des)?\s*(bereitgestellten|vorliegenden|quellen|brief))/i.test(
    answer.trim().slice(0, 160)
  );
}

// Retry instructions must not leak the retry into the answer: the model
// Follow-up questions ("Und was schrieb er 1563?") carry pronouns and
// references the retrieval indexes cannot resolve. When the client sends
// conversation history, the question is first rewritten into a
// self-contained one and retrieval runs on the rewrite. Every failure path
// falls back to the original question, so a lost rewrite can only cost
// quality, never availability.
const HISTORY_MAX_TURNS = 3; // question/answer pairs kept from the client
const HISTORY_SNIPPET = 700; // chars per history entry handed to the model

function sanitizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (t) =>
        t &&
        (t.role === "user" || t.role === "assistant") &&
        typeof t.content === "string" &&
        t.content.trim()
    )
    .slice(-2 * HISTORY_MAX_TURNS)
    .map((t) => ({ role: t.role, content: t.content.slice(0, HISTORY_SNIPPET) }));
}

async function rewriteQuestion(question, history) {
  const transcript = history
    .map((t) => `${t.role === "assistant" ? "Antwort" : "Frage"}: ${t.content}`)
    .join("\n");
  try {
    const completion = await deepseek.chat.completions.create({
      ...llm.extra,
      model: CHAT_MODEL,
      temperature: 0,
      max_tokens: 200,
      messages: [
        {
          role: "system",
          content:
            "Du formulierst die letzte Frage eines Gesprächs als eigenständige Suchanfrage um. " +
            "Ersetze Pronomen und Verweise (er, sie, davon, diese Briefe, der zweite …) durch die " +
            "konkreten Namen, Brief-Nummern oder Begriffe aus dem Gesprächsverlauf. Ändere sonst " +
            "nichts: keine neuen Themen, keine Antwort, keine Erklärung. Ist die letzte Frage " +
            "bereits eigenständig, gib sie unverändert zurück. Gib NUR die Frage aus.",
        },
        {
          role: "user",
          content: `Gesprächsverlauf:\n${transcript}\n\nLetzte Frage: ${question}`,
        },
      ],
    });
    const out = (completion.choices[0]?.message?.content ?? "").trim();
    // Deterministic sanity floor: a usable rewrite is one line, non-empty
    // and not an essay — anything else means the model answered instead of
    // rewriting, and the original question is the safer query.
    if (!out || out.includes("\n") || out.length > 400) return null;
    return out;
  } catch {
    return null;
  }
}

// otherwise opens with "Entschuldigung für den Fehler …" and the end user,
// who never saw a first attempt, is left wondering what went wrong.
const RETRY_STYLE =
  " Antworte direkt und vollständig, ohne Bezug auf deine vorherige Antwort — keine Entschuldigung, keine Erwähnung einer Korrektur.";

// Second deterministic guard, same shape as the citation guard: an answer
// that opens with "no information" although letters backed by a curated
// match (subject tag / correspondent / year / id) were in the context is a
// false refusal — observed on letter 25851 ("…, Frage 60") three prompt
// revisions in a row. Retry once with the evidence named explicitly.
async function generateAnswer(question, context, allowedIds, evidenceIds = [], history = []) {
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    // Prior turns come before the sources so follow-up phrasings ("davon",
    // "der zweite Brief") resolve; the citation guard below still holds the
    // answer to the CURRENT sources only.
    ...history,
    {
      role: "user",
      content: `Quellenausschnitte:\n\n${context}\n\nFrage: ${question}`,
    },
  ];
  const complete = async (msgs, attempt = 0) => {
    try {
      const completion = await deepseek.chat.completions.create({
        ...llm.extra,
        model: CHAT_MODEL,
        temperature: 0.3,
        // Enumerations over 40+ letters were being cut off at ~25 entries.
        max_tokens: 8192,
        messages: msgs,
      });
      return completion.choices[0]?.message?.content ?? "";
    } catch (err) {
      // One backoff retry on transport-level failures (DNS blip, reset,
      // 5xx) — the sort of error that resolves itself in seconds. Auth and
      // 4xx errors are not retried.
      const transient = !err?.status || err.status >= 500 || err.status === 429;
      if (attempt < 1 && transient) {
        await new Promise((r) => setTimeout(r, 2000));
        return complete(msgs, attempt + 1);
      }
      throw err;
    }
  };

  let answer = await complete(messages);
  let citationRetry = false;
  let refusalRetry = false;

  const invented = extractCitedIds(answer).filter((id) => !allowedIds.has(id));
  if (invented.length) {
    citationRetry = true;
    answer = await complete([
      ...messages,
      { role: "assistant", content: answer },
      {
        role: "user",
        content:
          `Deine Antwort nennt Brief-Nummern, die NICHT in den Quellenausschnitten vorkommen: ` +
          `${invented.join(", ")}. Formuliere die Antwort neu und nenne ausschließlich ` +
          `Brief-Nummern, die in den Quellenausschnitten stehen. Erwähne keine anderen Nummern.` +
          RETRY_STYLE,
      },
    ]);
  }

  if (evidenceIds.length && opensWithRefusal(answer)) {
    refusalRetry = true;
    answer = await complete([
      ...messages,
      { role: "assistant", content: answer },
      {
        role: "user",
        content:
          `Deine Antwort beginnt mit einer Verneinung, obwohl folgende Briefe laut Editoren zur Frage passen ` +
          `(siehe ihre Zeile "Treffer" / "Treffer-Schlagwort"): ${evidenceIds.slice(0, 20).join(", ")}` +
          `${evidenceIds.length > 20 ? " u. a." : ""}. Formuliere die Antwort neu: Beginne mit diesen Briefen als ` +
          `Antwort (Nummer, Absender, Empfänger, Datum, Inhalt laut Regest). Verwende NICHT die Formulierung ` +
          `"keine Informationen". Du darfst anmerken, wenn ein Regest den Begriff nicht wörtlich nennt.` +
          RETRY_STYLE,
      },
    ]);
  }
  return { answer, citationRetry, refusalRetry };
}

const guard = createAbuseGuard();
const loginCheck = createLoginCheck();
const app = express();
app.disable("x-powered-by");
// Served at https://thbw.hadw-bw.de/api/v1/chat/ through the THBW backend,
// which proxies /api/v1/chat/<rest> to this server as /<rest> (prefix
// stripped). A proxy that keeps the prefix works too: a request under
// BASE_PATH is routed as if it came to the root. The page itself uses
// relative URLs only.
const BASE_PATH = (process.env.BASE_PATH ?? "/api/v1/chat").replace(/\/+$/, "");
if (BASE_PATH) {
  app.use((req, res, next) => {
    const rest = req.url.slice(BASE_PATH.length);
    if (!req.url.startsWith(BASE_PATH) || (rest && !/^[/?]/.test(rest))) return next();
    if (!rest.startsWith("/")) return res.redirect(301, `${BASE_PATH}/${rest}`); // "/api/v1/chat" -> "/api/v1/chat/"
    req.url = rest;
    next();
  });
}

// The public service is same-origin (the UI and the API are both under
// /api/v1/chat/), so it sends no CORS headers; local development keeps them
// open.
if (!PRODUCTION) app.use(cors());
app.use(express.json({ limit: process.env.BODY_LIMIT || "512kb" }));
app.use(guard.bodyErrors);
// req.user from a verified THBW login token (server/login.js); it picks the
// data scope of every request below.
app.use(loginCheck.middleware);
app.use(guard.middleware);
app.use(express.static(PUBLIC_DIR));

const scopeOf = (req) => (req.user ? scopes.all : scopes.public);
const agentOf = (req) => (req.user ? agents.all : agents.public);

// What the page shows about the visitor: whether login is checked at all,
// and the THBW account the token it sent belongs to.
app.get("/api/session", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ login: loginCheck.enabled, user: req.user });
});

app.post("/api/chat", async (req, res) => {
  try {
    const { message, history: rawHistory } = req.body;
    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "Missing 'message' string in request body." });
    }

    const history = sanitizeHistory(rawHistory);
    let searchQuery = message;
    if (history.length) {
      const rewritten = await rewriteQuestion(message, history);
      if (rewritten) searchQuery = rewritten;
    }

    const queryVec = await embedQuery(searchQuery);
    const retrieved = retrieve(scopeOf(req), queryVec, searchQuery);
    const {
      subjects, matchedForms, droppedSubjects, persons, years, briefIdRefs,
      regestTerms, droppedRegestTerms, keywordMatches, chunkMatches, belowFloor,
    } = retrieved;
    const { hits, reranked, dropped: rerankDropped } = await applyRerank(searchQuery, retrieved.hits);

    // Nothing cleared the relevance floor: answering from an empty source list
    // would only invite invention, so say so instead of prompting the model.
    let answer = retrieved.aggregate
      ? AGGREGATE_ANSWER
      : "Zu dieser Frage findet sich im Archiv kein hinreichend relevanter Brief.";
    let citationRetry = false;
    let refusalRetry = false;
    if (hits.length) {
      // Every hit is cited back to the caller; only the prompt is trimmed.
      const allowedIds = new Set(hits.map((h) => String(h.record.id)));
      const inContext = hits.slice(0, CONTEXT_MAX);
      // Letters the curated indexes matched (not embedding-only extras).
      const evidenceIds = inContext.filter((h) => h.specificity > 0 || h.reasons?.some((r) => !r.startsWith("inhaltlich"))).map((h) => String(h.record.id));
      try {
        ({ answer, citationRetry, refusalRetry } = await generateAnswer(
          message,
          buildContext(inContext, matchedForms),
          allowedIds,
          evidenceIds,
          history
        ));
      } catch (err) {
        // Retrieval succeeded; only the cloud generation step failed. Say so
        // precisely — "Connection error." gave the user no way to tell
        // whether search, the model, or the network was at fault.
        const cause = err?.cause?.cause?.code || err?.cause?.code || err?.status || err?.message;
        console.error("Generation failed:", cause);
        return res.status(503).json({
          error:
            `Die Suche hat ${hits.length} Briefe gefunden, aber der Antwortdienst (DeepSeek) ` +
            `ist derzeit nicht erreichbar (${cause}). Bitte Netzwerk/DNS prüfen und erneut versuchen.`.replace("(DeepSeek)", `(${llm.provider})`),
          sources: [],
        });
      }
    }

    res.json({
      answer,
      retrieval: {
        matchedSubjects: subjects,
        droppedSubjects,
        matchedPersons: persons,
        matchedYears: years,
        briefIdRefs,
        regestTerms,
        droppedRegestTerms,
        keywordMatches,
        chunkMatches,
        reranked,
        rerankDropped,
        embeddingTopK: TOP_K,
        minScore: MIN_SCORE,
        belowFloor,
        matches: hits.length,
        inContext: Math.min(hits.length, CONTEXT_MAX),
        citationRetry,
        refusalRetry,
        rewrittenQuery: searchQuery === message ? undefined : searchQuery,
      },
      // inContext marks what the model actually saw (the prompt is trimmed
      // to CONTEXT_MAX) — the UI must not present the rest as evidence for
      // the answer. hasRegest now means what it says: a synthesised
      // metadata abstract is not a scholarly regest.
      sources: hits.map(({ record: r, score, reasons, chunkText, chunkKind, rerank }, i) => ({
        id: r.id,
        url: r.url,
        score: Number(score.toFixed(3)),
        rerank: rerank === undefined ? undefined : Number(rerank.toFixed(3)),
        reasons,
        passage: chunkText ? { kind: chunkKind, text: chunkText } : undefined,
        long: r.long,
        dateDisplay: r.dateDisplay,
        senders: r.senders,
        recipients: r.recipients,
        regest: r.regest,
        regestSynthetic: Boolean(r.regestSynthetic),
        cmif: r.cmif,
        sichtbar: r.sichtbar,
        hasRegest: !r.regestSynthetic,
        hasFullText: Boolean(r.hasFullText),
        inContext: i < CONTEXT_MAX,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err.message || err) });
  }
});

// Retrieval-only endpoint for the evaluation harness (test/). Runs the exact
// same pipeline as /api/chat but stops before generation, so eval runs are
// fast and deterministic — retrieval quality can be measured without the
// latency and nondeterminism of a chat-model call. Not used by the UI.
app.post("/api/retrieve", async (req, res) => {
  try {
    const { message, history: rawHistory } = req.body;
    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "Missing 'message' string in request body." });
    }
    // Same follow-up handling as /api/chat, so this endpoint stays a
    // faithful preview of the full pipeline.
    const history = sanitizeHistory(rawHistory);
    let searchQuery = message;
    if (history.length) {
      const rewritten = await rewriteQuestion(message, history);
      if (rewritten) searchQuery = rewritten;
    }
    const queryVec = await embedQuery(searchQuery);
    const retrieved = retrieve(scopeOf(req), queryVec, searchQuery);
    const { subjects, droppedSubjects, persons, years, briefIdRefs, regestTerms, droppedRegestTerms, keywordMatches, chunkMatches, belowFloor } = retrieved;
    const { hits, reranked, dropped: rerankDropped } = await applyRerank(searchQuery, retrieved.hits);
    res.json({
      retrieval: {
        matchedSubjects: subjects,
        droppedSubjects,
        matchedPersons: persons,
        matchedYears: years,
        briefIdRefs,
        regestTerms,
        droppedRegestTerms,
        keywordMatches,
        chunkMatches,
        reranked,
        rerankDropped,
        embeddingTopK: TOP_K,
        minScore: MIN_SCORE,
        belowFloor,
        matches: hits.length,
        inContext: Math.min(hits.length, CONTEXT_MAX),
        rewrittenQuery: searchQuery === message ? undefined : searchQuery,
      },
      sources: hits.map(({ record: r, score, reasons, rerank, chunkKind }) => ({
        id: r.id,
        score: Number(score.toFixed(3)),
        rerank: rerank === undefined ? undefined : Number(rerank.toFixed(3)),
        reasons,
        passage: chunkKind,
        sichtbar: r.sichtbar,
      })),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: String(err.message || err) });
  }
});

// The example questions shown in the UI sidebar — the eval question set,
// grouped by the retrieval path that answers it. Read from the test
// fixtures so the sidebar follows the eval set automatically; the small
// curated list below covers the handwritten questions (defined in
// test/eval.js) and stays useful when fixtures are absent.
app.get("/api/questions", async (req, res) => {
  // Shown as cards on the empty conversation screen; the groups below are
  // listed under them.
  const featured = [
    "Fasse den Brief 18494 zusammen.",
    "Welche Briefe schrieb Kaspar Olevian an Heinrich Bullinger?",
    "Welches Ereignis wird in den Briefen am häufigsten thematisiert?",
    "Welche Briefe enthalten die schärfste Polemik?",
  ];
  const groups = [
    {
      // Daniel Degen's research questions (2026-09-04, plus emotions and
      // Polemik) — archive-level questions the one-shot path cannot answer.
      title: "Archivfragen",
      questions: [
        "Welche Briefe behandeln Nachrichten aus dem Ausland (von Deutschland aus gesehen)?",
        "Welches Ereignis wird in den Briefen am häufigsten thematisiert?",
        "Welche Bibelstelle wird am Häufigsten im Zusammenhang mit dem Abendmahl erwähnt?",
        "Suche Briefe, die von Frauen geschrieben wurden",
        "Suche Briefe, deren Regesten unvollständige Sätze enthalten",
        "Welche Briefautoren sind mehr auf konfessionelle (religiöse) Versöhnung und Ausgleich bedacht als auf Abgrenzung?",
        "Welche Emotionen werden in den Briefen thematisiert? a) Analysiere die Schlagworte. b) Analysiere die Regesten.",
        "Welche Briefe enthalten die schärfste Polemik?",
      ],
    },
    {
      title: "Demo & Kontrolle",
      questions: [
        "Welche Briefe erwähnen den Heidelberger Katechismus?",
        "Welche Briefe betreffen Frage 60 des Heidelberger Katechismus?",
        "Welche Briefe schrieb Kaspar Olevian an Heinrich Bullinger?",
        "Welche Briefe stammen aus dem Jahr 1563?",
        "Fasse den Brief 18494 zusammen.",
        "Wer schickte Calvin die lateinische Übersetzung des Heidelberger Katechismus?",
        "Wie viele Briefe enthält das Archiv insgesamt?",
        "Fasse den Brief 99999 zusammen.",
        "Was ist das beste Rezept für Pizza?",
      ],
    },
  ];
  try {
    const gen = JSON.parse(
      await readFile(path.join(__dirname, "..", "test", "fixtures", "generated_questions.json"), "utf8")
    );
    const byTemplate = { sache: [], person: [], inhalt: [] };
    for (const q of gen.questions) byTemplate[q.template]?.push(q.text);
    if (byTemplate.sache.length) groups.push({ title: "Themen (Schlagworte)", questions: byTemplate.sache });
    if (byTemplate.person.length) groups.push({ title: "Personen (Absender → Empfänger)", questions: byTemplate.person });
    if (byTemplate.inhalt.length) groups.push({ title: "Inhalt (Regest-Text)", questions: byTemplate.inhalt });
  } catch {
    /* fixtures not built — curated group alone */
  }
  res.json({ featured, groups });
});

// Agentic path (server/agent.js): the model drives deterministic tools —
// metadata filter, group-by count, value lookup, full-letter read — plus the
// hybrid search above, over the same public indexes. Same request shape as
// /api/chat, same source-card shape back, plus the tool trace. The one-shot
// /api/chat stays as is (and so does its eval); this is the path for
// archive-level questions it cannot answer (counting, "written by women",
// "most-cited Bible passage with X").
const agents = { public: null, all: null };
const hybridSearchIn = (S) => async (query) => {
  const queryVec = await embedQuery(query);
  const retrieved = retrieve(S, queryVec, query);
  const { hits } = await applyRerank(query, retrieved.hits);
  return { hits, retrieved };
};

app.post("/api/agent", async (req, res) => {
  try {
    const { message, history: rawHistory, context } = req.body;
    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "Missing 'message' string in request body." });
    }
    const agent = agentOf(req);
    if (!agent) return res.status(503).json({ error: "Agent not initialised." });
    const history = sanitizeHistory(rawHistory);
    const started = Date.now();
    const out = await agent.run(message, history, { context: sanitizeContext(context) });
    res.json({
      answer: out.answer,
      agent: {
        steps: out.steps,
        trace: out.trace,
        citationRetry: out.citationRetry,
        citedIds: out.citedIds,
        seenCount: out.seenCount,
        usage: out.usage,
        ms: Date.now() - started,
        jobs: req.user ? agent.jobs() : [],
      },
      sources: out.sources,
      lists: out.lists,
      confirm: out.confirm,
    });
  } catch (err) {
    const cause = err?.cause?.cause?.code || err?.cause?.code || err?.status || err?.message;
    console.error("Agent failed:", cause);
    res.status(503).json({ error: `Der Agent konnte die Frage nicht bearbeiten (${cause}).`, sources: [] });
  }
});

// The same run as server-sent events: tool steps live, answer token by
// token, aborted when the client disconnects (server/agentStream.js). The UI
// sends every question here; /api/agent stays for the eval harness.
app.post("/api/agent/stream", streamAgent({ getAgent: agentOf, sanitizeHistory }));

// Background classification jobs (classify_letters over a large scope).
// Only logged-in visitors can start one (after confirming it), so only they
// see them: a guest has no use for another person's criterion and progress,
// and an intern criterion is no guest's business.
app.get("/api/agent/jobs", (req, res) => {
  res.json({ jobs: agents.all && req.user ? agents.all.jobs() : [] });
});

// Starts an archive-wide classify_letters run the visitor confirmed with the
// button under an answer ({id} from the answer's `confirm`). Only for a
// logged-in visitor; the model can never start one (server/classify.js).
app.post("/api/classify/start", async (req, res) => {
  if (!req.user) return res.status(403).json({ error: "Nur für auf der THBW-Seite angemeldete Nutzer.", code: "login_required" });
  const id = typeof req.body?.id === "string" ? req.body.id : "";
  if (!/^[0-9a-f-]{36}$/.test(id)) return res.status(400).json({ error: "Unbekannte Auswertung.", code: "bad_id" });
  const out = await agents.all.startClassify(id);
  if (out.error) return res.status(out.error === "busy" ? 409 : 410).json({ error: out.message, code: out.error });
  if (out.job) console.log(`classify job started after confirmation: ${out.job.total} letters`);
  res.json({ job: out.job, message: out.message, jobs: agents.all.jobs() });
});

// For monitoring: answers only once the indexes are loaded (the server
// listens after loading), costs no model call. `data.release` is the name of
// the data dir in use (the release a `current` symlink points to).
app.get("/api/health", (req, res) => {
  res.json({
    ok: true,
    agent: Boolean(agents.public && agents.all),
    letters: records.length,
    scopes: { public: scopes.public?.indices.length ?? 0, all: scopes.all?.indices.length ?? 0 },
    guestCheck,
    subjects: scopes.all?.subjectIndex.size ?? 0,
    chunks: chunks.length,
    rerank: rerankEnabled,
    rerankProvider: reranker.provider,
    chatModel: CHAT_MODEL,
    llmProvider: llm.provider,
    batchProvider: process.env.LLM_BATCH_PROVIDER || "every provider with a key",
    embedProvider: EMBED_PROVIDER,
    embedModel: EMBED_MODEL,
    data: {
      release: DATA_RELEASE,
      builtAt: dataInfo.corpus?.builtAt || null,
      check: dataInfo.check ? { ok: dataInfo.check.ok, checkedAt: dataInfo.check.checkedAt } : null,
    },
    classifyPublicMax: Number.isFinite(CLASSIFY_PUBLIC_MAX) ? CLASSIFY_PUBLIC_MAX : "off",
    login: loginCheck.stats(),
    agentLog: AGENT_LOG,
    limits: guard.stats(),
    version: APP_VERSION,
    node: process.version,
    memoryMB: Math.round(process.memoryUsage().rss / 1e6),
    uptimeS: Math.round(process.uptime()),
  });
});

if (!existsSync(path.join(DATA_DIR, "corpus.jsonl"))) {
  console.error(
    `No corpus.jsonl in ${DATA_DIR}. Build one with npm run build:corpus (development) ` +
      `or scripts/refresh-data.sh (deployment, see Docs/DEPLOYMENT.md).`
  );
  process.exit(1);
}
const DATA_RELEASE = path.basename(realpathSync(DATA_DIR));
const APP_VERSION = process.env.APP_VERSION || JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

await loadDataInfo();
await loadIndex();
await loadChunkIndex();
await checkGuestScope();
await probeRerank();
for (const name of ["public", "all"]) {
  const S = scopes[name];
  agents[name] = await createAgent({
    scope: name,
    records: S.recs,
    indices: S.indices,
    mask: name === "public" ? guestView.mask : (t) => t,
    dataDir: DATA_DIR,
    hybridSearch: hybridSearchIn(S),
    embed: embedQuery,
    client: deepseek,
    model: CHAT_MODEL,
    extra: llm.extra,
    extractCitedIds,
    normalize,
    log: logAgentRun,
  });
}
console.log(`Agent tools ready: ${Object.keys(agents.all.tools).join(", ")} (max ${process.env.AGENT_MAX_STEPS || 8} steps).`);
console.log(`Data: ${DATA_DIR} (${dataInfo.corpus?.builtAt ? `built ${dataInfo.corpus.builtAt}` : "no corpus.meta.json"}).`);
const limits = guard.stats();
console.log(`Limits: ${limits.questionsAtOnce.max ?? "unlimited"} questions at once, messages up to ${limits.maxMessageChars} chars; no limit per visitor, no cookie.`);
console.log(
  `classify_letters: guests read at most ${Number.isFinite(CLASSIFY_PUBLIC_MAX) ? CLASSIFY_PUBLIC_MAX : "(no cap)"} uncached regests per call; ` +
    `logged-in visitors start archive-wide runs after confirming them (estimate: ${(await agents.all.classifyRate()).lettersPerSecond} letters/s).`
);
console.log(
  loginCheck.enabled
    ? `Login: THBW tokens checked against ${process.env.THBW_API_URL} (roles ${loginCheck.stats().roles.join(", ")}); logged-in visitors search all letters.`
    : "Login: off (THBW_API_URL not set); every visitor is a guest and searches the offen letters only."
);
console.log(`Agent log: ${AGENT_LOG}${AGENT_LOG === "off" ? "" : ` -> ${AGENT_LOG_FILE}`}.`);
if (process.env.PUBLIC_ONLY === "1") console.warn("NOTE: PUBLIC_ONLY=1 is ignored by the server: the data dir is a full build, guests get the checked public scope.");
// Netways keeps questions and letters in Germany; DeepSeek and Zhipu are
// for development only (decided 2026-11).
if (PRODUCTION) {
  const batch = (process.env.LLM_BATCH_PROVIDER || "").toLowerCase();
  const netways = (name) => name.startsWith("netways");
  const off = [
    !netways(llm.provider) && `LLM_PROVIDER=${llm.provider}`,
    !netways(batch) && `LLM_BATCH_PROVIDER=${batch || "(unset: every provider with a key)"}`,
    EMBED_PROVIDER !== "netways" && `EMBED_PROVIDER=${EMBED_PROVIDER}`,
  ].filter(Boolean);
  if (off.length) console.warn(`WARNING: production should use Netways for everything; set ${off.join(", ")} to a Netways provider.`);
}
const HOST = process.env.HOST || "127.0.0.1";
app.listen(PORT, HOST, () => {
  console.log(`ThBw RAG chatbot running at http://${HOST}:${PORT}`);
});
