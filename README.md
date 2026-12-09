# ThBW RAG Chatbot

RAG chatbot over the Theologenbriefwechsel der Kurpfalz (1550–1620) letter archive
from the Heidelberger Akademie der Wissenschaften.

Standalone: it lives entirely outside the original `ThBw/` and `dataset/` code,
touches nothing in those directories, and only *reads* from the restored MongoDB
`letters` database. It is prepared to run at
https://thbw.hadw-bw.de/api/v1/chat/ next to the THBW backend: visitors logged
in on the website search all letters, guests the public ones, and every model
call goes to Netways Managed AI (see Deployment and `Docs/DEPLOYMENT.md`).

## Status (2026-12-09)

- All of Daniel Degen's test questions are answered by the agent: the six of
  2026-09-04, question 7 (emotions: Schlagworte vs. Regest) and the "schärfste
  Polemik" question. Their full-archive `classify_letters` runs are cached
  per scope under `classify/public/` and `classify/all/` (see Agent).
- The chatbot was presented at the 2026-10-01 conference with the recording in
  `Demo/`.
- The chat UI sends every question to the agent and streams the run: one input
  box, research steps as they happen, the answer token by token, a Stop
  button, conversations kept in the browser, cited letters as cards (see Chat
  UI and streaming).
- Go-live decisions of 2026-11-27 and 2026-12-09 (branch `launch`): every THBW
  account that can log in (Admin, Mitarbeiter, Hiwi, Gast) searches all letters,
  offen and intern, as on the website; guests the `offen` ones; both over one
  full data set. Archive-wide `classify_letters` runs start only after the
  visitor confirms them (letters and estimated time shown first). No cookie, no
  question limit; an anonymous usage log with `npm run stats`. Runs on Node
  18.20 (the THBW server) and 24. Production model Netways
  `Qwen/Qwen4-35B-A3B`. Served under `/api/v1/chat/` through the THBW backend's
  proxy; PM2 instead of Docker. Before going live: rotate the keys, deploy the
  THBW proxy (`Docs/DEPLOYMENT.md`).

## What it does

- Searches the 22,812 public letters of the archive's 36,721 using hybrid
  retrieval (subject tags + deterministic filters + stemmed regest index +
  embedding neighbours + transcription passages)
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
| Embeddings | `bge-m3` from local Ollama (default) or Netways `BAAI/bge-m3` (`EMBED_PROVIDER=netways`), for query vectors and index builds alike; the two give the same vectors (cosine >= 0.9998 on stored letters), so either can reuse the other's index (`server/embed.js`) |
| Generation | DeepSeek V4.1 Flash `deepseek-flash` (default in development; thinking off), Zhipu `glm-5.3-flash`, or Netways Managed AI (`netways-qwen4`: `Qwen/Qwen4-35B-A3B`, production; `netways`: `Qwen/Qwen3.8-27B`; `netways-gptoss`: `openai/gpt-oss-20b`) — `server/llm.js`, `LLM_PROVIDER` / `LLM_BATCH_PROVIDER` |
| Batch jobs | every provider with a key joins the pool (one Netways model: `netways`; the others share the account); `LLM_BATCH_PROVIDER` pins one |
| Search index | Flat binary (`embeddings.bin`), brute-force cosine |
| Rerank | `BAAI/bge-reranker-v2-m3` cross-encoder (optional): local sidecar (`RERANK_PROVIDER=sidecar`, default) or Netways (`RERANK_PROVIDER=netways`; scores within 0.001 of the sidecar) — `server/rerank.js` |
| Server | Express.js, `127.0.0.1:5055`, Node >= 18.20; login check `server/login.js`, scopes `server/scope.js`, concurrency cap `server/abuse.js` |
| Deployment | PM2 (`deploy/ecosystem.config.cjs`) behind the THBW backend's `/api/v1/chat/` proxy, `scripts/refresh-data.sh`; Docker files kept as an option |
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
- The data set holds both `offen` (22,812) and `intern` (13,909) letters.
  Logged-in visitors search all of them; guests only the `offen` ones, with
  references to non-public letters inside public regests and commentary (129 in
  114 letters, 2026-11-13) masked as `Brief-ID nicht öffentlich` at load time
  (`server/scope.js`).

## Setup

