# ThBw RAG Chatbot: notes for agents working in this repo

`README.md` describes what the chatbot does, its retrieval paths, the agent, the chat UI, setup and
evaluation. This file adds what an agent needs on top: how to run and check a change,
where to change what, the guard rails, and the open decisions. The two must agree; if
you find a contradiction, fix the wrong one rather than adding a note.

## Status (2026-11-13)

Working prototype on branch `agent-tools`; `main` stops at the eval-harness merge
(`978eb5b`) and is 24 commits behind. All of Daniel Degen's test questions are answered
by the agent, and the chatbot was presented at the 2026-10-01 conference with the
recording in `Demo/`. The chat UI streams agent runs under `/chat/`. Deployment as a
public service at https://thbw.hadw-bw.de/chat is prepared (public-only data build,
Netways for everything, abuse limits, Docker, nginx, refresh script;
`Docs/DEPLOYMENT.md`); see Open items for what is left. Branch `admin-device-lists`
(2026-11-21) adds what Daniel decided: editor mode for THBW logins, the question limit
per device instead of per IP address, and complete lists with the literal term for
"Welche Briefe erwähnen X?".

## Running and checking a change

```bash
npm start                         # http://localhost:5055; logs which optional layers it found
EMBED_PROVIDER=netways npm start  # query embeddings from Netways, no local Ollama needed
./start-demo.sh                   # Ollama check, rerank sidecar if uv is installed, server, browser
curl -s localhost:5055/api/health # letters, retrievable, chunks, rerank, chatModel, llmProvider, embedModel
```

Expected health on the current data: `letters` 36721, `retrievable` 22812, `chunks` 16843
(on a public-only build: `letters` 22812, `publicOnly` true, `data.publicCheck.ok` true).

```bash
npm test                          # unit tests: device limits, editor mode, classify cap, literal search and lists, log modes, masking, vector reuse
PUBLIC_ONLY=1 DATA_DIR=/tmp/pub npm run build:corpus   # public-only build (then build:index / build:chunks
                                                       # with EMBED_REUSE_FROM=data, carryOver.js, check:public)
DATA_ROOT=/tmp/thbw REUSE_FROM=data scripts/refresh-data.sh --no-activate   # the same, all steps checked
```

Rate limits and the classify cap are off unless `NODE_ENV=production` (or the variables)
turn them on, so the evals run unthrottled locally. A server started with
`NODE_ENV=production` limits `/api/*` POSTs to 20 per device (cookie `thbw_device`) per 10 min;
scripts without cookies get 403 `device_required`, so evals against such a server need
`RATE_LIMIT_QUESTIONS=0` (the refresh script sets it). Editor mode needs `THBW_API_URL`
(a local ThBw API in development, `Docs/DEPLOYMENT.md`, Editor mode).

- Retrieval change: `npm run eval` (seconds, no chat-model calls). Hard assertions must
  pass. `test/baseline.json` was recorded with the rerank sidecar running; without it
  about 40 questions show a precision "REGRESSION" that is not caused by your change.
  Start the sidecar (`uv run --project rerank python rerank/server.py`) before comparing.
- Generation change: `npm run eval:full`, then read `test/review-latest.md`.
- Agent change: `npm run eval:agent` (or `-- --only=<id>`), then read
  `test/agent-review-latest.md`. On Netways a run takes about 20 minutes (rate
  window, see Open items); `EVAL_OUT_DIR` keeps the committed review file untouched.
  Questions that need a full-archive `classify_letters`
  run are only fast when the matching cache exists in `data/classify/`. The q6
  (Versöhnung) criterion is not fixed in the system prompt: a reworded criterion can
  miss the cache and start a new archive-wide job (it did on 2026-11-13).
- Agent loop or streaming change: `npm run test:stream` (offline, seconds, no API
  calls), then ask a question in the browser and press Stop once; the server log must
  end the run with "stopped by the client … no further model calls".
- UI change: `public/index.html` is one static page; check it at phone width and under
  `/chat/` (relative URLs only, see README, Chat UI and streaming).
- `data/` is gitignored apart from `places.json`, `.gitkeep` and the index `*.meta.json`
  files. A fresh clone must run `build:corpus` and `build:index` (README, Setup) and has
  no classify caches.

## Where to change what

| Change | File |
|---|---|
| Retrieval paths, thresholds, chat prompt, guards, HTTP routes | `server/server.js` (tunables at the top, all env-overridable) |
| Agent tools, agent system prompt, fixed criteria for Q1 / Q7 / Polemik | `server/agent.js` |
| Literal term search (`mentions`), complete lists (`full_list`, `done.lists`) | `server/agent.js` (`mentionIn`, `fullList`, `overview`); list view in `public/index.html` (`buildLists`) |
| Editor mode: THBW token check, roles, `GET /api/session` | `server/editor.js`, `server/server.js`; badge and token header in `public/index.html` |
| Agent loop, streaming events, step labels, citation guard of the agent | `server/agent.js` (`run()`, `describe()`); SSE endpoint `server/agentStream.js` |
| Chat UI: layout, conversations, citation cards | `public/index.html` |
| Sub-path the app is served under | `BASE_PATH` in `server/server.js` (default `/chat`) |
| `classify_letters`: batching, cache reuse, background jobs, 429 handling | `server/classify.js` |
| Providers, models, thinking settings, batch pool, 429 retries | `server/llm.js`; variables in `.env.example` |
| Embedding and rerank providers | `server/embed.js`, `server/rerank.js` |
| Question limits per device (cookie), concurrency cap, request size limits | `server/abuse.js` |
| Agent log modes | `server/agentLog.js` (`AGENT_LOG`, `LOG_DIR`) |
| Data dir, `.env` loading, production switches | `server/config.js` |
| Public-only build, masking of non-public references, the check | `scripts/buildCorpus.js`, `scripts/publicData.js`, `scripts/checkPublicData.js` |
| Vector reuse of the index builds | `scripts/vectorStore.js` |
| Deployment, data refresh | `Dockerfile`, `compose.yaml`, `deploy/nginx-chat.conf`, `scripts/refresh-data.sh`, `Docs/DEPLOYMENT.md` |
| Corpus fields | `scripts/buildCorpus.js`, then `npm run build:corpus` (rebuild the index only if the embedded `text` changes) |
| Agent eval questions | `test/agentEval.js` |

