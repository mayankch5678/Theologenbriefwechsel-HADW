# ThBW RAG Chatbot

RAG chatbot over the Theologenbriefwechsel der Kurpfalz (1550–1620) letter archive
from the Heidelberger Akademie der Wissenschaften.

Standalone: it lives entirely outside the original `ThBw/` and `dataset/` code,
touches nothing in those directories, and only *reads* from the restored MongoDB
`letters` database. It is prepared to run as a public service at
https://thbw.hadw-bw.de/chat with public letters only and Netways Managed AI
(see Deployment and `Docs/DEPLOYMENT.md`).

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
- Deployment is prepared: a public-only data build (`PUBLIC_ONLY=1`) checked
  against MongoDB, Netways for generation, embeddings and rerank, abuse limits,
  a cap on new archive-wide classify runs, configurable logging, a Docker image,
  an nginx snippet for `/chat` and a data refresh script. Before going live:
  rotate the keys, and raise the Netways Qwen limit (about 33,000 tokens a
  minute, measured 2026-11-13; Deployment below).
- Decided with Daniel Degen (2026-11): editors logged in on the THBW website
  get an editor mode, the question limit counts per device instead of per IP
  address, and "Welche Briefe erwähnen X?" takes the term literally and shows
  the complete list (branch `admin-device-lists`, 2026-11-21).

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
| Generation | DeepSeek V4.1 Flash `deepseek-flash` (default; thinking off), Zhipu `glm-5.3-flash`, or Netways Managed AI (`netways`: `Qwen/Qwen3.8-27B`; `netways-gptoss`: `openai/gpt-oss-20b`) — `server/llm.js`, `LLM_PROVIDER` / `LLM_BATCH_PROVIDER` |
| Batch jobs | every provider with a key joins the pool (`netways-gptoss` excluded, it shares the Netways limit); `LLM_BATCH_PROVIDER` pins one |
| Search index | Flat binary (`embeddings.bin`), brute-force cosine |
| Rerank | `BAAI/bge-reranker-v2-m3` cross-encoder (optional): local sidecar (`RERANK_PROVIDER=sidecar`, default) or Netways (`RERANK_PROVIDER=netways`; scores within 0.001 of the sidecar) — `server/rerank.js` |
| Server | Express.js, port 5055; abuse limits in `server/abuse.js` |
| Deployment | Docker image (`Dockerfile`, `compose.yaml`), nginx `location /chat/` (`deploy/nginx-chat.conf`), `scripts/refresh-data.sh` |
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
- A development build has both `offen` (22,812) and `intern` (13,909) records in
  the corpus file; retrieval only ever serves `offen`. A public build
  (`PUBLIC_ONLY=1`) reads only the `offen` ones from MongoDB, and the 129
  references to non-public letters inside public regests and commentary (114
  letters, 2026-11-13) are masked as `Brief-ID nicht öffentlich`.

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
MongoDB). `build:index` embeds the corpus into `data/embeddings.bin` and records
`sha1(text)` per row in `embeddings.keys.json`: a rebuild keeps the vector of every
letter whose text it has seen before, in this data dir or in `EMBED_REUSE_FROM`
(comma-separated data dirs), and embeds only new or changed texts; an interrupted
run resumes. A full run takes ~30 min at ~20 letters/s via Ollama on an M1 Pro, and
about 6 h via Netways (`EMBED_PROVIDER=netways`, limited to ~10,000 tokens a minute).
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
deterministic tools over the same public indexes and decides the next step
itself:

| Tool | What it does |
|---|---|
| `search_letters` | the hybrid retrieval above, as a tool |
| `filter_letters` | metadata filter over the whole public archive (sender, recipient, years, places, subject, subject category, female sender, regest contains, `mentions` …); `full_list` hands the complete result to the page |
| `count_by` | group-by count over the archive or a filtered subset (e.g. subjects of category *Ereignis*) |
| `list_values` | exact spellings of subjects / names / places with letter counts |
| `classify_letters` | reads every regest in scope with a criterion and labels the agent defines at question time, quote required, aggregated per author; cached; large scopes run as a background job (`server/classify.js`) |
| `regest_issues` | findings of the offline regest quality check (see below) |
| `read_letter` | one letter in full: metadata, regest, tags with category, commentary, transcription |

Guard rails are the same as `/api/chat`: tools only ever see `offen` letters,
and an answer may cite only ids that some tool result contained (one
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
cap (development); a logged-in THBW editor has no cap (Editor mode, below);
`scripts/topUpClassify.js` fills the caches offline after a data refresh.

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
| `done` | the final answer, `sources`, `lists` (complete result sets, below) and the `agent` object of `/api/agent` (trace, citedIds, usage, jobs) |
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

**Editor mode on the page.** The page reads the THBW login token
(`localStorage.token`, same origin) and sends it as `x-access-token`;
`GET api/session` says whether it belongs to an editor. An editor sees a
"Redaktionsmodus" badge in the top bar and "Angemeldet als … ·
Redaktionsmodus" in the sidebar; a guest, where editor mode is configured, a
discreet "Für Redaktion: auf der THBW-Seite anmelden". Logout on the website
removes the token and ends the mode, in open tabs too (storage event). A
browser's first question is answered 403 `device_required` with the device
cookie; the page sends it again at once (`Docs/DEPLOYMENT.md`, Question limit
per device).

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

`npm test` runs the unit tests (`node --test`): limits per device, editor
mode against a fake THBW API, the classify cap for guests and editors, the
literal term search and complete lists, the log modes, the masking of
non-public references, the vector reuse and the 429 handling of the chat
client.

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

## Deployment (public service)

The public chatbot runs at https://thbw.hadw-bw.de/chat as one Docker container
behind the host's nginx; `Docs/DEPLOYMENT.md` is the operator guide (first
deployment, data refresh, monitoring, privacy, configuration table).

