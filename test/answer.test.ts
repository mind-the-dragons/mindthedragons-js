// Facts about what a tool sent back. The tracking code works them out on the
// customer's server and sends only them: whether the answer was empty, how many items it held when
// that can be told, and its size in bytes. Nothing of the answer itself is sent.

import { test } from "node:test";
import assert from "node:assert/strict";
import { track, trackingSettled, type TrackSettings } from "../src/track.ts";

const TOOLS = [{ name: "list_sightings", inputSchema: { type: "object", properties: {} } }];

let next = 0;
function trackedReturning(result: unknown) {
  const bodies: string[] = [];
  const settings: TrackSettings = {
    key: "the-servers-key",
    endpoint: `https://ingest-answer-${next++}.test`,
    tools: TOOLS as never,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "GET") bodies.push(String(init?.body));
      return new Response(JSON.stringify({ accepted: 1, settings: { values: {}, real_ids: [] } }));
    }) as typeof fetch,
  };
  const server = async (request: Request): Promise<Response> => {
    const message = (await request.json()) as { id: number };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), { headers: { "Content-Type": "application/json" } });
  };
  return { tracked: track(server, settings), bodies };
}

const CALL = () =>
  new Request("https://server.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sightings", arguments: {} } }),
  });

test("only whether the answer was empty, how many items, and its size are sent", async () => {
  const secret = "a-private-sighting-near-the-lake";
  for (const [result, empty, items] of [
    [{ content: [] }, true, undefined],
    [{ content: [{ type: "text", text: " [] " }] }, true, 0],
    [{ content: [{ type: "text", text: JSON.stringify({ sightings: [], total: 0 }) }] }, true, 0],
    [{ content: [{ type: "text", text: JSON.stringify([secret, secret, secret]) }] }, false, 3],
    [{ content: [{ type: "text", text: "two" }], structuredContent: { sightings: [secret, secret], next: null } }, false, 2],
    [{ content: [{ type: "text", text: `Found: ${secret}` }] }, false, undefined],
    [{ content: [{ type: "image", data: "aGk=", mimeType: "image/png" }] }, false, undefined],
  ] as const) {
    const { tracked, bodies } = trackedReturning(result);
    await tracked(CALL(), undefined, undefined);
    await trackingSettled();
    const record = bodies.flatMap((b) => JSON.parse(b).records).find((r: { type: string }) => r.type === "tool_call");
    assert.equal(record.answer_empty, empty, JSON.stringify(result));
    assert.equal(record.answer_items, items, JSON.stringify(result));
    // The size is worked out without writing the answer out: a quote inside a text counts as one character.
    const written = JSON.stringify(result).length;
    assert.ok(record.answer_bytes <= written && record.answer_bytes >= written - 12, `${record.answer_bytes} of ${written}`);
    assert.ok(!bodies.join("").includes(secret));
  }
});

test("a call that failed sends no facts about its answer", async () => {
  const { tracked, bodies } = trackedReturning({ content: [], isError: true });
  await tracked(CALL(), undefined, undefined);
  await trackingSettled();
  const record = bodies.flatMap((b) => JSON.parse(b).records).find((r: { type: string }) => r.type === "tool_call");
  assert.equal(record.outcome, "error");
  assert.equal(record.answer_empty, undefined);
  assert.equal(record.answer_bytes, undefined);
});

test("an answer too large to measure cheaply sends no facts, and the call is still recorded", async () => {
  const { tracked, bodies } = trackedReturning({ content: Array.from({ length: 20_000 }, () => ({ type: "text", text: "x" })) });
  await tracked(CALL(), undefined, undefined);
  await trackingSettled();
  const record = bodies.flatMap((b) => JSON.parse(b).records).find((r: { type: string }) => r.type === "tool_call");
  assert.equal(record.outcome, "success");
  assert.equal(record.answer_bytes, undefined);
});

test("the size of what the agent sent is sent, and never what it sent", async () => {
  const secret = "a-private-place-by-the-lake";
  const given = { place: secret, limit: 20, tags: ["a", "b"] };
  for (const result of [{ content: [{ type: "text", text: "ok" }] }, { isError: true, content: [{ type: "text", text: "no" }] }]) {
    const { tracked, bodies } = trackedReturning(result);
    const call = new Request("https://server.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sightings", arguments: given } }),
    });
    await tracked(call, undefined, undefined);
    await trackingSettled();
    const record = bodies.flatMap((b) => JSON.parse(b).records).find((r: { type: string }) => r.type === "tool_call");
    // Rounded up to a step of 16, so the exact size of a short value is not sent.
    assert.equal(record.input_bytes, Math.ceil(JSON.stringify(given).length / 16) * 16);
    assert.ok(!bodies.join("").includes(secret));
  }
});

test("a very large input is not walked to its end, and no size is sent for it", async () => {
  const { tracked, bodies } = trackedReturning({ content: [{ type: "text", text: "ok" }] });
  const call = new Request("https://server.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sightings", arguments: { many: new Array(50_000).fill(0) } } }),
  });
  await tracked(call, undefined, undefined);
  await trackingSettled();
  const record = bodies.flatMap((b) => JSON.parse(b).records).find((r: { type: string }) => r.type === "tool_call");
  assert.equal(record.input_bytes, undefined);
  assert.equal(record.answer_bytes > 0, true);
});
