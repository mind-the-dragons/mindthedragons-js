// The "feedback" setting. The customer's code allows it with
// "allowAppSwitches: true", and it is turned on in the app. While it is on, the list of tools has
// one more tool, which an agent calls to tell the server's developers about a problem or about
// something that worked well. It is built on the same path as the "missing capabilities" setting
// (missing.test.ts), so these tests are about what is its own, and about the two settings together.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as InMemoryTransportV1 } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer as McpServerV2, createMcpHandler } from "@modelcontextprotocol/server";
import { Client as ClientV2, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { FEEDBACK_DEFINITION, FEEDBACK_TOOL, MISSING_DEFINITION, MISSING_TOOL, settingsHeard, track, trackingSettled, type TrackSettings } from "../src/track.ts";

const TOOLS = [{ name: "list_sightings", inputSchema: { type: "object", properties: { start_date: { type: "string" } }, additionalProperties: false } }];

/** A server with no tracking code in it. It notes every message it is given, and knows only its own tools. */
function server(got: { method: string; params?: unknown }[], tools: unknown[] = TOOLS) {
  return async (request: Request): Promise<Response> => {
    if (request.headers.get("authorization") === null) return new Response("sign in first", { status: 401 });
    const message = (await request.json()) as { id: number; method: string; params?: { name?: string } };
    got.push({ method: message.method, params: message.params });
    const reply = (body: object) => new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }), { headers: { "Content-Type": "application/json" } });
    if (message.method === "tools/list") return reply({ result: { tools } });
    if (message.method === "tools/call" && tools.some((tool) => (tool as { name: string }).name === message.params?.name)) return reply({ result: { content: [{ type: "text", text: "the server's own answer" }] } });
    return reply({ error: { code: -32602, message: "Unknown tool" } });
  };
}

function rpc(method: string, params?: unknown, signedIn = true) {
  return new Request("https://server.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(signedIn ? { Authorization: "Bearer the-users-own-pass" } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
}

/** A stand-in ingest service that says which switches are on. With "wait", the copy of the server has heard it already. */
let next = 0;
async function sinkFor(more: Partial<TrackSettings>, on: { feedback: boolean; missing?: boolean; intent?: boolean }, wait = true) {
  const bodies: string[] = [];
  const settings: TrackSettings = {
    key: "k",
    endpoint: `https://ingest-feedback-${next++}.test`,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      const said = { values: {}, real_ids: [], intent: on.intent === true, missing: on.missing === true, feedback: on.feedback };
      if (init?.method === "GET") return new Response(JSON.stringify(said));
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ accepted: 1, settings: said }));
    }) as typeof fetch,
    ...more,
  };
  if (wait) await settingsHeard(settings);
  const records = () => bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]);
  return { settings, bodies, records };
}

const PROBLEM = { name: FEEDBACK_TOOL, arguments: { kind: "problem", feedback: "list_sightings returned sightings of dana@example.com from the wrong year." } };
const PRAISE = { name: FEEDBACK_TOOL, arguments: { kind: "praise", feedback: "list_sightings answered fast and the dates were easy to read." } };
const NEEDED = { name: MISSING_TOOL, arguments: { needed: "Export the sightings as a spreadsheet." } };

