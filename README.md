# ThBW RAG Chatbot

RAG chatbot over the Theologenbriefwechsel der Kurpfalz (1550–1620) letter archive
from the Heidelberger Akademie der Wissenschaften.

Standalone and local-only: it lives entirely outside the original `ThBw/` and
`dataset/` code, touches nothing in those directories, and only *reads* from the
restored local MongoDB `letters` database.

## Status (2026-11-13)

- All of Daniel Degen's test questions are answered by the agent: the six of
  2026-09-04, question 7 (emotions: Schlagworte vs. Regest) and the "schärfste
  Polemik" question. Their full-archive `classify_letters` runs are cached
  locally under `data/classify/` (see Agent).
- The chatbot was presented at the 2026-10-01 conference with the recording in
  `Demo/`.
- The chat UI sends every question to the agent and streams the run: one input
  box, research steps as they happen, the answer token by token, a Stop
  button, conversations kept in the browser, cited letters as cards (see Chat
  UI and streaming). It runs under a sub-path such as `/chat/`.
- Next step: deployment as a real service. Not designed yet; nothing in this
  repo is deployment-ready (see Known limitations).

## What it does

- Searches 36,721 letters using hybrid retrieval (subject tags + deterministic
  filters + stemmed regest index + embedding neighbours + transcription passages)
- Answers in German, English, or French — matches the query language. The
  keyword paths and the evaluation set are German-only.
- Resolves follow-up questions: the last three question/answer pairs go with
  each question, so "und was schrieb er 1563?" works (the agent reads them as
  conversation; the one-shot `/api/chat` rewrites the question into a
  self-contained query before retrieval)
- Cites every claim with a Brief ID; refuses to answer when evidence is insufficient
- Serves only `offen` records — never `intern`, asserted by the eval harness on every run

## Stack

| Component | Tool |
|---|---|
| Embeddings | Ollama / `bge-m3` (local) builds the index; query embeddings come from Ollama (default) or Netways `BAAI/bge-m3` (`EMBED_PROVIDER=netways`; cosine 0.9999 against the stored vectors, so no rebuild) |
| Generation | DeepSeek V4.1 Flash `deepseek-flash` (default; thinking off), Zhipu `glm-5.3-flash`, or Netways Managed AI (`netways`: `Qwen/Qwen3.8-27B`; `netways-gptoss`: `openai/gpt-oss-20b`) — `server/llm.js`, `LLM_PROVIDER` / `LLM_BATCH_PROVIDER` |
| Batch jobs | every provider with a key joins the pool (`netways-gptoss` excluded, it shares the Netways limit); `LLM_BATCH_PROVIDER` pins one |
| Search index | Flat binary (`embeddings.bin`), brute-force cosine |
| Rerank | `BAAI/bge-reranker-v2-m3` cross-encoder sidecar (optional) |
| Server | Express.js, port 5055 |
| Data source | MongoDB (`letters` database, read-only) |

## Data reality check (verified against the local MongoDB 2026-11-13)

- 36,721 letters (`briefs`), 24,219 people, 5,247 places, 20,752 subjects.
- **19,608 letters (53%)** have a `regest` (scholarly abstract); the rest get a
  synthesised one-line metadata abstract (flagged `regestSynthetic`).
  18,092 of them are `offen`; that is the scope `classify_letters` reads.
- **Primary-source text exists and is used**: 2,215 letters carry a verbatim
  `transkription.volltext`, 31k an `incipit`, 3.3k an editorial `erlaeuterung`.
  They are carried on each corpus record and shown to the model as evidence for
  top hits, but deliberately NOT mixed into the embedded text — early-modern
  German/Latin would dilute the modern-German regest signal.
- Every letter has a stable citation URL (`https://thbw.hadw-bw.de/brief/{id}`)
  and a CMIF/TEI XML snippet with sourced person/place/date references, used here
  as the traceability mechanism.
