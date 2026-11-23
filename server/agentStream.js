// POST /api/agent/stream — the agent run as server-sent events, so the page
// shows each tool step while it runs and the answer token by token instead
// of waiting for the whole run (a quarter of the logged questions took 2–7
// tool rounds, each a full model call).
//
// Same request body as /api/agent ({message, history}). The response is
// text/event-stream; every event is one `data: {json}` line with a `type`:
// the run's own events (start, model, step, delta, reset, wait — see run()
// in agent.js), then exactly one of
//   {type:"done", answer, sources, lists, agent}   agent = the /api/agent "agent" object
//   {type:"error", error}
// lists: the complete result sets the model asked to show (full_list), each
// {kind: "filter"|"search", title, note, total, truncated, letters}.
// Streamed text is provisional; the answer in "done" is the one that counts
// (it differs when the citation guard rewrote the answer).
//
// When the client goes away (Stop button, closed tab) the run is aborted:
// no further model calls are made.

const HEARTBEAT_MS = 15000; // keeps nginx (proxy_read_timeout 60 s) from closing a long tool step

export function streamAgent({ getAgent, sanitizeHistory }) {
  return async (req, res) => {
    const { message, history: rawHistory } = req.body || {};
    if (!message || typeof message !== "string") {
      return res.status(400).json({ error: "Missing 'message' string in request body." });
    }
    const agent = getAgent();
    if (!agent) return res.status(503).json({ error: "Der Assistent wird gerade gestartet. Bitte versuchen Sie es gleich noch einmal." });

    res.set({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no", // nginx: pass events through unbuffered
    });
    res.flushHeaders();

    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    const send = (event) => {
      if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, HEARTBEAT_MS);

    const started = Date.now();
    try {
      // req.editor: set by server/editor.js from a verified THBW login token.
      const out = await agent.run(message, sanitizeHistory(rawHistory), { signal: controller.signal, onEvent: send, editor: Boolean(req.editor) });
      if (!out.aborted) {
        send({
          type: "done",
          answer: out.answer,
          sources: out.sources,
          lists: out.lists,
          agent: {
            id: out.id,
            steps: out.steps,
            trace: out.trace,
            citationRetry: out.citationRetry,
            citedIds: out.citedIds,
            seenCount: out.seenCount,
            usage: out.usage,
            ms: Date.now() - started,
            jobs: req.editor ? agent.jobs() : [],
          },
        });
      }
    } catch (err) {
      const cause = err?.cause?.cause?.code || err?.cause?.code || err?.status || err?.message;
      console.error("Agent stream failed:", cause);
      send({
        type: "error",
        error:
          err?.status === 429
            ? "Der Sprachdienst ist gerade ausgelastet (429). Bitte versuchen Sie es in einer Minute erneut."
            : `Der Agent konnte die Frage nicht bearbeiten (${cause}).`,
      });
    } finally {
      clearInterval(heartbeat);
      res.end();
    }
  };
}