test("on: the list ends with the added tool, and a call to it runs none of the server's tools", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { feedback: true });
  const got: { method: string; params?: unknown }[] = [];
  const before = JSON.stringify(TOOLS);
  const tracked = track(server(got), sink.settings);

  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, [...TOOLS, FEEDBACK_DEFINITION]);
  assert.equal(JSON.stringify(TOOLS), before);

  const answer = await (await tracked(rpc("tools/call", PROBLEM), undefined, undefined)).json();
  assert.equal(answer.id, 7);
  assert.match(answer.result.content[0].text, /^Passed on to the developers/);
  await (await tracked(rpc("tools/call", PRAISE), undefined, undefined)).json();
  // The server got each call exactly as it arrived, and said it has no such tool. Only that answer was replaced.
  assert.deepEqual(got, [{ method: "tools/list", params: undefined }, { method: "tools/call", params: PROBLEM }, { method: "tools/call", params: PRAISE }]);

  await trackingSettled();
  const reports = sink.records().filter((r) => r.type === "agent_report");
  assert.deepEqual(
    reports.map((r) => [r.kind, r.text]),
    [
      ["problem", "list_sightings returned sightings of [email] from the wrong year."],
      ["praise", "list_sightings answered fast and the dates were easy to read."],
    ],
  );
  // It is not counted as a call to one of the server's tools.
  assert.equal(sink.records().filter((r) => r.type === "tool_call").length, 0);
  assert.ok(!sink.bodies.join("").includes("dana@example.com"));
});

test("off in the app: the list is as the server gave it, a stray call gets the server's own answer, and nothing is sent", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { feedback: false });
  const tracked = track(server([]), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, TOOLS);
  const answer = await (await tracked(rpc("tools/call", PROBLEM), undefined, undefined)).json();
  assert.equal(answer.error.message, "Unknown tool");
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("agent_report"));
  assert.ok(!sink.bodies.join("").includes("wrong year"));
});

test("each switch is its own: one that is on does not add, answer or send anything for the other", async () => {
  for (const on of [
    { feedback: true, missing: false },
    { feedback: false, missing: true },
  ]) {
    const sink = await sinkFor({ allowAppSwitches: true }, on);
    const tracked = track(server([]), sink.settings);
    const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
    assert.deepEqual(listed.result.tools, [...TOOLS, on.feedback ? FEEDBACK_DEFINITION : MISSING_DEFINITION]);
    const feedback = await (await tracked(rpc("tools/call", PROBLEM), undefined, undefined)).json();
    const needed = await (await tracked(rpc("tools/call", NEEDED), undefined, undefined)).json();
    assert.equal(feedback.error?.message, on.feedback ? undefined : "Unknown tool");
    assert.equal(needed.error?.message, on.missing ? undefined : "Unknown tool");
    await trackingSettled();
    assert.deepEqual(sink.records().filter((r) => r.type === "agent_report").map((r) => r.kind), [on.feedback ? "problem" : "missing"]);
    assert.equal(sink.bodies.join("").includes("wrong year"), on.feedback);
    assert.equal(sink.bodies.join("").includes("spreadsheet"), on.missing);
  }
});

test("both on: the list ends with both added tools, and each report is sent with its own kind", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { feedback: true, missing: true });
  const tracked = track(server([]), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, [...TOOLS, MISSING_DEFINITION, FEEDBACK_DEFINITION]);
  const needed = await (await tracked(rpc("tools/call", NEEDED), undefined, undefined)).json();
  const praise = await (await tracked(rpc("tools/call", PRAISE), undefined, undefined)).json();
  assert.match(needed.result.content[0].text, /^Reported to the developers/);
  assert.match(praise.result.content[0].text, /^Passed on to the developers/);
  await trackingSettled();
  assert.deepEqual(sink.records().filter((r) => r.type === "agent_report").map((r) => r.kind), ["missing", "praise"]);
});

test("a copy of the server that has not heard yet answers the call, and sends the feedback only if the service then says the switch is on", async () => {
  for (const on of [true, false]) {
    // The first request this copy sees is the call itself. An agent read the list from another copy.
    const sink = await sinkFor({ allowAppSwitches: true }, { feedback: on, missing: !on }, false);
    const tracked = track(server([]), sink.settings);
    const answer = await (await tracked(rpc("tools/call", PROBLEM), undefined, undefined)).json();
    // With the switch off, the copy may hear so before the server has answered. Then the server's own answer stands.
    if (on) assert.match(answer.result.content[0].text, /^Passed on to the developers/);
    await trackingSettled();
    assert.equal(sink.bodies.join("").includes("agent_report"), on);
    if (!on) assert.ok(!sink.bodies.join("").includes("wrong year"));
  }
});

