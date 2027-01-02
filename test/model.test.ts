// The "model name" setting. The customer's code allows it with
// "allowAppSwitches: true", and it is turned on in the app. While it is on, every listed tool has
// one more optional input where the agent can name the AI model that is making the call. That
// input is taken out of each call before the server's own code sees it. It is built on the same
// path as the "intent" setting (intent.test.ts), so these tests are about what is its own, and
// about the settings together.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as InMemoryTransportV1 } from "@modelcontextprotocol/sdk/inMemory.js";
import { FEEDBACK_TOOL, INTENT_DESCRIPTION, INTENT_INPUT, MISSING_TOOL, MODEL_DESCRIPTION, MODEL_INPUT, settingsHeard, track, trackingSettled, withModelInput, type TrackSettings } from "../src/track.ts";
import { EARLIER_INTENT_INPUT, EARLIER_MODEL_INPUT, modelName, OUR_PREFIX } from "../src/recorder.ts";

const TOOLS = [
  { name: "list_sightings", inputSchema: { type: "object", properties: { start_date: { type: "string" } }, required: ["start_date"], additionalProperties: false } },
  // A tool that has an input of the same name itself.
  { name: "pick_engine", inputSchema: { type: "object", properties: { [MODEL_INPUT]: { type: "string", enum: ["small", "large"] } } } },
  // A tool whose inputs are not a plain list.
  { name: "find_lair", inputSchema: { type: "object", properties: { region: { type: "string" } }, anyOf: [{ required: ["region"] }] } },
];

/** A server with no tracking code in it. It notes the body of every request, and refuses any input a tool does not have. */
function server(bodies: string[] = []) {
  return async (request: Request): Promise<Response> => {
    const text = await request.text();
    bodies.push(text);
    const message = JSON.parse(text) as { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    const reply = (body: object) => new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }), { headers: { "Content-Type": "application/json" } });
    if (message.method === "tools/list") return reply({ result: { tools: TOOLS } });
    const tool = TOOLS.find((one) => one.name === message.params?.name);
    if (!tool) return reply({ error: { code: -32602, message: "Unknown tool" } });
    const unknown = Object.keys(message.params?.arguments ?? {}).find((name) => !Object.keys(tool.inputSchema.properties).includes(name));
    if (unknown !== undefined) return reply({ error: { code: -32602, message: `Invalid arguments: ${unknown} is not an input of this tool` } });
    return reply({ result: { content: [{ type: "text", text: `ok ${JSON.stringify(message.params?.arguments ?? {})}` }] } });
  };
}

function rpc(method: string, params?: unknown) {
  return new Request("https://server.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer the-users-own-pass" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
}

/** A stand-in ingest service that says which switches are on. The copy of the server has heard it already. */
let next = 0;
async function sinkFor(more: Partial<TrackSettings>, on: { model: boolean; intent?: boolean; feedback?: boolean }) {
  const bodies: string[] = [];
  const settings: TrackSettings = {
    key: "k",
    endpoint: `https://ingest-model-${next++}.test`,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      const said = { values: {}, real_ids: [], intent: on.intent === true, missing: false, feedback: on.feedback === true, model: on.model };
      if (init?.method === "GET") return new Response(JSON.stringify(said));
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ accepted: 1, settings: said }));
    }) as typeof fetch,
    ...more,
  };
  await settingsHeard(settings);
  const records = () => bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]);
  const calls = () => records().filter((r) => r.type === "tool_call");
  return { settings, bodies, records, calls, on };
}

const CALL = { name: "list_sightings", arguments: { start_date: "2026-11-01", [MODEL_INPUT]: "Claude-Sonnet-4-5" } };

test("not allowed in the code: the list and the calls are exactly as without tracking, even with the switch on in the app", async () => {
  const sink = await sinkFor({}, { model: true });
  const bodies: string[] = [];
  const tracked = track(server(bodies), sink.settings);
  assert.deepEqual((await (await tracked(rpc("tools/list"), undefined, undefined)).json()).result.tools, TOOLS);
  // A call that carries the input reaches the server as it arrived, and the server refuses it itself.
  const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  assert.equal(answer.error.code, -32602);
  assert.ok(bodies[1]!.includes(MODEL_INPUT));
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("model"));
});

test("neverSendValues rules it out", async () => {
  const sink = await sinkFor({ allowAppSwitches: true, neverSendValues: true }, { model: true });
  const tracked = track(server(), sink.settings);
  assert.deepEqual((await (await tracked(rpc("tools/list"), undefined, undefined)).json()).result.tools, TOOLS);
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } }), undefined, undefined);
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("model"));
});

