// node --test test/agentLog.test.js — what each AGENT_LOG mode writes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

const entry = {
  at: "2026-11-13T12:00:00.000Z",
  id: "512a411a",
  aborted: true,
  loggedIn: true,
  question: "Welche Briefe schrieb Olevian an Bullinger?",
  steps: 2,
  usage: { prompt_tokens: 100, completion_tokens: 20 },
  citationRetry: false,
  cited: ["18495", "18496"],
  trace: [{ step: 1, tool: "filter_letters", args: {}, summary: "3 Briefe" }, { step: 2, tool: "read_letter", args: {}, summary: "" }],
  answer: "Brief 18495 …",
};

// Runs logAgentRun in a fresh process (the mode is read at import time).
async function logWith(mode) {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-log-"));
  const mod = new URL("../server/agentLog.js", import.meta.url).href;
  const code = `const { logAgentRun } = await import(${JSON.stringify(mod)}); logAgentRun(${JSON.stringify(entry)}); await new Promise((r) => setTimeout(r, 200));`;
  execFileSync(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, AGENT_LOG: mode, LOG_DIR: dir, DATA_DIR: dir } });
  const file = path.join(dir, "agent-log.jsonl");
  const lines = existsSync(file) ? (await readFile(file, "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  await rm(dir, { recursive: true });
  return lines;
}

test("full keeps everything, questions keeps no answer, off writes nothing", async () => {
  const [full] = await logWith("full");
  assert.equal(full.answer, entry.answer);
  assert.equal(full.trace.length, 2);
  const [q] = await logWith("questions");
  assert.deepEqual(q, { at: entry.at, question: entry.question, loggedIn: true, steps: 2, tools: ["filter_letters", "read_letter"], cited: ["18495", "18496"], aborted: true });
  assert.equal(q.answer, undefined);
  assert.equal(q.id, undefined);
  assert.deepEqual(await logWith("off"), []);
});
