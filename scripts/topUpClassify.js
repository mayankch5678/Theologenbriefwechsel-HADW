// Brings every cached classify_letters run in DATA_DIR/classify/ up to date:
// letters with an editorial regest that a cache does not cover yet (added or
// changed by the last data refresh, see carryOver.js) are read with that
// cache's own criterion and labels and appended to it. Offline, so the public
// cap (CLASSIFY_PUBLIC_MAX) does not apply; uses the batch provider
// (LLM_BATCH_PROVIDER, Netways in production).
//
//   DATA_DIR=... node scripts/topUpClassify.js [--dry-run]

import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../server/config.js";
import { createClassifier } from "../server/classify.js";
import { createBatchPool } from "../server/llm.js";
import { readCorpus, readJsonl } from "./publicData.js";

const DRY = process.argv.includes("--dry-run");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const dir = path.join(DATA_DIR, "classify");
  if (!existsSync(dir)) {
    console.log(`No classify caches in ${DATA_DIR}.`);
    return;
  }
  const records = await readCorpus(DATA_DIR);
  const publicIndices = records.map((r, i) => (r.sichtbar === "offen" ? i : -1)).filter((i) => i >= 0);
  const withRegest = publicIndices.filter((i) => !records[i].regestSynthetic);
  const classifier = createClassifier({
    records,
    publicIndices,
    dataDir: DATA_DIR,
    llms: createBatchPool(),
    fieldValues: (r) => r.senders || [], // aggregation is not used here
  });

  for (const f of (await readdir(dir)).filter((f) => f.endsWith(".meta.json")).sort()) {
    const meta = JSON.parse(await readFile(path.join(dir, f), "utf8"));
    const have = new Set((await readJsonl(path.join(dir, `${meta.key}.jsonl`))).map((d) => String(d.id)));
    const missing = withRegest.filter((i) => !have.has(String(records[i].id))).length;
    console.log(`${meta.key}: ${have.size} cached, ${missing} letters with a regest to read — ${meta.criterion.slice(0, 70)}…`);
    if (DRY || !missing) continue;
    const started = Date.now();
    const out = await classifier.classify({ criterion: meta.criterion, labels: meta.labels, indices: publicIndices, maxNew: Infinity, min_letters: 1 });
    if (out.error) throw new Error(`${meta.key}: ${out.error}`);
    for (;;) {
      const running = classifier.jobs().filter((j) => !j.finished);
      if (!running.length) break;
      for (const j of running) console.log(`  ${j.done}/${j.total} (${j.rate ?? 0}/s)`);
      await sleep(30000);
    }
    const failed = classifier.jobs().find((j) => j.error);
    if (failed) throw new Error(`${meta.key}: ${failed.error}`);
    const now = new Set((await readJsonl(path.join(dir, `${meta.key}.jsonl`))).map((d) => String(d.id)));
    const still = withRegest.filter((i) => !now.has(String(records[i].id))).length;
    console.log(`  done in ${Math.round((Date.now() - started) / 1000)} s: ${now.size} cached, ${still} still missing (API errors are retried on the next run)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