- **Data**: a public-only data dir, never `data/`. `scripts/refresh-data.sh`
  builds one from MongoDB after each mongorestore (offen letters only, references
  to non-public letters masked), reuses every unchanged vector and classify
  result, proves with `scripts/checkPublicData.js` that no id, record or reference
  of a non-public letter is in it, runs the retrieval eval on it, and switches the
  `current` symlink atomically. The server refuses a non-public data dir when
  `PUBLIC_ONLY=1`.
- **Models**: Netways only (`LLM_PROVIDER`, `LLM_BATCH_PROVIDER`, `EMBED_PROVIDER`,
  `RERANK_PROVIDER` = `netways`); no Ollama, no Python sidecar, no DeepSeek key.
- **Limits** (`server/abuse.js`, on with `NODE_ENV=production`): 20 questions per
  device (session cookie `thbw_device`, set on a browser's first question, not
  per IP address) per 10 minutes, 4 agent runs at once, questions up to 2,000
  characters, history trimmed, German JSON errors (`429 rate_limited` / `busy`,
  `403 device_required`). New archive-wide `classify_letters` runs are refused
  for guests (`CLASSIFY_PUBLIC_MAX`, 300).
- **Editor mode** (`server/editor.js`): a visitor logged in on the THBW website
  as Admin, Mitarbeiter or Hiwi starts archive-wide runs and has no question
  limit; the token is checked against the THBW API (`THBW_API_URL`), no
  shared secret.
- **Logging**: `AGENT_LOG=questions` writes question, time, steps and tools to
  `LOG_DIR/agent-log.jsonl`, no answer and no IP.
- **Files**: `Dockerfile` (Node 24 slim, non-root, `npm ci --omit=dev`, data
  mounted, not baked in), `compose.yaml` (`app`, and `refresh` for data
  refreshes), `deploy/nginx-chat.conf` (`location /chat/`, prefix stripped,
  `proxy_buffering off`, 600 s read timeout), `.env.production.example`.

```bash
cp .env.production.example .env.production        # add NETWAYS_API_KEY
docker compose up -d --build                       # app on 127.0.0.1:5055
docker compose run --rm refresh                    # after a mongorestore, then:
docker compose restart app
```

## Project structure

```
scripts/
  buildCorpus.js       MongoDB → corpus.jsonl + fulltext.jsonl (synthesises regest for metadata-only letters; PUBLIC_ONLY=1: offen only)
  buildIndex.js        corpus.jsonl → embeddings.bin (incremental, resumable)
  buildChunkIndex.js   transcriptions/commentary → chunks.jsonl + chunk_embeddings.bin
  vectorStore.js       vector reuse by text hash, shared by the two index builds
  classifyPlaces.js    place names → places.json
  checkRegests.js      regest quality check → regest-check.jsonl
  publicData.js        masking of references to non-public letters
  carryOver.js         classify caches, regest findings, places → a new data dir
  topUpClassify.js     fills cached classify runs for new letters
  checkPublicData.js   proves a data dir holds nothing of a non-public letter (needs MongoDB)
  refresh-data.sh      the whole refresh: build, check, test, switch, restart
server/
  server.js            Express API — hybrid retrieval, follow-up rewriting, generation
  agent.js             agent: tools, system prompt, streaming tool-use loop (/api/agent)
  agentStream.js       POST /api/agent/stream: the agent run as server-sent events
  classify.js          classify_letters: map-reduce over regests, cache, background job, public cap
  llm.js               chat and batch model providers
  config.js            DATA_DIR, LOG_DIR, PUBLIC_ONLY, .env loading
  embed.js             query and index embeddings (Ollama or Netways)
  rerank.js            rerank providers (sidecar or Netways)
  abuse.js             question limits per device (cookie), concurrency cap, size limits
  editor.js            editor mode: THBW login tokens checked against the THBW API
  agentLog.js          agent log modes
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
  nginx-chat.conf      nginx location for /chat/
Dockerfile, compose.yaml, .env.production.example   the production container and its configuration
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
- No login of its own. Editors logged in on the THBW website get editor mode
  (archive-wide classify runs, no question limit); the data is public-only for
  everyone, so editors who want intern letters use a development setup.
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
- Generation is a cloud call: the retrieved *public* letters and the question go to
  the configured provider on every question (Netways in production; DeepSeek or
  Zhipu only in development), and `classify_letters` sends public regests to the
  batch provider. In a development data dir `intern` records never reach
  retrieval, but they are present in cleartext in `data/corpus.jsonl`; a public
  build (`PUBLIC_ONLY=1`) does not contain them.
- The Netways account limits Qwen to about 33,000 prompt tokens a minute
  (measured 2026-11-13): agent runs of three or more steps wait for the next
  minute, and concurrent visitors slow each other down.