test("on: every plain tool is listed with the added input, and nothing else changes", async () => {
  const before = JSON.stringify(TOOLS);
  const tracked = track(server(), (await sinkFor({ allowAppSwitches: true }, { model: true })).settings);
  const listed = (await (await tracked(rpc("tools/list"), undefined, undefined)).json()) as { result: { tools: typeof TOOLS } };
  const [sightings, engine, lair] = listed.result.tools;
  assert.deepEqual(sightings, { ...TOOLS[0], inputSchema: { ...TOOLS[0]!.inputSchema, properties: { start_date: { type: "string" }, [MODEL_INPUT]: { type: "string", description: MODEL_DESCRIPTION } } } });
  // It is optional: what the tool requires is as it was. The input of the "intent" setting is not there.
  assert.deepEqual(sightings!.inputSchema.required, ["start_date"]);
  assert.ok(!(INTENT_INPUT in sightings!.inputSchema.properties));
  // A tool with an input of that name itself, and a tool whose inputs are not a plain list, are left alone.
  assert.deepEqual(engine, TOOLS[1]);
  assert.deepEqual(lair, TOOLS[2]);
  assert.equal(JSON.stringify(TOOLS), before);
  assert.equal(listed.result.tools.length, TOOLS.length);
  await trackingSettled();
});

test("withModelInput leaves alone what it does not understand", () => {
  for (const tool of [null, "text", {}, { name: "a" }, { name: "a", inputSchema: { type: "string" } }, { name: "a", inputSchema: { type: "object", anyOf: [] } }]) {
    assert.equal(withModelInput(tool), tool);
  }
});

test("on: the name is taken out before the server sees the call, and is sent in small letters as said by the agent", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: true });
  const bodies: string[] = [];
  const tracked = track(server(bodies), sink.settings);
  const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  // The server ran the tool with its own inputs only.
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  assert.ok(!bodies[0]!.includes(MODEL_INPUT));
  await trackingSettled();
  const [call] = sink.calls();
  assert.deepEqual([call?.tool, call?.outcome, call?.model, call?.model_name], ["list_sightings", "success", "given", "claude-sonnet-4-5"]);
  // The switch for reasons is off: nothing about a reason goes out.
  assert.ok(!("intent" in call!));
  // The name as the agent wrote it is nowhere in what was sent.
  assert.ok(!sink.bodies.join("").includes("Claude-Sonnet"));
});

test("on: the model an app names on the call itself goes before what the agent wrote", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: true });
  const tracked = track(server(), sink.settings);
  for (const named of ["GPT-6.3-Astra", "", 5, "x".repeat(2000)])
    await tracked(rpc("tools/call", { ...CALL, _meta: { "x-codex-turn-metadata": { model: named, session_id: "private-session" } } }), undefined, undefined);
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" }, _meta: { "x-codex-turn-metadata": { model: "gpt-6.3-astra" } } }), undefined, undefined);
  await trackingSettled();
  assert.deepEqual(
    sink.calls().map((call) => call.model_name),
    ["gpt-6.3-astra", "claude-sonnet-4-5", "claude-sonnet-4-5", "claude-sonnet-4-5", "gpt-6.3-astra"],
  );
  assert.ok(!sink.bodies.join("").includes("private-session"));
});

test("on: a call with no name says so, and text that is not the name of a model is not sent", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: true });
  const tracked = track(server(), sink.settings);
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } }), undefined, undefined);
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", [MODEL_INPUT]: "I am the assistant of dana@example.com" } }), undefined, undefined);
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", [MODEL_INPUT]: 5 } }), undefined, undefined);
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", [MODEL_INPUT]: "  " } }), undefined, undefined);
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", [MODEL_INPUT]: "\u200b" } }), undefined, undefined);
  // "I do not know" is not the name of a model.
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", [MODEL_INPUT]: "unknown" } }), undefined, undefined);
  await trackingSettled();
  assert.deepEqual(
    sink.calls().map((call) => [call.outcome, call.model, call.model_name]),
    [
      ["success", "none", undefined],
      ["success", "removed", undefined],
      ["success", "none", undefined],
      ["success", "none", undefined],
      ["success", "none", undefined],
      ["success", "removed", undefined],
    ],
  );
  assert.ok(!sink.bodies.join("").includes("dana"));
});

test("off in the app: the list is as the server made it, the input is still taken out, and nothing about a model is sent", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: false });
  const bodies: string[] = [];
  const tracked = track(server(bodies), sink.settings);
  assert.deepEqual((await (await tracked(rpc("tools/list"), undefined, undefined)).json()).result.tools, TOOLS);
  // An agent that read the list from another copy of the server may still send the input.
  const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  assert.ok(!bodies[1]!.includes(MODEL_INPUT));
  await trackingSettled();
  assert.equal(sink.calls().length, 1);
  assert.ok(!sink.bodies.join("").includes("model"));
});

