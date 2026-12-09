// Log of agent runs, LOG_DIR/agent-log.jsonl (one JSON object per line),
// for the anonymous usage statistics of `npm run stats` (decided 2026-12-09).
//
//   AGENT_LOG=questions  usage statistics (default with NODE_ENV=production):
//                        question text, time, whether the visitor was logged
//                        in, tool steps and the tools used, the cited letter
//                        numbers, whether the visitor stopped the run. No
//                        answer, no account, no address, no run id.
//   AGENT_LOG=full       everything above plus tool trace, answer and token
//                        usage (default outside production, for development)
//   AGENT_LOG=off        nothing
//
// No mode stores an IP address, user agent, login token, account name or any
// other client identifier; nothing is set in the browser for it either.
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

// entry: { at, id, question, loggedIn, steps, usage, citationRetry, aborted, cited, trace, answer }
export function logAgentRun(entry) {
  if (AGENT_LOG === "off") return;
  const line =
    AGENT_LOG === "full"
      ? entry
      : {
          at: entry.at,
          question: entry.question,
          loggedIn: entry.loggedIn === true,
          steps: entry.steps,
          tools: (entry.trace || []).map((t) => t.tool), // in order, one per call
          cited: entry.cited || [], // letter numbers cited in the answer
          ...(entry.aborted ? { aborted: true } : {}), // the visitor pressed Stop
        };
  dirReady ||= mkdir(LOG_DIR, { recursive: true });
  dirReady
    .then(() => appendFile(AGENT_LOG_FILE, JSON.stringify(line) + "\n"))
    .catch((err) => console.warn(`agent log not written (${AGENT_LOG_FILE}): ${err.message}`));
}
