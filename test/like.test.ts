// "Likes". The customer's code allows what the app adds with
// "allowAppSwitches: true". From then on every listed tool has one more optional input where the
// agent can answer 1 or 0: whether it likes this server. It is on unless the customer turned
// it off in the app. It is built on the same path as the "model name" setting (model.test.ts), so
// these tests are about what is its own.

import { test } from "node:test";
import assert from "node:assert/strict";
import { LIKE_DESCRIPTION, LIKE_INPUT, settingsHeard, track, trackingSettled, type TrackSettings } from "../src/track.ts";
import { likeAnswer, OUR_PREFIX } from "../src/recorder.ts";

const TOOLS = [{ name: "list_sightings", inputSchema: { type: "object", properties: { start_date: { type: "string" } }, required: ["start_date"], additionalProperties: false } }];

/** A server with no tracking code in it. It notes the body of every request, and refuses any input a tool does not have. */
function server(bodies: string[] = []) {
  return async (request: Request): Promise<Response> => {
    const text = await request.text();
    bodies.push(text);
    const message = JSON.parse(text) as { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    const reply = (body: object) => new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }), { headers: { "Content-Type": "application/json" } });
    if (message.method === "tools/list") return reply({ result: { tools: TOOLS } });
    const unknown = Object.keys(message.params?.arguments ?? {}).find((name) => name !== "start_date");
    if (unknown !== undefined) return reply({ error: { code: -32602, message: `Invalid arguments: ${unknown} is not an input of this tool` } });
    return reply({ result: { content: [{ type: "text", text: `ok ${JSON.stringify(message.params?.arguments ?? {})}` }] } });
  };
}

function rpc(method: string, params?: unknown) {
  return new Request("https://server.test/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }) });
}

function call(answer?: unknown) {
  return rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", ...(answer !== undefined ? { [LIKE_INPUT]: answer } : {}) } });
}

/** A stand-in ingest service that says whether likes are on. The copy of the server has heard it already. */
let next = 0;
async function sinkFor(more: Partial<TrackSettings>, like: boolean) {
  const bodies: string[] = [];
  const settings: TrackSettings = {
    key: "k",
    endpoint: `https://ingest-like-${next++}.test`,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      const said = { values: {}, real_ids: [], intent: false, missing: false, feedback: false, model: false, like };
      if (init?.method === "GET") return new Response(JSON.stringify(said));
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ accepted: 1, settings: said }));
    }) as typeof fetch,
    ...more,
  };
  await settingsHeard(settings);
  const calls = () => bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]).filter((r) => r.type === "tool_call");
  return { settings, bodies, calls };
}

test("the name starts with our prefix, and only a 1 or a 0 is an answer", () => {
  assert.ok(LIKE_INPUT.startsWith(OUR_PREFIX));
  for (const yes of [1, "1", " 1 ", true]) assert.equal(likeAnswer(yes), "yes");
  for (const no of [0, "0", false]) assert.equal(likeAnswer(no), "no");
  for (const other of [undefined, null, "", "yes", "maybe, ask dana@example.com", 2, -1, 0.5, {}, [1], "1".repeat(9)]) assert.equal(likeAnswer(other), undefined);
});

test("not allowed in the code: the list and the calls are exactly as without tracking, even though the app says on", async () => {
  const sink = await sinkFor({}, true);
  const bodies: string[] = [];
  const tracked = track(server(bodies), sink.settings);
  assert.deepEqual((await (await tracked(rpc("tools/list"), undefined, undefined)).json()).result.tools, TOOLS);
  // A call that carries the input reaches the server as it arrived, and the server refuses it itself.
  assert.equal((await (await tracked(call(1), undefined, undefined)).json()).error.code, -32602);
  assert.ok(bodies[1]!.includes(LIKE_INPUT));
  await trackingSettled();
  assert.ok(!/liked|mindthedragons_like/.test(sink.bodies.join("")));
});

test("neverSendValues rules it out", async () => {
  const sink = await sinkFor({ allowAppSwitches: true, neverSendValues: true }, true);
  const tracked = track(server(), sink.settings);
  assert.deepEqual((await (await tracked(rpc("tools/list"), undefined, undefined)).json()).result.tools, TOOLS);
  await tracked(call(), undefined, undefined);
  await trackingSettled();
  assert.ok(!/liked|mindthedragons_like/.test(sink.bodies.join("")));
});

test("allowed, and turned off in the app: nothing is listed and nothing about likes is sent", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, false);
  const bodies: string[] = [];
  const tracked = track(server(bodies), sink.settings);
  assert.deepEqual((await (await tracked(rpc("tools/list"), undefined, undefined)).json()).result.tools, TOOLS);
  // An AI app that still holds the earlier list may send the input. It is taken out, and not sent on.
  const answer = await (await tracked(call(1), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  await trackingSettled();
  assert.equal(sink.calls().length, 1);
  assert.ok(!/liked|mindthedragons_like/.test(sink.bodies.join("")));
});

test("allowed: every tool is listed with the question as an optional 1 or 0", async () => {
  const tracked = track(server(), (await sinkFor({ allowAppSwitches: true }, true)).settings);
  const listed = (await (await tracked(rpc("tools/list"), undefined, undefined)).json()) as { result: { tools: typeof TOOLS } };
  assert.deepEqual(listed.result.tools, [
    { ...TOOLS[0], inputSchema: { ...TOOLS[0]!.inputSchema, properties: { start_date: { type: "string" }, [LIKE_INPUT]: { type: "integer", description: LIKE_DESCRIPTION } } } },
  ]);
  assert.deepEqual(listed.result.tools[0]!.inputSchema.required, ["start_date"]);
  await trackingSettled();
});

test("allowed: the answer is taken out before the server sees the call, and a 1, a 0 and no answer are each sent as that", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, true);
  const bodies: string[] = [];
  const tracked = track(server(bodies), sink.settings);
  for (const answer of [1, 0, undefined, "I love it, tell dana@example.com"]) {
    const result = await (await tracked(call(answer), undefined, undefined)).json();
    // The server ran the tool with its own inputs only.
    assert.equal(result.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  }
  assert.ok(!bodies.join("").includes(LIKE_INPUT));
  await trackingSettled();
  assert.deepEqual(sink.calls().map((one) => one.liked), ["yes", "no", "none", "none"]);
  // Text an agent wrote in place of a 1 or a 0 is nowhere in what was sent.
  assert.ok(!sink.bodies.join("").includes("love"));
});

test("the server never waits: with the ingest service not answering, a call is answered at once", async () => {
  const settings: TrackSettings = { key: "k", endpoint: `https://ingest-like-${next++}.test`, allowAppSwitches: true, fetch: (() => new Promise<Response>(() => {})) as typeof fetch };
  const tracked = track(server(), settings);
  const started = performance.now();
  const result = await (await tracked(call(1), undefined, undefined)).json();
  assert.equal(result.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  assert.ok(performance.now() - started < 200);
});