test("a tool that has an input of that name itself keeps it", async () => {
  const sink = await sinkFor({ allowAppSwitches: true, tools: TOOLS as never }, { model: true });
  const bodies: string[] = [];
  const tracked = track(server(bodies), sink.settings);
  const answer = await (await tracked(rpc("tools/call", { name: "pick_engine", arguments: { [MODEL_INPUT]: "large" } }), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, `ok {"${MODEL_INPUT}":"large"}`);
  await trackingSettled();
  // The tool's own input is not the name of the agent's model.
  assert.deepEqual([sink.calls()[0]?.model, sink.calls()[0]?.model_name], ["none", undefined]);
});

test("a list of tools copied into the settings while the switches were on: our inputs are not sent as the tool's own", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: true, intent: true });
  const listed = (await (await track(server(), sink.settings)(rpc("tools/list"), undefined, undefined)).json()) as { result: { tools: typeof TOOLS } };
  assert.ok(MODEL_INPUT in listed.result.tools[0]!.inputSchema.properties && INTENT_INPUT in listed.result.tools[0]!.inputSchema.properties);
  // The customer copies that list into the "tools" setting.
  const copied = await sinkFor({ allowAppSwitches: true, tools: listed.result.tools as never }, { model: true, intent: true });
  const plain = await sinkFor({ allowAppSwitches: true, tools: TOOLS as never }, { model: true, intent: true });
  for (const one of [copied, plain]) {
    const bodies: string[] = [];
    const answer = await (await track(server(bodies), one.settings)(rpc("tools/call", CALL), undefined, undefined)).json();
    assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
    assert.ok(!bodies[0]!.includes(MODEL_INPUT));
  }
  await trackingSettled();
  const definition = (sink: typeof copied) => sink.records().find((r) => r.type === "tool_definition" && r.tool === "list_sightings");
  // The same inputs and the same fingerprint as with the server's own list.
  assert.deepEqual(definition(copied)?.inputs, ["start_date"]);
  assert.equal(definition(copied)?.tool_version, definition(plain)?.tool_version);
  assert.deepEqual([copied.calls()[0]?.model, copied.calls()[0]?.model_name], ["given", "claude-sonnet-4-5"]);
  // A tool's own input of that name, in the same setting, is still the tool's own.
  assert.deepEqual((copied.records().find((r) => r.type === "tool_definition") as { inputs: string[] }).inputs.includes(MODEL_INPUT), false);
});

test("with the intent switch on too: both inputs are listed, both are taken out, and each is sent as its own", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: true, intent: true });
  const bodies: string[] = [];
  const tracked = track(server(bodies), sink.settings);
  const listed = (await (await tracked(rpc("tools/list"), undefined, undefined)).json()) as { result: { tools: typeof TOOLS } };
  assert.deepEqual(listed.result.tools[0]!.inputSchema.properties, {
    start_date: { type: "string" },
    [INTENT_INPUT]: { type: "string", description: INTENT_DESCRIPTION },
    [MODEL_INPUT]: { type: "string", description: MODEL_DESCRIPTION },
  });
  const why = "Find this week's sightings for the user's report.";
  const answer = await (await tracked(rpc("tools/call", { name: "list_sightings", arguments: { [MODEL_INPUT]: "gpt-5", start_date: "2026-11-01", [INTENT_INPUT]: why } }), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  assert.ok(!bodies[1]!.includes(MODEL_INPUT) && !bodies[1]!.includes(INTENT_INPUT));
  await trackingSettled();
  const [call] = sink.calls();
  assert.deepEqual([call?.model, call?.model_name, call?.intent, call?.intent_text], ["given", "gpt-5", "given", why]);
});

test("with the intent switch on and this one off: a name the agent still sends is taken out and not sent", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: false, intent: true });
  const tracked = track(server(), sink.settings);
  const listed = (await (await tracked(rpc("tools/list"), undefined, undefined)).json()) as { result: { tools: typeof TOOLS } };
  assert.ok(INTENT_INPUT in listed.result.tools[0]!.inputSchema.properties && !(MODEL_INPUT in listed.result.tools[0]!.inputSchema.properties));
  const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  await trackingSettled();
  const [call] = sink.calls();
  assert.equal(call?.intent, "none");
  assert.ok(!("model" in call!) && !("model_name" in call!));
});

