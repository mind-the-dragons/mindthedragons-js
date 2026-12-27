// The "missing capabilities" setting. The customer's code allows it with
// "allowAppSwitches: true", and it is turned on in the app. While it is on, the list of tools has
// one more tool, which an agent calls to say what the server cannot do.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as InMemoryTransportV1 } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer as McpServerV2, createMcpHandler } from "@modelcontextprotocol/server";
import { Client as ClientV2, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { MISSING_DEFINITION, MISSING_TOOL, settingsHeard, track, trackingSettled, type TrackSettings } from "../src/track.ts";

const TOOLS = [{ name: "list_sightings", inputSchema: { type: "object", properties: { start_date: { type: "string" } }, additionalProperties: false } }];

/** A server with no tracking code in it. It notes every message it is given, and knows only its own tool. */
function server(got: { method: string; params?: unknown }[], tools: unknown[] = TOOLS, openList = false) {
  return async (request: Request): Promise<Response> => {
    const signedIn = request.headers.get("authorization") !== null;
    if (!signedIn && !openList) return new Response("sign in first", { status: 401 });
    const message = (await request.json()) as { id: number; method: string; params?: { name?: string } };
    // With "openList", anyone may read the list of tools, and only a signed-in caller may call one.
    if (!signedIn && message.method !== "tools/list") return new Response("sign in first", { status: 401 });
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

/** A stand-in ingest service that says whether the switch is on, and a copy of the server that has heard it. */
let next = 0;
async function heard(more: Partial<TrackSettings>, on: boolean) {
  const bodies: string[] = [];
  const settings: TrackSettings = {
    key: "k",
    endpoint: `https://ingest-missing-${next++}.test`,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      const said = { values: {}, real_ids: [], intent: false, missing: on };
      if (init?.method === "GET") return new Response(JSON.stringify(said));
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ accepted: 1, settings: said }));
    }) as typeof fetch,
    ...more,
  };
  await settingsHeard(settings);
  const records = () => bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]);
  return { settings, bodies, records };
}

const NEEDED = "Export the sightings as a spreadsheet for dana@example.com.";
const REPORT = { name: MISSING_TOOL, arguments: { needed: NEEDED } };

test("on: the list ends with the added tool, and a call to it runs none of the server's tools", async () => {
  const sink = await heard({ allowAppSwitches: true }, true);
  const got: { method: string; params?: unknown }[] = [];
  const before = JSON.stringify(TOOLS);
  const tracked = track(server(got), sink.settings);

  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, [...TOOLS, MISSING_DEFINITION]);
  assert.equal(JSON.stringify(TOOLS), before);

  const answer = await (await tracked(rpc("tools/call", REPORT), undefined, undefined)).json();
  assert.equal(answer.id, 7);
  assert.match(answer.result.content[0].text, /^Reported to the developers/);
  // The server got the call exactly as it arrived, and said it has no such tool. Only that answer was replaced.
  assert.deepEqual(got, [{ method: "tools/list", params: undefined }, { method: "tools/call", params: REPORT }]);

  await trackingSettled();
  const reports = sink.records().filter((r) => r.type === "agent_report");
  assert.equal(reports.length, 1);
  assert.deepEqual([reports[0]?.kind, reports[0]?.text], ["missing", "Export the sightings as a spreadsheet for [email]"]);
  // It is not counted as a call to one of the server's tools.
  assert.equal(sink.records().filter((r) => r.type === "tool_call").length, 0);
  assert.ok(!sink.bodies.join("").includes("dana@example.com"));
});

test("off in the app: the list is as the server gave it, a stray call gets the server's own answer, and nothing is sent", async () => {
  const sink = await heard({ allowAppSwitches: true }, false);
  const got: { method: string; params?: unknown }[] = [];
  const tracked = track(server(got), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, TOOLS);
  // An agent that read the list while the switch was on may still call the tool. The server says it has none.
  const answer = await (await tracked(rpc("tools/call", REPORT), undefined, undefined)).json();
  assert.equal(answer.error.message, "Unknown tool");
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("agent_report"));
  assert.ok(!sink.bodies.join("").includes("spreadsheet"));
});

test("a copy of the server that has not heard yet answers the call, and sends the report only if the service then says the switch is on", async () => {
  for (const on of [true, false]) {
    const bodies: string[] = [];
    const settings: TrackSettings = {
      key: "k",
      endpoint: `https://ingest-missing-${next++}.test`,
      allowAppSwitches: true,
      fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
        const said = { values: {}, real_ids: [], intent: false, missing: on };
        if (init?.method === "GET") return new Response(JSON.stringify(said));
        bodies.push(String(init?.body));
        return new Response(JSON.stringify({ accepted: 1, settings: said }));
      }) as typeof fetch,
    };
    const tracked = track(server([]), settings);
    // The first request this copy sees is the call itself. An agent read the list from another copy.
    const answer = await (await tracked(rpc("tools/call", REPORT), undefined, undefined)).json();
    // With the switch off, the copy may hear so before the server has answered. Then the server's own answer stands.
    if (on) assert.match(answer.result.content[0].text, /^Reported to the developers/);
    await trackingSettled();
    assert.equal(bodies.join("").includes("agent_report"), on);
    if (!on) assert.ok(!bodies.join("").includes("spreadsheet"));
  }
});

