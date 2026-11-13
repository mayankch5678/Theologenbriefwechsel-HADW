// Embedding client for the server (query vectors) and the index builds.
//
// Both providers serve BAAI/bge-m3, and their vectors are interchangeable:
// Netways vectors of the current corpus texts matched the stored Ollama
// vectors at cosine >= 0.9998 on a 65-letter sample (2026-11-13).
//
//   EMBED_PROVIDER  ollama (default, local) | netways (Netways Managed AI)
//   EMBED_MODEL     default "bge-m3" (Ollama) / "BAAI/bge-m3" (Netways)
//
// Netways limits bge-m3 per account: about 10,000 tokens per minute on
// 2026-11-13, answered with 429 "Configured rate limit reached" for the rest of
// the minute. Requests wait that out instead of failing.

import "./config.js";

export const EMBED_PROVIDER = (process.env.EMBED_PROVIDER || "ollama").toLowerCase();
export const EMBED_MODEL = process.env.EMBED_MODEL || (EMBED_PROVIDER === "netways" ? "BAAI/bge-m3" : "bge-m3");
const OLLAMA_URL = process.env.OLLAMA_URL || "http://127.0.0.1:11434";
const NETWAYS_EMBED_URL = process.env.NETWAYS_EMBED_URL || "https://api.ai.nws.netways.de/v1/embeddings";

if (!["ollama", "netways"].includes(EMBED_PROVIDER)) {
  throw new Error(`EMBED_PROVIDER must be ollama or netways, not "${EMBED_PROVIDER}"`);
}

// "bge-m3" (Ollama) and "BAAI/bge-m3" (Netways) are the same model.
export const modelFamily = (name) => String(name || "").toLowerCase().replace(/^baai\//, "");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One request for an array of texts; returns one vector per text, in order.
// maxWaitMs bounds the time spent waiting out 429s: a few seconds for a
// visitor's question, much longer for an index build.
export async function embedTexts(texts, { maxWaitMs = 20000, timeoutMs = 120000 } = {}) {
  if (EMBED_PROVIDER === "ollama") {
    const res = await fetch(`${OLLAMA_URL}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: EMBED_MODEL, input: texts }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Ollama embed failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    if (!Array.isArray(data.embeddings) || data.embeddings.length !== texts.length) {
      throw new Error(`Ollama returned ${data.embeddings?.length} embeddings for ${texts.length} inputs`);
    }
    return data.embeddings;
  }

  const started = Date.now();
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(NETWAYS_EMBED_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.NETWAYS_API_KEY}` },
      body: JSON.stringify({ model: EMBED_MODEL, input: texts }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 429 || res.status >= 500) {
      const wait = Math.min(15000, 1000 * 2 ** attempt);
      if (Date.now() - started + wait > maxWaitMs) {
        throw new Error(`Netways embed failed: ${res.status} for ${Math.round((Date.now() - started) / 1000)} s (${(await res.text()).slice(0, 200)})`);
      }
      await sleep(wait);
      continue;
    }
    if (!res.ok) throw new Error(`Netways embed failed: ${res.status} ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    const vectors = [...data.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
    if (vectors.length !== texts.length) throw new Error(`Netways returned ${vectors.length} embeddings for ${texts.length} inputs`);
    return vectors;
  }
}