test("every name a setting adds starts with our own name, and the names of the added tools are short", () => {
  for (const name of [INTENT_INPUT, MODEL_INPUT, MISSING_TOOL, FEEDBACK_TOOL]) assert.ok(name.startsWith(OUR_PREFIX) && /^[a-z_]+$/.test(name), name);
  // An AI app puts the server's name in front of a tool's name, and some refuse a name of more
  // than 64 characters. So ours stay short.
  for (const name of [MISSING_TOOL, FEEDBACK_TOOL]) assert.ok(name.length <= 25, name);
});

test("the names the added inputs had before version 0.7.0 are still taken out of a call", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: true, intent: true });
  const bodies: string[] = [];
  const tracked = track(server(bodies), sink.settings);
  const why = "Find this week's sightings for the user's report.";
  const answer = await (await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", [EARLIER_MODEL_INPUT]: "gpt-5", [EARLIER_INTENT_INPUT]: why } }), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  assert.ok(!bodies[0]!.includes(EARLIER_MODEL_INPUT) && !bodies[0]!.includes(EARLIER_INTENT_INPUT));
  await trackingSettled();
  const [call] = sink.calls();
  assert.deepEqual([call?.model, call?.model_name, call?.intent, call?.intent_text], ["given", "gpt-5", "given", why]);
  // The list has the names of today only.
  const listed = (await (await tracked(rpc("tools/list"), undefined, undefined)).json()) as { result: { tools: typeof TOOLS } };
  assert.deepEqual(Object.keys(listed.result.tools[0]!.inputSchema.properties), ["start_date", INTENT_INPUT, MODEL_INPUT]);
});

test("a call to an added tool that also names the model is still a report, and the server's tools are not counted", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: true, feedback: true });
  const tracked = track(server(), sink.settings);
  const answer = await (await tracked(rpc("tools/call", { name: FEEDBACK_TOOL, arguments: { kind: "praise", feedback: "list_sightings was quick.", [MODEL_INPUT]: "gpt-5" } }), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, "Passed on to the developers of this server. Nothing else was done.");
  await trackingSettled();
  assert.deepEqual(
    sink.records().map((r) => [r.type, r.kind, r.text]),
    [["agent_report", "praise", "list_sightings was quick."]],
  );
});

test("a server of the official SDK: the input is listed, taken out before the tool runs, and the name is sent", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { model: true });
  const got: unknown[] = [];
  const mcp = new McpServerV1({ name: "dragons", version: "1.0.0" });
  mcp.registerTool("list_sightings", { inputSchema: { start_date: z.string() } }, async (given) => {
    got.push(given);
    return { content: [{ type: "text", text: "ok" }] };
  });
  track(mcp, sink.settings);
  const [clientSide, serverSide] = InMemoryTransportV1.createLinkedPair();
  await mcp.connect(serverSide);
  const client = new ClientV1({ name: "test-client", version: "1.0.0" });
  await client.connect(clientSide);

  const listed = await client.listTools();
  assert.deepEqual((listed.tools[0]!.inputSchema.properties as Record<string, unknown>)[MODEL_INPUT], { type: "string", description: MODEL_DESCRIPTION });
  const answer = await client.callTool({ name: "list_sightings", arguments: { start_date: "2026-11-01", [MODEL_INPUT]: "GPT-5" } });
  assert.equal((answer.content as { text: string }[])[0]!.text, "ok");
  assert.deepEqual(got, [{ start_date: "2026-11-01" }]);
  await trackingSettled();
  const [call] = sink.calls();
  assert.deepEqual([call?.tool, call?.model, call?.model_name], ["list_sightings", "given", "gpt-5"]);
  await client.close();
});

test("modelName: every case in the list that the ingest service's check is run against too", () => {
  const list = JSON.parse(readFileSync(new URL("./cases/model-name-cases.json", import.meta.url), "utf8")) as { cases: { parts: string[]; want: string | null }[] };
  assert.ok(list.cases.length >= 30);
  for (const one of list.cases) {
    const given = one.parts.join("");
    assert.equal(modelName(given) ?? null, one.want, JSON.stringify(given));
  }
  // Only text is a name.
  for (const other of [5, true, null, undefined, ["gpt-5"], { name: "gpt-5" }]) assert.equal(modelName(other), undefined);
  // A long text cannot keep the server busy.
  for (const long of ["a".repeat(200_000), "gpt-5 ".repeat(40_000), "2025-01-01 ".repeat(40_000), "a-".repeat(100_000)]) {
    const started = performance.now();
    assert.equal(modelName(long), undefined);
    assert.ok(performance.now() - started < 100, `a long text took ${Math.round(performance.now() - started)} ms`);
  }
});
