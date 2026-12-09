// Paths and environment shared by the server, the build scripts and the
// evaluation. Imported first everywhere, so `.env` is loaded before any module
// reads a variable at import time (classify.js and agent.js do).
//
//   DATA_DIR      corpus, indexes and caches (default <repo>/data). A relative
//                 path resolves against the repo root.
//   LOG_DIR       where agent-log.jsonl is written (default DATA_DIR)
//   PUBLIC_ONLY=1 the build scripts read only `offen` letters from MongoDB, and
//                 the server refuses to start on a data dir that holds anything
//                 else
//   NODE_ENV=production  turns on the defaults meant for the public service:
//                 rate limits, question-only logging, the classify cap

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// KEY=value lines of a .env file: `#` comments, an optional `export `, values
// in single or double quotes (double quotes turn \n into a line break), and
// a trailing ` # comment` after an unquoted value. Node 18, which the THBW
// server runs, has no process.loadEnvFile (Node 20.12+), hence this parser.
export function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    const q = v[0];
    if ((q === '"' || q === "'") && v.indexOf(q, 1) > 0) {
      v = v.slice(1, v.indexOf(q, 1));
      if (q === '"') v = v.replace(/\\n/g, "\n");
    } else {
      v = v.replace(/\s+#.*$/, "");
    }
    out[m[1]] = v;
  }
  return out;
}

// Variables already set in the environment win over .env, so `FOO=1 npm
// start` still overrides the file.
const ENV_FILE = path.join(ROOT, ".env");
if (existsSync(ENV_FILE)) {
  for (const [k, v] of Object.entries(parseEnv(readFileSync(ENV_FILE, "utf8")))) {
    if (process.env[k] === undefined) process.env[k] = v;
  }
}

export const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || "data");
export const LOG_DIR = path.resolve(ROOT, process.env.LOG_DIR || DATA_DIR);
export const PUBLIC_ONLY = process.env.PUBLIC_ONLY === "1";
export const PRODUCTION = process.env.NODE_ENV === "production";