test("not allowed in the code: a call to that tool name reaches the server as it arrived", async () => {
  const sink = await heard({}, true);
  const got: { method: string; params?: unknown }[] = [];
  const tracked = track(server(got), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, TOOLS);
  const request = rpc("tools/call", REPORT);
  const answer = await (await tracked(request, undefined, undefined)).json();
  assert.equal(answer.error.message, "Unknown tool");
  assert.deepEqual(got[1], { method: "tools/call", params: REPORT });
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("agent_report"));
});

test("on: the server's own sign-in still decides, and a refused request reports nothing", async () => {
  const sink = await heard({ allowAppSwitches: true }, true);
  const got: { method: string; params?: unknown }[] = [];
  const tracked = track(server(got), sink.settings);
  const response = await tracked(rpc("tools/call", REPORT, false), undefined, undefined);
  assert.equal(response.status, 401);
  assert.equal(await response.text(), "sign in first");
  await trackingSettled();
  assert.equal(got.length, 0);
  assert.equal(sink.bodies.length, 0);
});

test("on: a server whose list is open to everyone still refuses a call without a sign-in, and nothing is reported", async () => {
  const sink = await heard({ allowAppSwitches: true }, true);
  const got: { method: string; params?: unknown }[] = [];
  const tracked = track(server(got, TOOLS, true), sink.settings);
  const listed = await (await tracked(rpc("tools/list", undefined, false), undefined, undefined)).json();
  assert.equal(listed.result.tools.length, TOOLS.length + 1);
  const response = await tracked(rpc("tools/call", REPORT, false), undefined, undefined);
  assert.equal(response.status, 401);
  assert.equal(await response.text(), "sign in first");
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("agent_report"));
});

test("a server that has a tool of that name itself runs it, on a copy that knows nothing yet, whatever the switch says", async () => {
  const own = [...TOOLS, { name: MISSING_TOOL, inputSchema: { type: "object" } }];
  for (const on of [true, false]) {
    // No list of tools in the settings, and this copy has not seen the server's list.
    const sink = await heard({ allowAppSwitches: true }, on);
    const got: { method: string; params?: unknown }[] = [];
    const tracked = track(server(got, own), sink.settings);
    const request = rpc("tools/call", REPORT);
    const response = await tracked(request, undefined, undefined);
    assert.equal((await response.json()).result.content[0].text, "the server's own answer");
    assert.deepEqual(got, [{ method: "tools/call", params: REPORT }]);
    await trackingSettled();
    assert.ok(!sink.bodies.join("").includes("agent_report"));
  }
});

test("on: a list of tools in the settings that was copied while the switch was on does not stop the added tool from working", async () => {
  const first = await heard({ allowAppSwitches: true }, true);
  const copied = (await (await track(server([]), first.settings)(rpc("tools/list"), undefined, undefined)).json()).result.tools;
  assert.equal(copied.at(-1).name, MISSING_TOOL);
  const sink = await heard({ allowAppSwitches: true, tools: copied }, true);
  const tracked = track(server([]), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.equal(listed.result.tools.filter((tool: { name: string }) => tool.name === MISSING_TOOL).length, 1);
  const answer = await (await tracked(rpc("tools/call", REPORT), undefined, undefined)).json();
  assert.match(answer.result.content[0].text, /^Reported to the developers/);
  await trackingSettled();
  assert.equal(sink.records().filter((r) => r.type === "agent_report").length, 1);
});

test("on: a request with the list, a report and a call to one of the server's tools gets all three right", async () => {
  const sink = await heard({ allowAppSwitches: true }, true);
  const tracked = track(async (request: Request) => {
    const asked = (await request.json()) as { id: number; method: string; params?: { name?: string } }[];
    const answers = asked.map((message) => {
      if (message.method === "tools/list") return { jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } };
      if (message.params?.name === "list_sightings") return { jsonrpc: "2.0", id: message.id, result: { content: [{ type: "text", text: "3 sightings" }] } };
      return { jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown tool" } };
    });
    return new Response(JSON.stringify(answers), { headers: { "Content-Type": "application/json" } });
  }, sink.settings);
  const batch = [
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: REPORT },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-11-01" } } },
  ];
  const request = new Request("https://server.test/mcp", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer the-users-own-pass" }, body: JSON.stringify(batch) });
  const [listed, report, call] = await (await tracked(request, undefined, undefined)).json();
  assert.equal(listed.result.tools.at(-1).name, MISSING_TOOL);
  assert.match(report.result.content[0].text, /^Reported to the developers/);
  assert.equal(call.result.content[0].text, "3 sightings");
  await trackingSettled();
  assert.equal(sink.records().filter((r) => r.type === "agent_report").length, 1);
  assert.deepEqual(sink.records().filter((r) => r.type === "tool_call").map((r) => r.tool), ["list_sightings"]);
});

test("on: a server that has a tool of that name itself keeps it", async () => {
  const own = [...TOOLS, { name: MISSING_TOOL, inputSchema: { type: "object" } }];
  const sink = await heard({ allowAppSwitches: true, tools: own }, true);
  const got: { method: string; params?: unknown }[] = [];
  const tracked = track(server(got, own), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, own);
  const answer = await (await tracked(rpc("tools/call", REPORT), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, "the server's own answer");
  assert.equal(got[1]?.method, "tools/call");
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("agent_report"));
});

test("on: a list that comes in pages gets the added tool on its last page only", async () => {
  const sink = await heard({ allowAppSwitches: true }, true);
  let page = 0;
  const tracked = track(async (request: Request) => {
    const message = (await request.json()) as { id: number };
    const result = page++ === 0 ? { tools: TOOLS, nextCursor: "more" } : { tools: [{ name: "count_dragons", inputSchema: { type: "object" } }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), { headers: { "Content-Type": "application/json" } });
  }, sink.settings);
  const first = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  const second = await (await tracked(rpc("tools/list", { cursor: "more" }), undefined, undefined)).json();
  assert.deepEqual(first.result.tools, TOOLS);
  assert.deepEqual(second.result.tools.map((tool: { name: string }) => tool.name), ["count_dragons", MISSING_TOOL]);
  await trackingSettled();
});

test("on: a server whose own tool of that name is on an earlier page does not get the name twice", async () => {
  const sink = await heard({ allowAppSwitches: true }, true);
  let page = 0;
  const tracked = track(async (request: Request) => {
    const message = (await request.json()) as { id: number };
    const result = page++ === 0 ? { tools: [{ name: MISSING_TOOL, description: "The server's own.", inputSchema: { type: "object" } }], nextCursor: "more" } : { tools: TOOLS };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), { headers: { "Content-Type": "application/json" } });
  }, sink.settings);
  await tracked(rpc("tools/list"), undefined, undefined);
  await trackingSettled();
  const second = await (await tracked(rpc("tools/list", { cursor: "more" }), undefined, undefined)).json();
  assert.deepEqual(second.result.tools, TOOLS);
  await trackingSettled();
});