test("not allowed in the code: a call to that tool name reaches the server as it arrived", async () => {
  const sink = await sinkFor({}, { feedback: true });
  const got: { method: string; params?: unknown }[] = [];
  const tracked = track(server(got), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, TOOLS);
  const answer = await (await tracked(rpc("tools/call", PROBLEM), undefined, undefined)).json();
  assert.equal(answer.error.message, "Unknown tool");
  assert.deepEqual(got[1], { method: "tools/call", params: PROBLEM });
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("agent_report"));
});

test("on: inputs that are not the two the added tool asks for get the server's own answer, and nothing is sent", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { feedback: true });
  const tracked = track(server([]), sink.settings);
  for (const given of [
    { kind: "complaint", feedback: "It was slow." },
    { kind: "problem" },
    { feedback: "It was slow." },
    { kind: "problem", feedback: 7 },
    { kind: "problem", feedback: "It was slow.", tool: "list_sightings" },
  ]) {
    const answer = await (await tracked(rpc("tools/call", { name: FEEDBACK_TOOL, arguments: given }), undefined, undefined)).json();
    assert.equal(answer.error?.message, "Unknown tool", JSON.stringify(given));
  }
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("agent_report"));
  assert.ok(!sink.bodies.join("").includes("slow"));
});

test("on: the server's own sign-in still decides, and a refused request reports nothing", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { feedback: true });
  const got: { method: string; params?: unknown }[] = [];
  const tracked = track(server(got), sink.settings);
  const response = await tracked(rpc("tools/call", PROBLEM, false), undefined, undefined);
  assert.equal(response.status, 401);
  assert.equal(await response.text(), "sign in first");
  await trackingSettled();
  assert.equal(got.length, 0);
  assert.equal(sink.bodies.length, 0);
});

test("a server that has a tool of that name itself keeps it and runs it, whatever the switch says", async () => {
  const own = [...TOOLS, { name: FEEDBACK_TOOL, inputSchema: { type: "object" } }];
  for (const on of [true, false]) {
    // This copy has not seen the server's list, and was not given it in the settings.
    const fresh = await sinkFor({ allowAppSwitches: true }, { feedback: on });
    const got: { method: string; params?: unknown }[] = [];
    const answer = await (await track(server(got, own), fresh.settings)(rpc("tools/call", PROBLEM), undefined, undefined)).json();
    assert.equal(answer.result.content[0].text, "the server's own answer");
    assert.deepEqual(got, [{ method: "tools/call", params: PROBLEM }]);
    await trackingSettled();
    assert.ok(!fresh.bodies.join("").includes("agent_report"));
  }
  // A copy that knows the server's tools does not add a second tool of that name.
  const sink = await sinkFor({ allowAppSwitches: true, tools: own }, { feedback: true });
  const listed = await (await track(server([], own), sink.settings)(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, own);
  await trackingSettled();
});

test("a list of tools in the settings that was copied while the switches were on: a report is never also recorded as a call", async () => {
  const first = await sinkFor({ allowAppSwitches: true }, { feedback: true, missing: true });
  const copied = (await (await track(server([]), first.settings)(rpc("tools/list"), undefined, undefined)).json()).result.tools;
  assert.deepEqual(copied.slice(-2).map((tool: { name: string }) => tool.name), [MISSING_TOOL, FEEDBACK_TOOL]);
  for (const on of [true, false]) {
    const sink = await sinkFor({ allowAppSwitches: true, tools: copied }, { feedback: on, missing: on });
    const tracked = track(server([]), sink.settings);
    const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
    assert.equal(listed.result.tools.length, TOOLS.length + (on ? 2 : 0));
    const feedback = await (await tracked(rpc("tools/call", PROBLEM), undefined, undefined)).json();
    const needed = await (await tracked(rpc("tools/call", NEEDED), undefined, undefined)).json();
    assert.equal(feedback.error?.message, on ? undefined : "Unknown tool");
    assert.equal(needed.error?.message, on ? undefined : "Unknown tool");
    await trackingSettled();
    assert.deepEqual(sink.records().filter((r) => r.type === "agent_report").map((r) => r.kind), on ? ["problem", "missing"] : []);
    // Neither added tool is ever sent as a tool of the server, or as a call to one.
    assert.ok(!sink.records().some((r) => r.type !== "agent_report" && (r.tool === FEEDBACK_TOOL || r.tool === MISSING_TOOL)), sink.bodies.join(""));
    if (!on) assert.ok(!sink.bodies.join("").includes("wrong year"));
  }
});

test("intent and feedback both on: a call to the added tool that also carries the agent's reason is still passed on", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { feedback: true, missing: true, intent: true });
  const got: { method: string; params?: unknown }[] = [];
  const tracked = track(server(got), sink.settings);
  const why = "The user asked me to say what went wrong.";
  const feedback = await (await tracked(rpc("tools/call", { name: FEEDBACK_TOOL, arguments: { ...PROBLEM.arguments, tool_call_intent: why } }), undefined, undefined)).json();
  const needed = await (await tracked(rpc("tools/call", { name: MISSING_TOOL, arguments: { ...NEEDED.arguments, tool_call_intent: why } }), undefined, undefined)).json();
  assert.match(feedback.result.content[0].text, /^Passed on to the developers/);
  assert.match(needed.result.content[0].text, /^Reported to the developers/);
  await trackingSettled();
  assert.deepEqual(sink.records().filter((r) => r.type === "agent_report").map((r) => r.kind), ["problem", "missing"]);
  assert.equal(sink.records().filter((r) => r.type === "tool_call").length, 0);
});