Prerequisites: MongoDB with the restored `letters` database (only for
`build:corpus` and `build:gold`), Ollama with `bge-m3` (for index builds, and for
query embeddings unless `EMBED_PROVIDER=netways`), Node >= 18.20 (the repo pins
24 via `.node-version`; production runs on the THBW server's Node 18), and `uv`
for the optional rerank sidecar.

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

Then open http://127.0.0.1:5055 (the same page is served at
http://127.0.0.1:5055/api/v1/chat/, see Chat UI and streaming).

`build:corpus` writes `data/corpus.jsonl` + `data/fulltext.jsonl` (read-only against
MongoDB). `build:index` embeds the corpus into `data/embeddings.bin` and records
`sha1(text)` per row in `embeddings.keys.json`: a rebuild keeps the vector of every
letter whose text it has seen before, in this data dir or in `EMBED_REUSE_FROM`
(comma-separated data dirs), and embeds only new or changed texts; an interrupted
run resumes. A full run takes ~30 min at ~20 letters/s via Ollama on an M1 Pro; via
Netways (`EMBED_PROVIDER=netways`) the limit was about 10,000 tokens a minute on
2026-11-13 and about 120,000 on 2026-12-09.
`DATA_DIR` (absolute, or relative to the repo root) moves everything the scripts and
the server read and write to another directory.

## Optional layers: passage index and rerank

```bash
npm run build:chunks
uv run --project rerank python rerank/server.py
```

`build:chunks` produces ~16.8k chunks of 800 chars / 150 overlap over transcriptions
and commentary (public letters only, ~15 min via Ollama, incremental and resumable
like `build:index`, needs `build:corpus` first). The rerank sidecar runs on :5056; the
first start downloads the model (~2 GB in the Hugging Face cache; `uv sync` once).
`RERANK_PROVIDER=netways` uses the same model hosted by Netways instead, without the
sidecar: on the 262 scored extras of the calibration set its scores differ from the
sidecar's by at most 0.001, no keep/drop decision at 0.3 changes, and `npm run eval`
gives identical results with either (2026-11-13).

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
deterministic tools over the indexes of the visitor's scope (all letters
when logged in, `offen` for guests; one agent per scope) and decides the next
step itself:

| Tool | What it does |
|---|---|
| `search_letters` | the hybrid retrieval above, as a tool |
| `filter_letters` | metadata filter over the whole archive of the scope (sender, recipient, years, places, subject, subject category, female sender, regest contains, `mentions` …); `full_list` hands the complete result to the page |
| `count_by` | group-by count over the archive or a filtered subset (e.g. subjects of category *Ereignis*) |
| `list_values` | exact spellings of subjects / names / places with letter counts |
| `classify_letters` | reads every regest in scope with a criterion and labels the agent defines at question time, quote required, aggregated per author; cached per scope; a set larger than 300 regests runs as a background job, and for a logged-in visitor only after the confirm button (`server/classify.js`) |
| `regest_issues` | findings of the offline regest quality check (see below) |
| `read_letter` | one letter in full: metadata, regest, tags with category, commentary, transcription |

Guard rails are the same as `/api/chat`: a guest's tools only ever see `offen`
letters, and an answer may cite only ids that some tool result contained (one
corrective retry). The response carries the tool trace (`agent.trace`, each
step with a German label, result summary and duration), shown in the UI as
"Rechercheschritte"; every run is logged to `agent-log.jsonl` in `LOG_DIR`
(default `DATA_DIR`): `AGENT_LOG=full` (development default) keeps question,
trace and answer, `questions` (production default) only the question, time, run
id, steps, tools, number of cited letters and whether the run was stopped,
`off` nothing; no mode stores a client address. `AGENT_MAX_STEPS` (8) caps the
loop; at the limit the model is told to answer from what it has (DeepSeek
otherwise wrote its raw tool-call markup as the answer). A question answered
from a cached `classify_letters` run takes one step (the Polemik question:
1 step, 8 s on 2026-11-13).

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

