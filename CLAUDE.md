# ThBw RAG Chatbot: notes for agents working in this repo

`README.md` describes what the chatbot does, its retrieval paths, the agent, the chat UI, setup and
evaluation. This file adds what an agent needs on top: how to run and check a change,
where to change what, the guard rails, and the open decisions. The two must agree; if
you find a contradiction, fix the wrong one rather than adding a note.

## Status (2026-11-13)

Working prototype on branch `agent-tools`; `main` stops at the eval-harness merge
(`978eb5b`) and is 24 commits behind. All of Daniel Degen's test questions are answered
by the agent, and the chatbot was presented at the 2026-10-01 conference with the
recording in `Demo/`. Next phase: deployment as a real service (see Open items).

## Running and checking a change

```bash
npm start                         # http://localhost:5055; logs which optional layers it found
EMBED_PROVIDER=netways npm start  # query embeddings from Netways, no local Ollama needed
./start-demo.sh                   # Ollama check, rerank sidecar if uv is installed, server, browser
curl -s localhost:5055/api/health # letters, retrievable, chunks, rerank, chatModel, llmProvider, embedModel
```

Expected health on the current data: `letters` 36721, `retrievable` 22812, `chunks` 16843.

- Retrieval change: `npm run eval` (seconds, no chat-model calls). Hard assertions must
  pass. `test/baseline.json` was recorded with the rerank sidecar running; without it
  about 40 questions show a precision "REGRESSION" that is not caused by your change.
  Start the sidecar (`uv run --project rerank python rerank/server.py`) before comparing.
- Generation change: `npm run eval:full`, then read `test/review-latest.md`.
- Agent change: `npm run eval:agent` (or `-- --only=<id>`), then read
  `test/agent-review-latest.md`. Questions that need a full-archive `classify_letters`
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
| Agent loop, streaming events, step labels, citation guard of the agent | `server/agent.js` (`run()`, `describe()`); SSE endpoint `server/agentStream.js` |
| Chat UI: layout, conversations, citation cards | `public/index.html` |
| Sub-path the app is served under | `BASE_PATH` in `server/server.js` (default `/chat`) |
| `classify_letters`: batching, cache reuse, background jobs, 429 handling | `server/classify.js` |
| Providers, models, thinking settings, batch pool | `server/llm.js`; variables in `.env.example` |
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
- `data/corpus.jsonl` holds the `intern` letters in cleartext. Do not copy it anywhere.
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

## Open items

- **Deployment.** Daniel wants the chatbot as a hosted service that feels like an agent
  product. The chat UI streams agent runs and runs under `/chat/`; still missing: auth,
  CORS is open, and the corpus file on disk contains `intern` letters.
- **Key rotation** before deployment (see Guard rails).
- **Merge `agent-tools` into `main`.**
- **Netways rate limit.** Full-archive classify speed depends on the account's limits
  per model; they are configurable in the Netways portal (Global Rate Limits).
- **Rerank in deployment.** The sidecar is optional and needs a ~2 GB model. Netways also
  offers `bge-reranker-v2-m3`; the code does not call it.
- **Content questions without tags remain weak.** In the retrieval eval of 2026-11-13,
  `gen_inhalt_traum` reached 21% recall (15% on untagged letters) and `gen_inhalt_gicht`
  62%.