- Both `offen` (22,812) and `intern` (13,909) records are in the corpus file;
  retrieval only ever serves `offen`.

## Setup

Prerequisites: MongoDB with the restored `letters` database (only for
`build:corpus` and `build:gold`), Ollama with `bge-m3` (for index builds, and for
query embeddings unless `EMBED_PROVIDER=netways`), Node >= 20.12 (the repo pins
24 via `.node-version`), and `uv` for the optional rerank sidecar.

```bash
npm install
ollama pull bge-m3
cp .env.example .env
```

Fill in the key of the provider you use; `.env.example` lists every variable. The default
provider is DeepSeek V4.1 Flash (`DEEPSEEK_API_KEY`). `LLM_PROVIDER=zhipu`
switches to Zhipu glm-5.3-flash (`ZHIPU_API_KEY`; that account serialises
requests, ~0.8 req/s, so pin batch jobs elsewhere, e.g.
`LLM_BATCH_PROVIDER=deepseek`). `LLM_PROVIDER=netways` uses
Netways Managed AI (`NETWAYS_API_KEY`), the academy's hosted OpenAI-compatible
service; `EMBED_PROVIDER=netways` also moves query embeddings there.

Build the corpus and index:

```bash
npm run build:corpus
npm run build:index
npm start
```

Then open http://localhost:5055 (the same page is served at
http://localhost:5055/chat/, see Chat UI and streaming).

`build:corpus` writes `data/corpus.jsonl` + `data/fulltext.jsonl` (read-only against
MongoDB). `build:index` embeds the corpus into `data/embeddings.bin` and is resumable
— it appends and derives progress from file size. Budget ~30 min at ~20 letters/s on
an M1 Pro, ~2.5 h at 4.6/s on an 8 GB M-series Air. It is only needed when the corpus
`text` field changes; metadata-only rebuilds keep existing embeddings valid.

## Optional layers: passage index and rerank

```bash
npm run build:chunks
uv run --project rerank python rerank/server.py
```

`build:chunks` produces ~16.8k chunks of 800 chars / 150 overlap over transcriptions
and commentary (public letters only, ~15 min via Ollama, resumable, needs
`build:corpus` first). The rerank sidecar runs on :5056; the first start downloads
the model (~2 GB in the Hugging Face cache; `uv sync` once).

Both are optional — the server logs what it found at startup and works without either.
With the chunk index, top matching transcription passages join the retrieval candidates
and the *matching passage* is shown to the model instead of the first 1,500 chars. With
the sidecar, embedding-only extras are re-scored and those below `RERANK_MIN` (0.3,
calibrated with `node test/calibrateRerank.js`) are dropped; keyword-backed hits are
never touched.

## Retrieval paths (what answers a question)

1. **Subject tags** — the editors' `Schlagworte`, plus synonym rings and
   comma-qualified variants; inflection-tolerant via crude German stemming, so
   "Kometen" reaches the tag "Komet". Generic tags carried by >150 letters are dropped.
2. **Correspondents / year / letter id** — deterministic filters. When one of these
   answers the question ("X an Y", "aus dem Jahr 1563", "Brief 18494"), the fuzzy
   paths below are switched off.
3. **Regest text** — stemmed inverted index over regests and editorial commentary;
   several terms must form a phrase. This is what finds letters whose regest mentions
   something the editors did not tag: on the content questions in the eval it took
   recall on untagged letters from 1% to ~68%.
4. **Embedding neighbours** and **transcription passages** — capped, floored,
   reranked; supplements only.

## Agent (`POST /api/agent`)

The one-shot path above cannot answer archive-level questions — "which event
is discussed most often", "letters written by women", "which Bible passage is
cited most with the Eucharist" — because no top-K sample stands in for the
whole archive. The agent (`server/agent.js`) answers every question from the
UI (`POST /api/agent/stream`, below) and `POST /api/agent` (same body as
`/api/chat`, one JSON response; used by the eval). The model drives
deterministic tools over the same public indexes and decides the next step
itself:

