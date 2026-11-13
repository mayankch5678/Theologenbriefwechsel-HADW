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

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// Variables already set in the environment win over .env (loadEnvFile does
// not overwrite them), so `FOO=1 npm start` still overrides the file.
const ENV_FILE = path.join(ROOT, ".env");
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);

export const DATA_DIR = path.resolve(ROOT, process.env.DATA_DIR || "data");
export const LOG_DIR = path.resolve(ROOT, process.env.LOG_DIR || DATA_DIR);
export const PUBLIC_ONLY = process.env.PUBLIC_ONLY === "1";
export const PRODUCTION = process.env.NODE_ENV === "production";