test("SDK version 1, on: the list has the added tool, and a call to it is answered without the server's tool code", async () => {
  const sink = await heard({ allowAppSwitches: true }, true);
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
  assert.deepEqual(listed.tools.map((tool) => tool.name), ["list_sightings", MISSING_TOOL]);
  const answer = (await client.callTool(REPORT)) as { content: { text: string }[]; isError?: boolean };
  assert.ok(!answer.isError);
  assert.match(answer.content[0]!.text, /^Reported to the developers/);
  assert.equal(ran, 0);
  // The AI app's own object is not changed.
  assert.equal(REPORT.name, MISSING_TOOL);
  await trackingSettled();
  const reports = sink.records().filter((r) => r.type === "agent_report");
  assert.deepEqual(reports.map((r) => r.text), ["Export the sightings as a spreadsheet for [email]"]);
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
      const sink = await heard({ allowAppSwitches: true }, true);
      const handler = wrapped ? track(createMcpHandler(() => make()), sink.settings) : createMcpHandler(() => make(sink.settings));
      const transport = new StreamableHTTPClientTransport(new URL("https://server.test/mcp"), { fetch: (address, init) => handler.fetch(new Request(address, init)) });
      const client = new ClientV2({ name: "test-app", version: "1.0.0" }, newest ? { versionNegotiation: { mode: "auto" } } : {});
      await client.connect(transport);
      const listed = await client.listTools();
      assert.deepEqual(listed.tools.map((tool) => tool.name), ["list_sightings", MISSING_TOOL], `wrapped: ${wrapped}`);
      await trackingSettled();
      const answer = (await client.callTool(REPORT)) as { content: { text: string }[]; isError?: boolean };
      assert.ok(!answer.isError, JSON.stringify(answer));
      assert.match(answer.content[0]!.text, /^Reported to the developers/, `wrapped: ${wrapped}`);
      await trackingSettled();
      assert.equal(sink.records().filter((r) => r.type === "agent_report").length, 1, `wrapped: ${wrapped}`);
    }
  });
}

test("on: a server that refuses the request for a reason of its own gets its own answer back, and nothing is reported", async () => {
  const sink = await heard({ allowAppSwitches: true }, true);
  // The server does not speak this version of MCP, or wants something else first. Its answer has
  // status 200 and is not "no such tool".
  for (const error of [{ code: -32022, message: "protocol version is not supported" }, { code: -32600, message: "not during initialization" }, { code: -32000, message: "sign in first" }]) {
    const refusing = async (request: Request): Promise<Response> => {
      const message = (await request.json()) as { id: number };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, error }), { headers: { "Content-Type": "application/json" } });
    };
    const response = await track(refusing, sink.settings)(rpc("tools/call", REPORT), undefined, undefined);
    assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 7, error });
  }
  await trackingSettled();
  assert.equal(sink.records().filter((r) => r.type === "agent_report").length, 0);
});