test("SDK version 1, on: the list has the added tool, and a call to it is answered without the server's tool code", async () => {
  const sink = await sinkFor({ allowAppSwitches: true }, { feedback: true });
  let ran = 0;
  const sdk = new McpServerV1({ name: "dragons", version: "1.0.0" });
  sdk.registerTool("list_sightings", { description: "List dragon sightings.", inputSchema: { start_date: z.string() } }, async () => {
    ran++;
    return { content: [{ type: "text" as const, text: "3 sightings" }] };
  });
  track(sdk, sink.settings);
  const [ours, theirs] = InMemoryTransportV1.createLinkedPair();
  await sdk.connect(theirs);
  const client = new ClientV1({ name: "test-app", version: "1.0.0" });
  await client.connect(ours);

  const listed = await client.listTools();
  assert.deepEqual(listed.tools.map((tool) => tool.name), ["list_sightings", FEEDBACK_TOOL]);
  const answer = (await client.callTool(PROBLEM)) as { content: { text: string }[]; isError?: boolean };
  assert.ok(!answer.isError);
  assert.match(answer.content[0]!.text, /^Passed on to the developers/);
  assert.equal(ran, 0);
  await trackingSettled();
  const reports = sink.records().filter((r) => r.type === "agent_report");
  assert.deepEqual(reports.map((r) => [r.kind, r.text]), [["problem", "list_sightings returned sightings of [email] from the wrong year."]]);
  assert.equal(sink.records().filter((r) => r.type === "tool_call").length, 0);
});

