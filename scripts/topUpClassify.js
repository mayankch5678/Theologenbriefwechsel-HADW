// Brings every cached classify_letters run in DATA_DIR/classify/<scope>/ up to
// date: letters of that scope with an editorial regest that a cache does not
// cover yet (added or changed by the last data refresh, see carryOver.js;
// in the logged-in scope also the intern letters after its caches were
// started from the public rows) are read with that cache's own criterion and
// labels and appended to it. Offline, so the guests' cap
// (CLASSIFY_PUBLIC_MAX) and the confirmation of logged-in visitors do not
// apply; uses the batch provider (LLM_BATCH_PROVIDER, Netways in
// production). The logged-in scope sends intern regests to it (decided
// 2026-11-27).
//
//   DATA_DIR=... node scripts/topUpClassify.js [--dry-run] [--scope=public|all]

import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { DATA_DIR } from "../server/config.js";
import { createClassifier } from "../server/classify.js";
import { createBatchPool } from "../server/llm.js";
import { buildGuestView } from "../server/scope.js";
import { readCorpus, readJsonl } from "./publicData.js";

const DRY = process.argv.includes("--dry-run");
const ONLY = process.argv.find((a) => a.startsWith("--scope="))?.slice(8);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const records = await readCorpus(DATA_DIR);
  const guest = buildGuestView(records);
  const views = {
    public: { recs: guest.recs, indices: guest.indices, mask: guest.mask },
    all: { recs: records, indices: records.map((_, i) => i), mask: (t) => t },
  };
  const llms = createBatchPool();
  for (const scope of ["public", "all"]) {
    if (ONLY && ONLY !== scope) continue;
    const dir = path.join(DATA_DIR, "classify", scope);
    if (!existsSync(dir)) {
      console.log(`${scope}: no classify caches.`);
      continue;
    }
    const { recs, indices, mask } = views[scope];
    const withRegest = indices.filter((i) => !recs[i].regestSynthetic);
    const classifier = createClassifier({ records: recs, scopeName: scope, dataDir: DATA_DIR, llms, fieldValues: (r) => r.senders || [], mask });
    for (const f of (await readdir(dir)).filter((f) => f.endsWith(".meta.json")).sort()) {
      const meta = JSON.parse(await readFile(path.join(dir, f), "utf8"));
      const have = new Set((await readJsonl(path.join(dir, `${meta.key}.jsonl`))).map((d) => String(d.id)));
      const missing = withRegest.filter((i) => !have.has(String(recs[i].id))).length;
      console.log(`${scope}/${meta.key}: ${have.size} cached, ${missing} letters with a regest to read — ${meta.criterion.slice(0, 70)}…`);
      if (DRY || !missing) continue;
      const started = Date.now();
      const out = await classifier.classify({ criterion: meta.criterion, labels: meta.labels, indices, maxNew: Infinity, min_letters: 1 });
      if (out.error) throw new Error(`${scope}/${meta.key}: ${out.error}`);
      for (;;) {
        const running = classifier.jobs().filter((j) => !j.finished);
        if (!running.length) break;
        for (const j of running) console.log(`  ${j.done}/${j.total} (${j.rate ?? 0}/s)`);
        await sleep(30000);
      }
      const failed = classifier.jobs().find((j) => j.error);
      if (failed) throw new Error(`${scope}/${meta.key}: ${failed.error}`);
      const now = new Set((await readJsonl(path.join(dir, `${meta.key}.jsonl`))).map((d) => String(d.id)));
      const still = withRegest.filter((i) => !now.has(String(recs[i].id))).length;
      console.log(`  done in ${Math.round((Date.now() - started) / 1000)} s: ${now.size} cached, ${still} still missing (API errors are retried on the next run)`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
