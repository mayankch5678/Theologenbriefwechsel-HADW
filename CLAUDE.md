# ThBw RAG Chatbot: notes for agents working in this repo

`README.md` describes what the chatbot does, its retrieval paths, the agent, the chat UI, setup and
evaluation. This file adds what an agent needs on top: how to run and check a change,
where to change what, the guard rails, and the open decisions. The two must agree; if
you find a contradiction, fix the wrong one rather than adding a note.

## Status (2026-12-09)

Working prototype on branch `agent-tools`; `main` stops at the eval-harness merge
(`978eb5b`). All of Daniel Degen's test questions are answered by the agent; the
chatbot was presented at the 2026-10-01 conference (recording in `Demo/`). Branch
`launch` (2026-12-09) implements the go-live decisions of 2026-11-27 and
2026-12-09: logged-in THBW accounts (Admin, Mitarbeiter, Hiwi, Gast) search all
letters and guests the `offen` ones, over one full data set; archive-wide
`classify_letters` only after the visitor confirms it; no cookie and no question
limit; anonymous usage log with `npm run stats`; Node 18.20 support; Netways
Qwen4-35B-A3B as the production model; served under `/api/v1/chat/` through the
THBW backend's proxy; PM2 instead of Docker (`Docs/DEPLOYMENT.md`).

## Running and checking a change

```bash
npm start                         # http://127.0.0.1:5055 (HOST/PORT); logs which optional layers it found
EMBED_PROVIDER=netways npm start  # query embeddings from Netways, no local Ollama needed
./start-demo.sh                   # Ollama check, rerank sidecar if uv is installed, server, browser
curl -s localhost:5055/api/health # letters, scopes {public, all}, guestCheck, chatModel, login, ...
```

Expected health on the 2026-11 dump: `letters` 36721, `scopes.public` 22812,
`scopes.all` 36721, `chunks` 18767 (full build). The server refuses a
public-only data dir and checks the guest scope at every start (`server/scope.js`).

```bash
npm test                          # unit tests (node --test): scopes and masking, login, load guard, classify cap and confirmation, lists, log modes, vector reuse, .env parser
npm run test:stream               # agent loop and streaming events, offline
npm run stats                     # usage statistics from LOG_DIR/agent-log.jsonl
DATA_ROOT=/tmp/thbw REUSE_FROM=data TOP_UP=0 scripts/refresh-data.sh --no-activate   # full build, all steps checked
```

Run tests on Node 18 too (`~/.local/share/mise/installs/node/18.20.8/bin/node`):
the THBW server runs Node 18; no `process.loadEnvFile`, no `import.meta.dirname`.
The `openai` package (7.x) declares Node >= 22 but its chat-completions path,
streaming included, ran on 18.20 in every test and eval of 2026-12-09.

Login needs `THBW_API_URL` (a local ThBw backend in development, e.g.
`http://127.0.0.1:4000/api/v1`); unset, every visitor is a guest. The agent eval
asks as a logged-in visitor with `EVAL_TOKEN=<THBW login token>`.

- Retrieval change: `npm run eval` (seconds, no chat-model calls). Hard assertions must
  pass. `test/baseline.json` was recorded with the rerank sidecar running; without it
  about 40 questions show a precision "REGRESSION" that is not caused by your change.
  Start the sidecar (`uv run --project rerank python rerank/server.py`) or use
  `RERANK_PROVIDER=netways` before comparing.
- Generation change: `npm run eval:full`, then read `test/review-latest.md`.
- Agent change: `npm run eval:agent` (or `-- --only=<id>`), as a guest and with
  `EVAL_TOKEN` as a logged-in visitor, then read `agent-review-latest.md`;
  `EVAL_OUT_DIR` keeps the committed review file untouched. Questions that need a
  full-archive `classify_letters` run are only fast when the matching cache exists
  in `classify/<scope>/`.
- Agent loop or streaming change: `npm run test:stream`, then ask a question in the
  browser and press Stop once; the server log must end the run with "stopped by the
  client … no further model calls".
- UI change: `public/index.html` is one static page; check it at phone width, under
  `/api/v1/chat/` (relative URLs only), inside a same-origin iframe and as the THBW
  site's side panel (`?embed=panel`; the ThBw branch `chatbot_seitenleiste` hosts it).
- `data/` is gitignored apart from `places.json`, `.gitkeep` and the index `*.meta.json`
  files. A fresh clone must run `build:corpus` and `build:index` (README, Setup) and has
  no classify caches.

## Where to change what

