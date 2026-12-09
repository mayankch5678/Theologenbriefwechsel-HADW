// node --test test/publicData.test.js — masking of references to non-public
// letters, and the vector reuse of the index builds.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactRefs, referencedIds } from "../scripts/publicData.js";

const hidden = new Set(["31028", "13235", "60229"]);
const isHidden = (id) => hidden.has(id);

test("references to non-public letters are masked, everything else stays", () => {
  const cases = [
    ["Schreiben Georgs [Brief-ID 31028].", "Schreiben Georgs [Brief-ID nicht öffentlich].", 1],
    ["vom 30. November [1544] (Brief-ID 60229) erwähnt", "vom 30. November [1544] (Brief-ID nicht öffentlich) erwähnt", 1],
    ["vgl. Brief-IDs 13234 und 13235.", "vgl. Brief-IDs 13234 und nicht öffentlich.", 1],
    ["Antwort auf Brief 31028, siehe auch ID 60229", "Antwort auf Brief nicht öffentlich, siehe auch ID nicht öffentlich", 2],
    ["Druck (VD16 ZV 31028), Brief-ID 13234", "Druck (VD16 ZV 31028), Brief-ID 13234", 0],
    ["Erwähnt in: Brief-ID 12345.", "Erwähnt in: Brief-ID 12345.", 0],
  ];
  for (const [input, expected, n] of cases) {
    const out = redactRefs(input, isHidden);
    assert.equal(out.text, expected);
    assert.equal(out.redacted, n);
  }
  assert.deepEqual(referencedIds("vgl. Brief-IDs 13234 und 13235; VD16 ZV 31028"), ["13234", "13235"]);
});

test("buildIndex reuses unchanged vectors and embeds only new texts", async () => {
  const { execFileSync } = await import("node:child_process");
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  const src = await mkdtemp(path.join(tmpdir(), "vec-src-"));
  const dst = await mkdtemp(path.join(tmpdir(), "vec-dst-"));
  const dim = 4;
  const corpus = (texts) => texts.map((text, i) => JSON.stringify({ id: String(10000 + i), sichtbar: "offen", text })).join("\n") + "\n";
  // source store in the legacy layout (no keys file): row i = line i
  await writeFile(path.join(src, "corpus.jsonl"), corpus(["alpha", "beta", "gamma"]));
  await writeFile(path.join(src, "embeddings.meta.json"), JSON.stringify({ model: "bge-m3", dim, count: 3, total: 3 }));
  const rows = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]);
  await writeFile(path.join(src, "embeddings.bin"), Buffer.from(rows.buffer));
  // new corpus: two known texts in another order, nothing new
  await writeFile(path.join(dst, "corpus.jsonl"), corpus(["gamma", "alpha"]));
  const out = execFileSync(process.execPath, [path.join(root, "scripts", "buildIndex.js")], {
    env: { ...process.env, DATA_DIR: dst, EMBED_REUSE_FROM: src, EMBED_PROVIDER: "ollama", OLLAMA_URL: "http://127.0.0.1:9" },
    encoding: "utf8",
  });
  assert.match(out, /2 rows, 2 reused from 1 source\(s\), 0 texts to embed/);
  const vec = new Float32Array((await readFile(path.join(dst, "embeddings.bin"))).buffer.slice(0));
  assert.deepEqual([...vec], [0, 0, 1, 0, 1, 0, 0, 0]);
  const keys = JSON.parse(await readFile(path.join(dst, "embeddings.keys.json"), "utf8")).keys;
  assert.equal(keys.length, 2);
  const meta = JSON.parse(await readFile(path.join(dst, "embeddings.meta.json"), "utf8"));
  assert.equal(meta.count, 2);
  assert.equal(meta.reused, 2);
  await rm(src, { recursive: true });
  await rm(dst, { recursive: true });
});
