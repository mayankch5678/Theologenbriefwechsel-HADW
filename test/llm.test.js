// node --test test/llm.test.js — chat requests wait out a 429 window;
// streaming ones leave that to their caller.

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

test("a chat request answered 429 is sent again after a wait, not failed", async () => {
  let calls = 0;
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      calls++;
      if (calls === 1) {
        res.writeHead(429, { "Content-Type": "application/json" });
        return res.end('{"error_msg":"Configured rate limit reached"}');
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.LLM_PROVIDER = "custom";
  process.env.LLM_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.LLM_API_KEY = "test";
  process.env.CHAT_MODEL = "m";
  const { createLlm } = await import("../server/llm.js");
  const { client, model } = createLlm();
  const started = Date.now();
  const out = await client.chat.completions.create({ model, messages: [{ role: "user", content: "hi" }] });
  assert.equal(out.choices[0].message.content, "ok");
  assert.equal(calls, 2);
  assert.ok(Date.now() - started >= 1900, "waited before sending again");

  // a streaming request is not held back: its caller handles the 429
  calls = 0;
  await assert.rejects(
    client.chat.completions.create({ model, stream: true, messages: [{ role: "user", content: "hi" }] }, { maxRetries: 0 }),
    (err) => err.status === 429
  );
  assert.equal(calls, 1);
  server.close();
});
