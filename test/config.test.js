// node --test test/config.test.js — the .env parser that replaces
// process.loadEnvFile (missing on Node 18, which the THBW server runs).

import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEnv } from "../server/config.js";

test(".env lines: comments, export, quotes, trailing comments", () => {
  const env = parseEnv(
    [
      "# a comment",
      "",
      "PLAIN=abc",
      "export EXPORTED=1",
      "SPACED = x y ",
      'DOUBLE="a # not a comment\\nnext"',
      "SINGLE='keep \\n as is'",
      "TRAILING=value # comment",
      "EMPTY=",
      "URL=http://127.0.0.1:4000/api/v1",
      "not a line",
    ].join("\n")
  );
  assert.deepEqual(env, {
    PLAIN: "abc",
    EXPORTED: "1",
    SPACED: "x y",
    DOUBLE: "a # not a comment\nnext",
    SINGLE: "keep \\n as is",
    TRAILING: "value",
    EMPTY: "",
    URL: "http://127.0.0.1:4000/api/v1",
  });
});