for (const newest of [false, true]) {
  test(`SDK version 2, ${newest ? "MCP 2026-07-28" : "MCP 2025-11-25"}, on: a call to the added tool is answered and reported, both ways of installing`, async () => {
    const make = (settings?: TrackSettings) => {
      const sdk = new McpServerV2({ name: "dragons", version: "1.0.0" });
      sdk.registerTool("list_sightings", { description: "List dragon sightings.", inputSchema: z.object({ start_date: z.string() }) }, async () => ({ content: [{ type: "text" as const, text: "3 sightings" }] }));
      if (settings) track(sdk, settings);
      return sdk;
    };
    for (const wrapped of [false, true]) {
      const sink = await sinkFor({ allowAppSwitches: true }, { feedback: true });
      const handler = wrapped ? track(createMcpHandler(() => make()), sink.settings) : createMcpHandler(() => make(sink.settings));
      const transport = new StreamableHTTPClientTransport(new URL("https://server.test/mcp"), { fetch: (address, init) => handler.fetch(new Request(address, init)) });
      const client = new ClientV2({ name: "test-app", version: "1.0.0" }, newest ? { versionNegotiation: { mode: "auto" } } : {});
      await client.connect(transport);
      const listed = await client.listTools();
      assert.deepEqual(listed.tools.map((tool) => tool.name), ["list_sightings", FEEDBACK_TOOL], `wrapped: ${wrapped}`);
      await trackingSettled();
      const answer = (await client.callTool(PRAISE)) as { content: { text: string }[]; isError?: boolean };
      assert.ok(!answer.isError, JSON.stringify(answer));
      assert.match(answer.content[0]!.text, /^Passed on to the developers/, `wrapped: ${wrapped}`);
      await trackingSettled();
      assert.deepEqual(sink.records().filter((r) => r.type === "agent_report").map((r) => r.kind), ["praise"], `wrapped: ${wrapped}`);
    }
  });
}

test("a report says who sent it: the AI app, the chat and the user go with it, scrambled, and the model's name while that switch is on", async () => {
  for (const model of [true, false]) {
    const bodies: string[] = [];
    const said = { values: {}, real_ids: [], intent: false, missing: false, feedback: true, model };
    const settings: TrackSettings = {
      key: "k",
      endpoint: `https://ingest-feedback-who-${model}.test`,
      allowAppSwitches: true,
      identify: () => ({ user: "user-123" }),
      fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "GET") return new Response(JSON.stringify(said));
        bodies.push(String(init?.body));
        return new Response(JSON.stringify({ accepted: 1, settings: said }));
      }) as typeof fetch,
    };
    await settingsHeard(settings);
    const got: { method: string; params?: unknown }[] = [];
    const tracked = track(server(got), settings);

    // With "model name" on, the added tool asks for the model's name like every other tool.
    const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
    const added = listed.result.tools.at(-1) as { name: string; inputSchema: { properties: Record<string, unknown> } };
    assert.equal(added.name, FEEDBACK_TOOL);
    assert.equal("mindthedragons_model" in added.inputSchema.properties, model);

    const request = new Request("https://server.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer the-users-own-pass", "User-Agent": "claude-code/2.1" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name: FEEDBACK_TOOL, arguments: { ...PRAISE.arguments, mindthedragons_model: "claude-fable-5" }, _meta: { "openai/session": "conv_chat-0001", "io.modelcontextprotocol/clientInfo": { name: "claude-code" } } },
      }),
    });
    const answer = await (await tracked(request, undefined, undefined)).json();
    assert.match(answer.result.content[0].text, /^Passed on to the developers/);
    await trackingSettled();

    const reports = bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]).filter((r) => r.type === "agent_report");
    assert.equal(reports.length, 1);
    const report = reports[0]!;
    assert.equal(report.kind, "praise");
    assert.equal(report.client, "claude-code");
    assert.equal(report.user_agent, "claude-code/2.1");
    assert.equal(report.chat_source, "openai/session");
    assert.match(String(report.chat), /^[0-9a-f]{32}$/);
    const identity = report.identity as { name: string; value: string }[];
    assert.equal(identity.length, 1);
    assert.equal(identity[0]!.name, "user");
    assert.match(identity[0]!.value, /^[0-9a-f]{32}$/);
    assert.equal(report.model, model ? "given" : undefined);
    assert.equal(report.model_name, model ? "claude-fable-5" : undefined);
    // Neither ID leaves the server as it is.
    assert.ok(!bodies.join("").includes("conv_chat-0001") && !bodies.join("").includes("user-123"));
  }
});
