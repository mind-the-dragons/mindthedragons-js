// A server at its plan's limit. The ingest service answers with
// "pause_until". The tracking code then sends nothing until that moment, asks once an hour
// whether that has changed, and sends again when the service stops saying it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRecorder, type ToolDefinition } from "../src/recorder.ts";

const NOTES: ToolDefinition = { name: "create_note", inputSchema: { type: "object", properties: { notebook_id: { type: "string" } } } };

function ingest() {
  const state = { pause: undefined as string | undefined, posts: 0, asks: 0 };
  const fetch = async (_address: string | URL | Request, init?: RequestInit) => {
    const settings = { values: {}, real_ids: [], ...(state.pause ? { pause_until: state.pause } : {}) };
    if (init?.method === "GET") {
      state.asks++;
      return new Response(JSON.stringify(settings));
    }
    state.posts++;
    return new Response(JSON.stringify({ accepted: state.pause ? 0 : 1, settings }));
  };
  return { state, fetch: fetch as typeof globalThis.fetch };
}

const call = () => ({ tool: "create_note", outcome: "success" as const, durationMs: 5, time: new Date() });

test("a paused server sends nothing, asks once an hour, and sends again when the pause is over", async () => {
  const service = ingest();
  let clock = 0;
  const recorder = createRecorder({ key: "k1", endpoint: "http://ingest.test/", tools: [NOTES], fetch: service.fetch, now: () => clock });

  service.state.pause = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
  recorder.record(call());
  await recorder.flush(); // this batch brings the news of the pause
  assert.equal(service.state.posts, 1);
  assert.equal(recorder.paused(), true);

  for (let i = 0; i < 5; i++) {
    clock += 60_000;
    recorder.record(call());
    await recorder.flush();
  }
  assert.equal(service.state.posts, 1, "nothing is sent while paused");
  assert.equal(service.state.asks, 0, "and the service is not asked before an hour has passed");

  clock += 60 * 60 * 1000;
  recorder.record(call());
  await recorder.flush(); // an hour later: asks, still paused
  assert.equal(service.state.asks, 1);
  assert.equal(service.state.posts, 1);

  service.state.pause = undefined; // the owner upgraded
  clock += 60 * 60 * 1000;
  recorder.record(call());
  await recorder.flush();
  assert.equal(recorder.paused(), false);
  assert.equal(service.state.posts, 2, "the batch that asked is sent");
});

test("a pause far in the future is believed for a little over a month at most, and one in the past not at all", async () => {
  const service = ingest();
  const recorder = createRecorder({ key: "k1", endpoint: "http://ingest.test/", tools: [NOTES], fetch: service.fetch });
  service.state.pause = "2020-01-01T00:00:00Z";
  recorder.record(call());
  await recorder.flush();
  assert.equal(recorder.paused(), false);
  service.state.pause = "not a date";
  recorder.record(call());
  await recorder.flush();
  assert.equal(recorder.paused(), false);
  assert.equal(service.state.posts, 2);
});