In the public service a visitor cannot start such a job: with
`CLASSIFY_PUBLIC_MAX` (300 under `NODE_ENV=production`, otherwise off) a call
that would have to read more uncached regests than that is refused, and the tool
result tells the model to narrow the scope with a filter or to say that this
archive-wide analysis is not available publicly. Cached criteria answer as
before, also when reworded; a cache that covers at least 90% of the scope
answers with the missing letters stated. `CLASSIFY_PUBLIC_MAX=off` lifts the
cap (development). A logged-in visitor has no cap but a confirmation: a call
that would start a background job returns `bestaetigung_noetig` with the number
of regests and an estimate from the measured throughput (or, when the cache
already covers 90%, answers from it and offers the rest); the answer carries
`confirm: [{id, letters, minutes, criterion}]`, the page shows "Auswertung
starten", and `POST api/classify/start {id}` (logged in only) starts it. The
model never starts one. `scripts/topUpClassify.js` fills the caches of both
scopes offline after a data refresh.

The system prompt fixes the exact criterion and labels for four archive-wide
questions, so their cached runs are reused reliably (in the public service the
only way such a question is answered at all):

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
- **Reconciliation vs. demarcation** (Daniel's question 6): `versoehnlich` /
  `abgrenzend`, ranked by the share of `versoehnlich`; the wording of the cached
  run, so a reworded criterion no longer misses the cache.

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
18 questions: Daniel's research questions, two foreign-news variants, six
handwritten questions from the retrieval set and two "Welche Briefe erwähnen
X?" questions):
per question it checks what can be checked deterministically — tools used,
step count, strings and ids the answer must (not) contain, citation
precision against the gold fixtures, for the two list questions that the
complete list holds every letter of the regest gold and that no synonym was
searched — and writes `test/agent-review-latest.md`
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
| `done` | the final answer, `sources`, `lists` (complete result sets, below), `confirm` (archive-wide runs offered to a logged-in visitor) and the `agent` object of `/api/agent` (trace, citedIds, usage, jobs) |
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

**Complete lists.** For "Welche Briefe …" questions the agent calls
`filter_letters` (or `search_letters`) with `full_list: true`. The tool's
complete result set goes to the page in `done.lists`; the model sees one page
of it, spread over the period, and an overview of the whole set (period, most
frequent senders and recipients) for its summary, so it does not type out
hundreds of lines. Under the answer each list is collapsed: its title ("Alle 48
Briefe, die „Gicht“ nennen"), what was searched, and the subjects that match
only through the editors' synonym ring ("Verwandt, nicht in der Liste:
Schlagwort „Podagra“ (Variante „Fußgicht“): 40 Briefe"); opened, every letter
with link, date and sender → recipient, rows found only in a keyword marked
("nur Schlagwort „Gicht“"), and "Liste kopieren" (tab-separated, with the
Fundstelle of every row). Search hits are labelled as ranked hits, not as a
complete list. A list holds exactly the letters the tool found (public only),
at most 2,000 (stated when cut); the citation guard still applies to the
answer text.

"Welche Briefe erwähnen X?" uses `mentions`: the term in the editorial regest
or in the name of a subject keyword, case and umlauts folded, a plural "-en"
dropped, never the synonym ring and never person or place keywords (they have
their own filters; the place "Pest" in Hungary would otherwise join the
plague). Measured on Netways against the regest gold (2026-11-20, two runs per
question, the old code first):

| Question | before: letters named, precision, recall | after: complete list, precision, recall |
|---|---|---|
| Gicht | 84 / 28 letters, 42% / 96%, 90% / 69%, Podagra mixed in | 48 letters (39 regest, 9 keyword only), 81%, 100% |
| den Kometen | 31, 77%, 80% | 37 (30 + 7), 81%, 100% |
| die Pest | 12 / 35, 67% / 43%, 2% / 3%, Seuche and Epidemie searched | 619 (478 + 141), 77%, 100% |

The letters outside the regest gold are those the editors tagged with the
term (Gicht, Handgicht, Komet von 1577 …) whose regest does not repeat it. One
tool step instead of two or three; 5 to 6 s on a fresh Netways minute, about
60 s when the previous question used it up (before: 64 to 83 s).

**Embedded in the THBW site.** The THBW site shows the chat at `/chat` inside
its own header and footer as a same-origin `<iframe src="/api/v1/chat/">`.
Inside an iframe (`window.self !== window.top`) the page switches to embedded
mode: always the light theme, no site title in the sidebar and no "Zum Archiv"
link; the login link opens in the whole window (`target="_top"`).

**Login on the page.** The page reads the THBW login token
(`localStorage.token`, same origin, also inside an iframe of the website),
drops it when it has expired, and sends it as `x-access-token`;
`GET api/session` answers `{login, user}`. A logged-in visitor sees an "Alle
Briefe" pill in the top bar (hidden at 860 px and below), "Angemeldet als … ·
gesamtes Archiv einschließlich nicht öffentlicher Briefe" in the sidebar, an
"intern" tag on cards and list rows of non-public letters, and welcome text and
footer naming the whole archive; a guest, where login is configured, a discreet link to the
THBW login. Logout on the website removes the token and ends the login, in open
tabs too (storage event). No cookie is set.

**Sub-path.** The page uses relative URLs only and moves itself to the URL with
a trailing slash. On the live site the THBW backend proxies
`/api/v1/chat/<rest>` to `http://127.0.0.1:5055/<rest>` (prefix stripped); the
server also routes requests that still carry `BASE_PATH` (default
`/api/v1/chat`) as if they came to the root. The stream sends
`X-Accel-Buffering: no` and `Cache-Control: no-cache` and a comment line every
15 s, so it passes nginx's default proxy buffering and 60 s read timeout
(measured through nginx with default settings: 275 answer pieces arrived in 264
separate network chunks over 2.8 s).

## Evaluation

`test/` contains the evaluation harness; questions and gold sets are in
`test/fixtures/`. Gold sets are derived from the editors' own tags:

```bash
npm run build:gold
npm run build:questions
npm run eval
npm run eval:full
```

Run `build:gold` and `build:questions` after every mongorestore (`FIXTURES_DIR`
writes them elsewhere; `EVAL_OUT_DIR` moves the result files of both evals). `eval` is
retrieval-only (seconds; no chat-model calls); `eval:full` is end-to-end including
the chat model and writes `test/review-latest.md` for human grading. `--repeat=3` reruns the handwritten
questions and reports whether every generation-side check was stable across runs.
Hard assertions: no `intern` letter in any result, no invented citations. Metrics are
compared against `test/baseline.json` on every run. The baseline was recorded with
the rerank sidecar running: with it, a run on 2026-11-13 matched the baseline except
one question (84.6% vs 88.0% precision); without it, about 40 questions report a
precision regression because embedding-only extras are no longer dropped. On the
public-only data dir with Netways query vectors and Netways rerank (2026-11-13) all
hard assertions pass and 7 of 66 questions differ from the baseline, 6 of them
with fewer sources or higher precision; the same 6 differ on the development data,
so they come from the Netways query vectors, not from the public build.

`npm test` runs the unit tests (`node --test`): the guest scope and its
masking, login against a fake THBW API (every role that can log in), the load
guard without cookies, the classify cap for guests and the confirmation for
logged-in visitors, the literal term search and complete lists, the log modes,
the vector reuse, the `.env` parser and the 429 handling of the chat client;
on Node 18.20 and 24. The agent eval asks as a logged-in visitor with
`EVAL_TOKEN=<THBW login token>` (gold sets then include their intern letters).

Agent eval of 2026-12-09 on the full data release, production settings
(Netways for chat, batch, query vectors and rerank; 18 questions; as a guest
unless marked; Node 18; `EVAL_OUT_DIR` in a scratch folder):

| | Qwen4-35B-A3B, thinking off (production) | Qwen3.8-27B, thinking off | Qwen4, thinking on |
|---|---|---|---|
| checks passed | final code: 17/18 as guest, 17/18 logged in; earlier code: 16, 14 and 18 of 18 as guest, 16 and 16 logged in | 18/18 (one run) | 15/18 |
| failures | soft checks only: q1 cites 5 examples instead of 6; a_heidelberg logged in 83% citation precision (1 of 6 outside the gold set); earlier runs: archive questions that ran out of steps on `list_values`, a complete list missing | none | 2 empty answers (q7, q9), one off-topic answer citing letters |
| hard failures (intern letter for a guest, invented citation) | none in any run | none | none |
| tool steps (18 questions) | 40 | 32 | 33 |
| time per question | median 3 s, mean 16 s, longest 101 s | median 20 s, mean 69 s, longest 364 s (Netways rate limit; another process used the same account at the time) | median 7 s, mean 14 s |
| citation precision Heidelberg / Olevian | 100% / 100% (guest) | 100% / 100% | 90% / 100% |

Qwen4 answers about five times faster and has no rate limit in reach (no 429
at 2.77 million prompt tokens in 80 s), but chooses its tools less
consistently than Qwen3.8: across seven runs it missed between 0 and 4 of the
soft checks, mostly on the archive-wide questions. Three guards came out of
these runs (`server/agent.js`): at most 8 tool calls per model message, the
archive-wide criteria first in the prompt, and an answer that names letters or
letter counts without any tool call is sent back to the tools once. Switching
back is one line: `LLM_PROVIDER=netways` and `LLM_BATCH_PROVIDER=netways`.

Earlier agent eval (2026-11-13, public-only data):

Agent eval on the public-only data dir with Netways query vectors and rerank
(2026-11-13, `CLASSIFY_PUBLIC_MAX=300`, same code for both models):

| | DeepSeek V4.1 Flash | Qwen3.8-27B (Netways), thinking off | Qwen3.8-27B, thinking on |
|---|---|---|---|
| checks passed | 13/16 | 16/16 (q1 in a separate run) | 5/9, then stopped |
| failures | q1, q7: loop ends at 8 steps on tool-call text; q4: 11 of 136 letters listed | none | q1, q7, q8, q9: empty answer (reasoning used the 4,096-token budget) |
| tool steps (15 questions without q1) | 28 | 24 | |
| mean time per question | 12 s | 85 s (q1_ausland alone: 8 steps, 557 s) | |
| citation precision (Heidelberg / Olevian) | 96% / 100% | 96% / 100% | |

Qwen answers as well as DeepSeek on these checks but waits for the Netways rate
window: a one-step question takes 5 s on a fresh minute and 40 to 70 s after a
previous question. Thinking on is worse for the tool loop, so production runs
with `LLM_THINKING=disabled`. The step-limit failure of DeepSeek is fixed on the
`chat-ux` branch (the loop ends with an answer, never with tool-call text).

## Deployment

The chatbot runs as its own PM2 process on the THBW host (`127.0.0.1:5055`);
the THBW backend proxies `/api/v1/chat/` to it, so nginx needs no change.
`Docs/DEPLOYMENT.md` is the step-by-step guide (install, data, `.env`, PM2,
checks through the site, data refresh with a read-only MongoDB user,
monitoring, privacy, configuration table).

- **Data**: a full build (all letters). `scripts/refresh-data.sh` builds one
  from MongoDB after each database update, reuses every unchanged vector and
  classify result per scope, proves with `scripts/checkData.js` that every
  letter's visibility matches MongoDB and that the guest scope holds nothing
  intern, runs the retrieval eval on it, and switches the `current` symlink
  atomically. The server refuses a public-only data dir and checks the guest
  scope again at every start.
- **Models**: Netways only (`LLM_PROVIDER` / `LLM_BATCH_PROVIDER`
  `netways-qwen4`, `EMBED_PROVIDER` / `RERANK_PROVIDER` `netways`).
- **Limits** (`server/abuse.js`): 4 questions answered at once for all visitors
  together, questions up to 2,000 characters, history trimmed; no limit per
  visitor, no cookie. Guests cannot start archive-wide classify runs
  (`CLASSIFY_PUBLIC_MAX`, 300); logged-in visitors confirm them.
- **Login** (`server/login.js`): THBW tokens checked against the THBW backend on
  the same host (`THBW_API_URL`), no shared secret.
- **Usage statistics**: `AGENT_LOG=questions` writes question, time, logged in
  or not, tools and cited letter numbers to `LOG_DIR/agent-log.jsonl`, no answer,
  no account, no IP; `npm run stats` summarises it.
- **Files**: `deploy/ecosystem.config.cjs` (PM2), `.env.production.example`;
  optional Docker: `Dockerfile`, `compose.yaml`, `deploy/nginx-chat.conf`.

```bash
npm ci --omit=dev && cp .env.production.example .env   # add NETWAYS_API_KEY
pm2 start deploy/ecosystem.config.cjs                   # 127.0.0.1:5055
DATA_ROOT=~/thbw-chat/data RESTART_CMD="pm2 restart thbw-chat" bash scripts/refresh-data.sh   # after a database update
npm run stats                                           # usage statistics
```

## Project structure

```
scripts/
  buildCorpus.js       MongoDB → corpus.jsonl + fulltext.jsonl, all letters (synthesises regest for metadata-only letters)
  buildIndex.js        corpus.jsonl → embeddings.bin (incremental, resumable)
  buildChunkIndex.js   transcriptions/commentary → chunks.jsonl + chunk_embeddings.bin
  vectorStore.js       vector reuse by text hash, shared by the two index builds
  classifyPlaces.js    place names → places.json
  checkRegests.js      regest quality check → regest-check.jsonl
  publicData.js        masking of references to non-public letters
  carryOver.js         classify caches (per scope), regest findings, places → a new data dir
  topUpClassify.js     fills cached classify runs of both scopes for new letters
  checkData.js         visibility as in MongoDB; the guest scope holds nothing intern (needs MongoDB)
  usageStats.js        npm run stats: questions per day/week, logged in vs guest, tools, cited letters
  refresh-data.sh      the whole refresh: build, check, test, switch, restart
server/
  server.js            Express API — hybrid retrieval, follow-up rewriting, generation
  agent.js             agent: tools, system prompt, streaming tool-use loop (/api/agent)
  agentStream.js       POST /api/agent/stream: the agent run as server-sent events
  classify.js          classify_letters: map-reduce over regests, per-scope cache, confirmation, background job, guest cap
  scope.js             guest scope: masked public records and its startup check
  llm.js               chat and batch model providers
  config.js            DATA_DIR, LOG_DIR, .env loading (own parser, Node 18)
  embed.js             query and index embeddings (Ollama or Netways)
  rerank.js            rerank providers (sidecar or Netways)
  abuse.js             concurrency cap, size limits
  login.js             login: THBW tokens checked against the THBW API
  agentLog.js          usage log modes
public/
  index.html           Chat UI (single static page; conversations in localStorage)
rerank/
  server.py            Cross-encoder rerank sidecar (uv project)
test/
  eval.js              Retrieval / end-to-end evaluation harness
  agentEval.js         Agent evaluation
  agentStream.js       Offline check of the agent loop's streaming events
  baseline.json        Committed metric baseline
  calibrateRerank.js   Calibrates RERANK_MIN (per rerank provider)
  *.test.js            Unit tests (npm test)
  fixtures/            Committed gold sets and generated questions
deploy/
  ecosystem.config.cjs PM2 app thbw-chat (production)
  nginx-chat.conf      optional: nginx location for a container under /chat/
.env.production.example   production configuration (copied to .env)
Dockerfile, compose.yaml  optional container setup
Demo/                  Demo recordings (2026-08-31; 2026-09-30 for the conference talk, via Git LFS)
data/                  Generated artefacts and caches (development data dir), gitignored except
                       places.json and the index *.meta.json sidecars
```

## Known limitations

- Answers can only be as good as the `regest` summaries — for the ~47% of letters
  without one, the bot can state sender/recipient/date/place but not letter content,
  and is instructed to say so rather than invent it.
- Retrieval is brute-force cosine similarity in Node. Fine at 36k documents; well
  beyond this scale it would need a real vector index (sqlite-vec, FAISS).
- No login of its own: the THBW website's login counts (any role that can log
  in). A conversation a logged-in visitor had stays in that browser's
  localStorage after logout, intern answers included.
- Every question now takes the agent path: on ten simple questions (2026-11-13)
  it took 61 s in total against 36 s for `/api/chat` (two model calls instead
  of one), with the first research step on screen after about 1.5 s. On
  letter, correspondence and fact questions it matched or beat `/api/chat`.
- "Welche Briefe erwähnen X?" finds the literal term in regests and subject
  keywords, not synonyms in the letter's own wording that neither carries
  (a Latin "podagra" in an untagged transcription is not found under Gicht).
  The editors' synonym ring is named next to the list, never counted.
- Conversations live only in the browser that asked them; there is no server
  copy and no sharing.
- Generation is a cloud call: the retrieved letters and the question go to the
  configured provider on every question (Netways in production; DeepSeek or
  Zhipu only in development), intern letters too for logged-in visitors, and
  `classify_letters` sends regests to the batch provider. The data dir holds
  intern letters in cleartext.
- The `openai` package (7.x) declares Node >= 22; on Node 18.20 its
  chat-completions path, streaming included, passed every test and eval
  (2026-12-09), but it is not a combination its authors support.