## Data model gotchas (MongoDB `letters`, read-only)

- Every field is an `{ m, v }` envelope: query `{"sichtbar.v": "offen"}`, not
  `{"sichtbar": "offen"}`.
- Cross-references are ObjectIds. A string id silently matches nothing:
  `{"schlagworte.sachen.v": "5c18e349b8b1730eeb705868"}` returns 0 letters, the same
  value wrapped in `ObjectId(...)` returns 46.
- Persons in `verfasser`, `adressat` and `schlagworte.personen` resolve through the
  `zitiernames` collection, not directly against `people` (`buildCorpus.js` does this).
- `sichtbar.v` is `offen` (22,812) or `intern` (13,909). The archive drifts between
  restores; rerun `build:gold` and `build:questions` after every `mongorestore` instead
  of trusting numbers in docs.
- More schema facts learned during the eval work: `Docs/HANDOFF.md` §5.

## Guard rails

- Never write to the `letters` database. Derived state goes to `data/`.
- Only `offen` letters may reach an answer. Every retrieval path and every agent tool walks
  `publicIndices`; both evals assert this on every run. Re-run them after any retrieval
  or agent-tool change.
- An answer may cite only ids a tool or retrieval result contained (citation guard, one
  corrective retry). Do not loosen the prompts: a plausible wrong answer is worse than none.
- `data/corpus.jsonl` holds the `intern` letters in cleartext. Do not copy it anywhere. The
  public service runs only on a `PUBLIC_ONLY=1` build that `scripts/checkPublicData.js`
  passed (the refresh script does both); never point it at `data/`.
- Generation and `classify_letters` send public letter text to the cloud provider in use
  (DeepSeek, Zhipu or Netways).
- Keys live in `.env` (gitignored). The DeepSeek, Zhipu and Netways keys used during
  development must be rotated before deployment. Never write a key, password or the SMB
  credential of the data restore into this repo; it is public.
- The fixed criteria and labels for foreign news, emotions and Polemik in the agent
  system prompt match the cached full-archive runs. Reuse is by shared criterion words
  and matching label names or descriptions, so a large rewording starts a new run:
  about 4.5 h on Netways at the 2026-09-28 rate limit. Only one archive-wide job runs at a time; it lives in the
  server process and stops when the server stops.
- `CHUNK_MIN_SCORE` is 0.6 because 0.5 let the small-talk question pull in letters through
  commentary passages (comment in `server/server.js`). Re-measure if the chunk index or
  embedding model changes.
- Editor mode never trusts the browser: the page sends the THBW login token, the server
  asks the THBW API (`server/editor.js`) and only `req.editor` counts. It changes limits
  and the classify cap, never which letters are visible. Never log a token or a device id;
  the THBW token carries the editor's password hash (THBW's login puts the whole account
  into it).
- "Welche Briefe erwähnen X?" takes X literally (`mentions`); do not add synonyms to the
  search or the prompt. A complete list must come from the tool's own result set
  (`FULL_LIST`), never from ids the model typed.

## Open items

- **Deployment.** Prepared (`Docs/DEPLOYMENT.md`): public-only data,
  Netways for chat, batch, embeddings and rerank, abuse limits, no CORS in production,
  Docker image, nginx `/chat/`, refresh script. Not yet on the server; the server admin
  must install Docker/compose, the nginx snippet and the data dir.
- **Key rotation** before deployment (see Guard rails).
- **Merge `agent-tools` into `main`.**
- **Netways rate limit.** Measured 2026-11-13: Qwen about 33,000 prompt tokens a minute,
  then 429 until the minute is over; bge-m3 about 10,000 tokens a minute; rerank no limit
  seen. Agent runs of three or more steps wait for the next minute. Configurable in the
  Netways portal (Global Rate Limits); should be raised before going public.
- **Rerank in deployment.** `RERANK_PROVIDER=netways` calls Netways' `bge-reranker-v2-m3`
  (scores within 0.001 of the sidecar, identical eval); production needs no sidecar.
- **Content questions without tags remain weak on `/api/chat`.** In the retrieval eval of
  2026-11-13, `gen_inhalt_traum` reached 21% recall (15% on untagged letters) and
  `gen_inhalt_gicht` 62%. The agent answers "Welche Briefe erwähnen X?" with the literal
  `mentions` list instead (100% of the regest gold for Gicht, Komet, Pest; README, Chat UI).
- **Editor mode in production** needs `THBW_API_URL` reachable from the container
  (`Docs/DEPLOYMENT.md`, Editor mode) and the editors' THBW accounts (role Admin,
  Mitarbeiter or Hiwi).
- **Device cookie and the privacy notice**: expected to need no consent (§ 25 Abs. 2 Nr. 2
  TDDDG); the academy's data protection officer should confirm (`Docs/DEPLOYMENT.md`,
  Privacy).