| Change | File |
|---|---|
| Retrieval paths, thresholds, chat prompt, guards, HTTP routes, per-scope indexes (`buildScope`) | `server/server.js` (tunables at the top, all env-overridable) |
| Guest scope: masking of references to non-public letters, the startup check | `server/scope.js` |
| Agent tools, agent system prompt (per scope), fixed criteria for Q1 / Q7 / Polemik, tool calls per step | `server/agent.js` |
| Literal term search (`mentions`), complete lists (`full_list`, `done.lists`) | `server/agent.js` (`mentionIn`, `fullList`, `overview`); list view in `public/index.html` (`buildLists`) |
| Login: THBW token check, roles, `GET /api/session` | `server/login.js`, `server/server.js`; pill and token header in `public/index.html` |
| Agent loop, streaming events, step labels, citation guard of the agent | `server/agent.js` (`run()`, `describe()`); SSE endpoint `server/agentStream.js` |
| Chat UI: layout, conversations, citation cards, intern tag, confirm card | `public/index.html` |
| Side panel inside the THBW site (`?embed=panel`): page context chip, postMessage with the site (open a cited letter, show a list, whole page, close), the page note for the model, pre-reading an open letter, the regest sentence the site marks | `public/index.html` ("Side panel"), `server/pageContext.js`, `server/agent.js` (`run()`), `server/quotes.js` |
| Sub-path the app is served under | `BASE_PATH` in `server/server.js` (default `/api/v1/chat`; the THBW proxy strips it) |
| `classify_letters`: batching, per-scope caches, confirmation offers (`start()`), time estimate, background jobs, 429 handling | `server/classify.js`; `POST /api/classify/start` in `server/server.js` |
| Providers, models, thinking settings, batch pool, 429 retries | `server/llm.js`; variables in `.env.example` |
| Embedding and rerank providers | `server/embed.js`, `server/rerank.js` |
| Concurrency cap, request size limits | `server/abuse.js` |
| Usage log, statistics | `server/agentLog.js` (`AGENT_LOG`, `LOG_DIR`), `scripts/usageStats.js` |
| Data dir, `.env` loading, production switches | `server/config.js` |
| Full build, data check, carry-over and top-up per scope | `scripts/buildCorpus.js`, `scripts/checkData.js`, `scripts/carryOver.js`, `scripts/topUpClassify.js` |
| Vector reuse of the index builds | `scripts/vectorStore.js` |
| Deployment, data refresh | `deploy/ecosystem.config.cjs` (PM2), `scripts/refresh-data.sh`, `Docs/DEPLOYMENT.md`; optional Docker: `Dockerfile`, `compose.yaml` |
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

- Never write to the `letters` database. Derived state goes to the data dir.
- Guests see only `offen` letters. Every retrieval path and every agent tool walks
  its scope's indices; the guests' scope reads masked copies of the public
  records (`server/scope.js`), and the server refuses to start when the guest scope
  holds an intern letter or a reference to one. Both evals assert it as a guest
  on every run. Re-run them after any retrieval or agent-tool change.
- Logged-in visitors (a verified THBW token, any role that can log in) may get
  intern letters, as on the website; their letter text goes to Netways (decided
  2026-11-27). Only `req.user` from `server/login.js` picks the scope, never
  anything else in the request.
- An answer may cite only ids a tool or retrieval result contained (citation guard, one
  corrective retry). Do not loosen the prompts: a plausible wrong answer is worse than none.
- The data dir holds intern letters in cleartext. Keep releases on academy machines;
  never commit or upload them.
- Keys live in `.env` (gitignored). The DeepSeek, Zhipu and Netways keys used during
  development must be rotated before deployment. Never write a key, password or the SMB
  credential of the data restore into this repo; it is public.
- Archive-wide `classify_letters` runs never start from the model: a logged-in
  visitor confirms them with the button (offer id from `done.confirm`, `POST
  api/classify/start`); guests are capped by `CLASSIFY_PUBLIC_MAX`. The caches of
  the two scopes live in `classify/public/` and `classify/all/` and are never read
  across. The fixed criteria in the agent system prompt match the cached runs;
  reuse is by shared criterion words and matching label names or descriptions.
  Only one archive-wide job runs at a time; it lives in the server process and
  stops when the server stops.
- `CHUNK_MIN_SCORE` is 0.6 because 0.5 let the small-talk question pull in letters through
  commentary passages (comment in `server/server.js`). Re-measure if the chunk index or
  embedding model changes.
- Never log a token, an account name or an address; the THBW token carries the
  account's password hash (THBW's login puts the whole account into it). The usage
  log stores question, time, logged in or not, tools and cited letter numbers only.
- "Welche Briefe erwähnen X?" takes X literally (`mentions`); do not add synonyms to the
  search or the prompt. A complete list must come from the tool's own result set
  (`FULL_LIST`), never from ids the model typed.

## Open items

- **Deployment.** Prepared (`Docs/DEPLOYMENT.md`): PM2 next to the THBW backend,
  full data release, Netways Qwen4. Needs the THBW backend proxy for
  `/api/v1/chat/` deployed (another branch of ThBw), the first release copied,
  `.env` with the rotated Netways key, and a read-only MongoDB user for refreshes.
- **Key rotation** before deployment (see Guard rails).
- **Merge `launch` into `agent-tools`, then `agent-tools` into `main`.**
- **Logged-in classify caches** start from the public rows (`scripts/carryOver.js`);
  the first refresh on the host tops them up with the about 1,515 intern regests per
  criterion (step 5, a few minutes on Qwen4). Until then logged-in answers to the
  cached criteria are partial (about 92%) and offer the rest with the confirm button.
- **Content questions without tags remain weak on `/api/chat`.** The agent answers
  "Welche Briefe erwähnen X?" with the literal `mentions` list instead (README, Chat UI).
- **Privacy notice**: no cookie any more; the usage log and the transfer of intern
  letter text to Netways for logged-in visitors belong in it (`Docs/DEPLOYMENT.md`, Privacy).