| Tool | What it does |
|---|---|
| `search_letters` | the hybrid retrieval above, as a tool |
| `filter_letters` | metadata filter over the whole public archive (sender, recipient, years, places, subject, subject category, female sender, regest contains …) |
| `count_by` | group-by count over the archive or a filtered subset (e.g. subjects of category *Ereignis*) |
| `list_values` | exact spellings of subjects / names / places with letter counts |
| `classify_letters` | reads every regest in scope with a criterion and labels the agent defines at question time, quote required, aggregated per author; cached; large scopes run as a background job (`server/classify.js`) |
| `regest_issues` | findings of the offline regest quality check (see below) |
| `read_letter` | one letter in full: metadata, regest, tags with category, commentary, transcription |

Guard rails are the same as `/api/chat`: tools only ever see `offen` letters,
and an answer may cite only ids that some tool result contained (one
corrective retry). The response carries the tool trace (`agent.trace`, each
step with a German label, result summary and duration), shown in the UI as
"Rechercheschritte"; every run is appended to `data/agent-log.jsonl`.
`AGENT_MAX_STEPS` (8) caps the loop; at the limit the model is told to answer
from what it has (DeepSeek otherwise wrote its raw tool-call markup as the
answer). A question answered from a cached `classify_letters` run takes one
step (the Polemik question: 1 step, 8 s on 2026-11-13).

`classify_letters` is what answers questions about stance, tone or tendency
("which authors lean towards reconciliation rather than demarcation"): no
tag and no search sample can answer those — a letter tagged *Versöhnung* may
mock reconciliation, and a 30-letter sample of untagged regests still showed
a stance in 4 of them. So the agent defines a criterion and 2–5 labels, every
regest in scope is read once (one model call, label + mandatory quote), and
the result is aggregated per author with shares and examples. Up to ~300
letters run inside the call (`CLASSIFY_SYNC_MAX`); the whole archive (18,092
regests) runs as a background job and the answer states the interim coverage.
How long that takes depends on the provider's rate limit: about 50 min on
DeepSeek (~6 letters/s, measured 2026-09-11), about 4.5 h on the Netways
account at its rate limit of 2026-09-28 (~1.1 letters/s). The Netways limit is
configurable (Netways portal, Global Rate Limits); Netways batch requests run
at most `NETWAYS_CONCURRENCY` (8) at once and wait out 429s. Only one
archive-wide job runs at a time. The finished result is cached under
`data/classify/` (gitignored, so a fresh clone starts without caches); a later
question whose criterion shares most words with a cached one and whose labels
match by description reuses that cache instead of starting over. Progress:
`GET /api/agent/jobs`, also shown above the chat input.

The system prompt fixes the exact criterion and labels for three archive-wide
questions, so their cached runs are reused reliably:

- **Foreign news** (Daniel's question 1): all regests are read with
  `classify_letters`, and the editors' subject tags for foreign countries,
  rulers and events are interpreted separately; the answer reports both
  counts and how many letters only the regest reading finds. The Swiss
  Confederation does not count as abroad, Geneva and Savoy do. The place
  classification (`mentions_foreign`, `land_mentioned`) is not used for this
  question: a foreign place name in a letter is not news from abroad.
- **Emotions** (question 7): feeling tags chosen by the model vs. the
  clearest feeling per regest, in five fixed families.
- **Sharpest polemic**: `scharf` / `gemaessigt`, ranked by share.

Two offline batch jobs feed the agent with what the archive itself does not
record (both resumable, both use the batch provider from `server/llm.js`, both
write to `data/`):

```bash
npm run classify:places   # data/places.json — every place name → land / im_reich
                          # (3,663 names); gives filter_letters/count_by the
                          # land_sent / land_mentioned / mentions_foreign fields
npm run check:regests     # data/regest-check.jsonl — every editorial regest checked for
                          # broken sentences, word errors, typos (18k regests;
                          # CONCURRENCY, default 20); read by the regest_issues tool, partial
                          # results are served with the checked/total count
```

The agent path has its own evaluation, `npm run eval:agent` (`test/agentEval.js`,
16 questions: Daniel's research questions, two foreign-news variants and six
handwritten questions from the retrieval set):
per question it checks what can be checked deterministically — tools used,
step count, strings and ids the answer must (not) contain, citation
precision against the gold fixtures — and writes `test/agent-review-latest.md`
with every trace and answer for human grading. Hard failures (an `intern`
letter, an id no tool returned) exit 1.

`npm run test:stream` (`test/agentStream.js`, offline, about 5 s) drives the
agent loop with a scripted model client and checks the streaming events the
UI relies on: held-back tool-round notes, dropped tool-call markup, the step
limit, the citation-guard reset, Stop during a model call and during a tool,
and the wait after a 429.

Corpus fields added for this (rebuild with `npm run build:corpus`; the
embedded `text` is unchanged, so `build:index` is not needed): `senderIds`,
`recipientIds`, `senderFemale`, `recipientFemale` (from `people.weiblich`),
`keywordSubjectGroups` (subject category, from `saches.typ` → `sachgruppes`).
`keywordPeople` is now populated — letters reference persons through the
`zitiernames` collection, which the corpus build previously did not resolve.

## Chat UI and streaming (`POST /api/agent/stream`)

`public/index.html` is a single static page (inline CSS and JS, no build
step). Every question goes to the agent; there is no mode switch. The
endpoint takes the `/api/agent` body and answers with server-sent events,
one `data: {json}` line per event:

| Event | When |
|---|---|
| `start` | run id |
| `model` | before every model call (the UI shows "Plane die Recherche …" / "Wertet die Ergebnisse aus …") |
| `step` `phase:"start"` | a tool starts: `tool`, `args`, German `label` ("Filtere Briefe: 1563") |
| `step` `phase:"end"` | the tool finished: `summary`, `ms`, `ids` of the public letters it returned |
| `delta` | answer text as it is generated |
| `reset` | replace the text shown so far (`reason:"citation"` when the citation guard rewrites the answer) |
| `wait` | a model call is retried after a pause (`reason:"rate_limit"` on a 429: waits of 3, 8 and 15 s) |
| `done` | the final answer, `sources` and the `agent` object of `/api/agent` (trace, citedIds, usage, jobs) |
| `error` | the run failed; message in German |

Every model call of the loop streams, because only its output shows whether it
is a tool round or the answer. Text the model writes next to a tool call
reaches the browser only from 200 characters on (the length from which it is
kept as a first section of the answer), so short "Ich prüfe …" notes never
flash up. The streamed text is provisional: when an answer cites an id no
tool returned, the guard's corrective retry is streamed after a `reset` and
the UI says that the answer was rewritten; the answer in `done` is the one
that counts. While streaming, "Brief 12345" becomes a link only once a tool
has returned that letter; in the final answer a number no tool returned is
marked as unverified.

Stop aborts the request. The server notices the closed connection, cancels
the running model call and starts no further one (the log line says "stopped
by the client … no further model calls"); a running tool is not awaited, so a
synchronous `classify_letters` batch finishes in the background and fills
its cache. A comment line every 15 s keeps proxies from closing a long step;
the response sets `X-Accel-Buffering: no` so nginx passes events through.

Conversations are stored only in the visitor's browser (`localStorage`, one
key per conversation; the page works without it). The sidebar lists them
newest first, with delete (button or right-click, with undo). Follow-ups send
the last three completed question/answer pairs, as before. Cited letters are
shown as cards linking to `https://thbw.hadw-bw.de/brief/{id}`.

**Sub-path.** The page uses relative URLs only. The server routes requests
under `BASE_PATH` (default `/chat`) as if they came to the root and
redirects `/chat` to `/chat/`, so nginx may forward the prefix or strip it:

```nginx
location /chat/ { proxy_pass http://127.0.0.1:5055; }    # prefix kept
location /chat/ { proxy_pass http://127.0.0.1:5055/; }   # prefix stripped
```

## Evaluation

`test/` contains the evaluation harness; questions and gold sets are in
`test/fixtures/`. Gold sets are derived from the editors' own tags:

```bash
npm run build:gold
npm run build:questions
npm run eval
npm run eval:full
```

Run `build:gold` and `build:questions` after every mongorestore. `eval` is
retrieval-only (seconds; no chat-model calls); `eval:full` is end-to-end including
the chat model and writes `test/review-latest.md` for human grading. `--repeat=3` reruns the handwritten
questions and reports whether every generation-side check was stable across runs.
Hard assertions: no `intern` letter in any result, no invented citations. Metrics are
compared against `test/baseline.json` on every run. The baseline was recorded with
the rerank sidecar running: with it, a run on 2026-11-13 matched the baseline except
one question (84.6% vs 88.0% precision); without it, about 40 questions report a
precision regression because embedding-only extras are no longer dropped.

## Project structure

```
scripts/
  buildCorpus.js       MongoDB → corpus.jsonl + fulltext.jsonl (synthesises regest for metadata-only letters)
  buildIndex.js        corpus.jsonl → embeddings.bin (batched, resumable)
  buildChunkIndex.js   transcriptions/commentary → chunks.jsonl + chunk_embeddings.bin
  classifyPlaces.js    place names → data/places.json
  checkRegests.js      regest quality check → data/regest-check.jsonl
server/
  server.js            Express API — hybrid retrieval, follow-up rewriting, generation
  agent.js             agent: tools, system prompt, streaming tool-use loop (/api/agent)
  agentStream.js       POST /api/agent/stream: the agent run as server-sent events
  classify.js          classify_letters: map-reduce over regests, cache, background job
  llm.js               chat and batch model providers
public/
  index.html           Chat UI (single static page; conversations in localStorage)
rerank/
  server.py            Cross-encoder rerank sidecar (uv project)
test/
  eval.js              Retrieval / end-to-end evaluation harness
  agentEval.js         Agent evaluation
  agentStream.js       Offline check of the agent loop's streaming events
  baseline.json        Committed metric baseline
  calibrateRerank.js   Calibrates RERANK_MIN
  fixtures/            Committed gold sets and generated questions
Demo/                  Demo recordings (2026-08-31; 2026-09-30 for the conference talk, via Git LFS)
data/                  Generated artefacts and caches, gitignored except places.json and the
                       index *.meta.json sidecars
```

## Known limitations

- Answers can only be as good as the `regest` summaries — for the ~47% of letters
  without one, the bot can state sender/recipient/date/place but not letter content,
  and is instructed to say so rather than invent it.
- Retrieval is brute-force cosine similarity in Node. Fine at 36k documents; well
  beyond this scale it would need a real vector index (sqlite-vec, FAISS).
- No auth or access control on the `intern`/`offen` distinction. This is a
  single-user local prototype, not a deployable multi-user service.
- Every question now takes the agent path: on ten simple questions (2026-11-13)
  it took 61 s in total against 36 s for `/api/chat` (two model calls instead
  of one), with the first research step on screen after about 1.5 s. On
  letter, correspondence and fact questions it matched or beat `/api/chat`;
  on "Welche Briefe erwähnen Gicht?" it widened the question to Podagra and
  left part of the list unnamed (precision 42% vs 77% against the regest
  gold).
- Conversations live only in the browser that asked them; there is no server
  copy and no sharing.
- Generation is a cloud call: the retrieved *public* letters and the question go to
  the configured provider (DeepSeek, Zhipu or Netways) on every question, and
  `classify_letters` sends public regests to the batch providers. `intern` records
  never reach retrieval, but they are present in cleartext in `data/corpus.jsonl`
  on disk.
