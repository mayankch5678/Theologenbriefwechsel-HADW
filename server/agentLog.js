// Log of agent runs, LOG_DIR/agent-log.jsonl (one JSON object per line).
//
//   AGENT_LOG=full       question, tool trace, answer, token usage (default
//                        outside production; what the prototype always wrote)
//   AGENT_LOG=questions  question, time, steps, tools used, number of cited
//                        letters, run id, whether it was stopped; no answer
//                        (default with NODE_ENV=production)
//   AGENT_LOG=off        nothing
//
// No mode stores an IP address, user agent or any other client identifier.
// Rotation and retention are left to logrotate (see Docs/DEPLOYMENT.md).

import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { LOG_DIR, PRODUCTION } from "./config.js";

export const AGENT_LOG = (process.env.AGENT_LOG || (PRODUCTION ? "questions" : "full")).toLowerCase();
if (!["off", "questions", "full"].includes(AGENT_LOG)) {
  throw new Error(`AGENT_LOG must be off, questions or full, not "${AGENT_LOG}"`);
}
export const AGENT_LOG_FILE = path.join(LOG_DIR, "agent-log.jsonl");

let dirReady = null;

// entry: { at, question, steps, usage, citationRetry, cited, trace, answer }
export function logAgentRun(entry) {
  if (AGENT_LOG === "off") return;
  const line =
    AGENT_LOG === "full"
      ? entry
      : {
          at: entry.at,
          ...(entry.id ? { id: entry.id } : {}), // random run id, matches the server's console lines
          question: entry.question,
          steps: entry.steps,
          tools: [...new Set((entry.trace || []).map((t) => t.tool))],
          cited: (entry.cited || []).length,
          citationRetry: entry.citationRetry,
          ...(entry.aborted ? { aborted: true } : {}), // the visitor pressed Stop
        };
  dirReady ||= mkdir(LOG_DIR, { recursive: true });
  dirReady
    .then(() => appendFile(AGENT_LOG_FILE, JSON.stringify(line) + "\n"))
    .catch((err) => console.warn(`agent log not written (${AGENT_LOG_FILE}): ${err.message}`));
}
