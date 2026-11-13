// Cross-encoder rerank (BAAI/bge-reranker-v2-m3) for the embedding-only
// extras of a retrieval. Two providers of the same model:
//
//   RERANK_PROVIDER=sidecar  local rerank/server.py at RERANK_URL (default; the
//                            server runs without rerank when it is not up)
//   RERANK_PROVIDER=netways  Netways Managed AI, POST {model, query, documents}
//                            to NETWAYS_RERANK_URL; no Python sidecar needed
//   RERANK_PROVIDER=off      no rerank
//
// Scores are sigmoid relevances in 0..1 from both; RERANK_MIN in server.js is
// calibrated per provider with test/calibrateRerank.js.

import "./config.js";

export const RERANK_PROVIDER = (process.env.RERANK_PROVIDER || "sidecar").toLowerCase();
const RERANK_URL = process.env.RERANK_URL || "http://127.0.0.1:5056";
const NETWAYS_RERANK_URL = process.env.NETWAYS_RERANK_URL || "https://api.ai.nws.netways.de/rerank";
const RERANK_MODEL = process.env.RERANK_MODEL || "BAAI/bge-reranker-v2-m3";

if (!["sidecar", "netways", "off"].includes(RERANK_PROVIDER)) {
  throw new Error(`RERANK_PROVIDER must be sidecar, netways or off, not "${RERANK_PROVIDER}"`);
}

export function createReranker() {
  const label = RERANK_PROVIDER === "netways" ? `Netways ${RERANK_MODEL}` : RERANK_PROVIDER === "sidecar" ? `sidecar at ${RERANK_URL}` : "off";

  // docs: [{ id, text }] -> Map id -> score
  async function score(query, docs) {
    if (RERANK_PROVIDER === "netways") {
      const res = await fetch(NETWAYS_RERANK_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.NETWAYS_API_KEY}` },
        body: JSON.stringify({ model: RERANK_MODEL, query, documents: docs.map((d) => d.text) }),
        signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) throw new Error(`Netways rerank ${res.status} ${(await res.text()).slice(0, 200)}`);
      const { results } = await res.json();
      return new Map(results.map((r) => [docs[r.index].id, r.relevance_score]));
    }
    const res = await fetch(`${RERANK_URL}/rerank`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, docs }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) throw new Error(`rerank ${res.status}`);
    return new Map((await res.json()).scores.map((s) => [s.id, s.score]));
  }

  // Startup check: the sidecar answers /health; Netways gets one tiny request,
  // which also proves the key works.
  async function probe() {
    if (RERANK_PROVIDER === "off") return false;
    try {
      if (RERANK_PROVIDER === "netways") {
        const scores = await score("Katechismus", [{ id: "probe", text: "Heidelberger Katechismus" }]);
        return scores.has("probe");
      }
      const res = await fetch(`${RERANK_URL}/health`, { signal: AbortSignal.timeout(2000) });
      return res.ok;
    } catch (err) {
      if (RERANK_PROVIDER === "netways") console.warn(`Netways rerank probe failed: ${err.message}`);
      return false;
    }
  }

  return { provider: RERANK_PROVIDER, label, score, probe };
}
