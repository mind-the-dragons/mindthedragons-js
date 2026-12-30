// The "intent" setting. The customer's code allows it with "allowAppSwitches: true", and it is turned on in the app.
// With it on, every listed tool gets one more optional input where the agent can say why it is
// calling the tool, and that input is taken out of each call before the server's own code sees it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as InMemoryTransportV1 } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer as McpServerV2, createMcpHandler } from "@modelcontextprotocol/server";
import { Client as ClientV2, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { identify, INTENT_DESCRIPTION, INTENT_INPUT, settingsHeard, track, trackingSettled, withIntentInput, type TrackSettings } from "../src/track.ts";

const TOOLS = [
  {
    name: "list_sightings",
    description: "List dragon sightings from a start date on.",
    inputSchema: {
      type: "object",
      properties: { start_date: { type: "string", format: "date" }, limit: { type: "integer", minimum: 1, maximum: 50 } },
      required: ["start_date"],
      additionalProperties: false,
    },
  },
  // A tool with no inputs at all.
  { name: "count_dragons", inputSchema: { type: "object", additionalProperties: false } },
  // A tool that has an input of the same name itself.
  { name: "plan_visit", inputSchema: { type: "object", properties: { [INTENT_INPUT]: { type: "string", enum: ["tour", "study"] } }, required: [INTENT_INPUT] } },
  // A tool whose inputs are not a plain list.
  { name: "find_lair", inputSchema: { type: "object", properties: { region: { type: "string" } }, anyOf: [{ required: ["region"] }] } },
];

interface Seen {
  /** Every request the server was given, and the body it read from it. */
  requests: Request[];
  bodies: string[];
}

/**
 * A server with no tracking code in it. It refuses any input a tool does not have, as a strict
 * server does. "stream" makes it answer as an event stream.
 */
function server(seen: Seen = { requests: [], bodies: [] }, stream = false) {
  return async (request: Request): Promise<Response> => {
    seen.requests.push(request);
    const text = await request.text();
    seen.bodies.push(text);
    let asked: unknown;
    try {
      asked = JSON.parse(text);
    } catch {
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }), { status: 400, headers: { "Content-Type": "application/json" } });
    }
    const answer = (message: { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } }) => {
      const reply = (body: object) => ({ jsonrpc: "2.0", id: message.id, ...body });
      if (message.method === "tools/list") return reply({ result: { tools: TOOLS } });
      if (message.method !== "tools/call") return reply({ error: { code: -32601, message: "Method not found" } });
      const tool = TOOLS.find((one) => one.name === message.params?.name);
      if (!tool) return reply({ error: { code: -32602, message: "Unknown tool" } });
      const known = Object.keys((tool.inputSchema as { properties?: object }).properties ?? {});
      const unknown = Object.keys(message.params?.arguments ?? {}).find((name) => !known.includes(name));
      if (unknown !== undefined) return reply({ error: { code: -32602, message: `Invalid arguments: ${unknown} is not an input of this tool` } });
      return reply({ result: { content: [{ type: "text", text: `ok ${JSON.stringify(message.params?.arguments ?? {})}` }] } });
    };
    const body = JSON.stringify(Array.isArray(asked) ? asked.map(answer) : answer(asked as never));
    if (stream) return new Response(`event: message\ndata: ${body}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
    return new Response(body, { headers: { "Content-Type": "application/json", "X-From-Server": "yes" } });
  };
}

function post(body: string, headers: Record<string, string> = {}) {
  return new Request("https://server.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer the-users-own-pass", ...headers },
    body,
  });
}

function rpc(method: string, params?: unknown, id = 7) {
  return post(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
}

/**
 * A stand-in ingest service. Each test gets its own address, so each gets its own recorder. "app"
 * is the switch in the Mind the Dragons app: the service says in every answer whether it is on.
 */
let next = 0;
function ingest(more: Partial<TrackSettings> = {}, app: { on: boolean } = { on: true }) {
  const bodies: string[] = [];
  let asked = 0;
  const settings: TrackSettings = {
    key: "k",
    endpoint: `https://ingest-intent-${next++}.test`,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      const said = { values: {}, rejected_values: {}, real_ids: [], intent: app.on };
      // The background question: what is turned on?
      if (init?.method === "GET") {
        asked++;
        return new Response(JSON.stringify(said));
      }
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ accepted: 1, settings: said }));
    }) as typeof fetch,
    ...more,
  };
  const calls = () => bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]).filter((r) => r.type === "tool_call");
  return { settings, bodies, calls, app, asked: () => asked };
}

/** The same, for a copy of the server that has already heard from the service what is turned on in the app. */
async function heard(more: Partial<TrackSettings> = {}, app: { on: boolean } = { on: true }) {
  const sink = ingest(more, app);
  await settingsHeard(sink.settings);
  return sink;
}

const WHY = "Find this week's sightings for the user's report.";
const CALL = { name: "list_sightings", arguments: { start_date: "2026-11-01", [INTENT_INPUT]: WHY } };

// ---- off ----

test("not allowed in the code: the list and the calls are exactly as without tracking, even with the switch on in the app", async () => {
  const sink = await heard();
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  const plain = server();

  assert.deepEqual(await (await tracked(rpc("tools/list"), undefined, undefined)).json(), await (await plain(rpc("tools/list"))).json());
  // A call that carries the input reaches the server as it arrived, and the server refuses it itself.
  const request = rpc("tools/call", CALL);
  const answer = await (await tracked(request, undefined, undefined)).json();
  assert.equal(answer.error.code, -32602);
  assert.equal(seen.requests[1], request);
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("intent"));
});

test("only a plain true in the code allows it", async () => {
  for (const value of ["true", 1, {}, "yes"]) {
    const tracked = track(server(), (await heard({ allowAppSwitches: value as never })).settings);
    const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
    assert.deepEqual(listed.result.tools, TOOLS);
  }
  await trackingSettled();
});

test("neverSendValues rules it out", async () => {
  const sink = await heard({ allowAppSwitches: true, neverSendValues: true });
  const tracked = track(server(), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, TOOLS);
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } }), undefined, undefined);
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("intent"));
});

// ---- on: the list of tools ----

test("on: every plain tool is listed with the added input, and nothing else changes", async () => {
  const before = JSON.stringify(TOOLS);
  const tracked = track(server(), (await heard({ allowAppSwitches: true })).settings);
  const response = await tracked(rpc("tools/list"), undefined, undefined);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-from-server"), "yes");
  const listed = (await response.json()) as { jsonrpc: string; id: number; result: { tools: typeof TOOLS } };
  assert.equal(listed.id, 7);

  const [sightings, count, visit, lair] = listed.result.tools;
  assert.deepEqual(sightings, {
    ...TOOLS[0],
    inputSchema: { ...TOOLS[0]!.inputSchema, properties: { ...TOOLS[0]!.inputSchema.properties, [INTENT_INPUT]: { type: "string", description: INTENT_DESCRIPTION } } },
  });
  // It is optional: what the tool requires is as it was.
  assert.deepEqual(sightings!.inputSchema.required, ["start_date"]);
  assert.deepEqual(count!.inputSchema, { type: "object", additionalProperties: false, properties: { [INTENT_INPUT]: { type: "string", description: INTENT_DESCRIPTION } } });
  // A tool with an input of that name itself, and a tool whose inputs are not a plain list, are left alone.
  assert.deepEqual(visit, TOOLS[2]);
  assert.deepEqual(lair, TOOLS[3]);
  // The server's own objects are not changed.
  assert.equal(JSON.stringify(TOOLS), before);
  await trackingSettled();
});

/** Reads the JSON-RPC messages out of an event stream's text. */
function events(text: string) {
  return text
    .split(/\r?\n\r?\n/)
    .map((event) => event.split(/\r?\n/).find((line) => line.startsWith("data:")))
    .filter((line): line is string => line !== undefined)
    .map((line) => JSON.parse(line.slice(5)) as { id?: number; method?: string; result?: { tools?: typeof TOOLS } });
}

test("on: a list that the server sends as an event stream gets the added input too", async () => {
  const tracked = track(server(undefined, true), (await heard({ allowAppSwitches: true })).settings);
  const response = await tracked(rpc("tools/list"), undefined, undefined);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const text = await response.text();
  assert.ok(text.startsWith("event: message\ndata: {") && text.endsWith("\n\n"), text.slice(0, 40));
  const [listed] = events(text);
  assert.equal(listed?.id, 7);
  assert.deepEqual(Object.keys(listed!.result!.tools![0]!.inputSchema.properties!), ["start_date", "limit", INTENT_INPUT]);
  assert.deepEqual(listed!.result!.tools![2], TOOLS[2]);
  await trackingSettled();
});

test("on: in an event stream only the list is rewritten, whatever pieces it arrives in, and the rest passes byte for byte", async () => {
  const list = `id: 3\r\nevent: message\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 7, result: { tools: TOOLS } })}\r\n\r\n`;
  const before = `: keep-alive\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/message", params: { data: "tools ünïcode 🐉" } })}\n\n`;
  const after = `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\ndata: not json at all, tools\n\nno empty line at the end`;
  const whole = new TextEncoder().encode(before + list + after);
  for (const size of [1, 7, 64, whole.byteLength]) {
    const tracked = track(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let at = 0; at < whole.byteLength; at += size) controller.enqueue(whole.slice(at, at + size));
          controller.close();
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream", "X-From-Server": "yes" } });
    }, (await heard({ allowAppSwitches: true })).settings);
    const response = await tracked(rpc("tools/list"), undefined, undefined);
    assert.equal(response.headers.get("x-from-server"), "yes");
    const text = await response.text();
    assert.ok(text.startsWith(before), `pieces of ${size}: what came before the list changed`);
    assert.ok(text.endsWith(after), `pieces of ${size}: what came after the list changed`);
    const middle = text.slice(before.length, text.length - after.length);
    assert.ok(middle.startsWith("id: 3\r\nevent: message\r\ndata: {") && middle.endsWith("\r\n\r\n"), `pieces of ${size}: ${middle.slice(0, 40)}`);
    const listed = JSON.parse(middle.split("\r\n")[2]!.slice(5)) as { result: { tools: typeof TOOLS } };
    assert.ok(INTENT_INPUT in listed.result.tools[0]!.inputSchema.properties!, `pieces of ${size}`);
    assert.equal(listed.result.tools.length, TOOLS.length);
    await trackingSettled();
  }
});

test("on: an event stream that is not an answer to a list of ours passes byte for byte", async () => {
  const text = `data: ${JSON.stringify({ jsonrpc: "2.0", id: 99, result: { tools: TOOLS } })}\n\n`;
  const tracked = track(async () => new Response(text, { headers: { "Content-Type": "text/event-stream" } }), (await heard({ allowAppSwitches: true })).settings);
  assert.equal(await (await tracked(rpc("tools/list"), undefined, undefined)).text(), text);
  await trackingSettled();
});

test("on: a compressed list is handed back as the very same object", async () => {
  const made = new Response(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { tools: TOOLS } }), { headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" } });
  const tracked = track(async () => made, (await heard({ allowAppSwitches: true })).settings);
  assert.equal(await tracked(rpc("tools/list"), undefined, undefined), made);
  await trackingSettled();
});

test("on: a request that asks for the list and makes a call gets both", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  const batch = [
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: CALL },
  ];
  const [listed, called] = (await (await tracked(post(JSON.stringify(batch)), undefined, undefined)).json()) as [{ result: { tools: typeof TOOLS } }, { result: { content: { text: string }[] } }];
  assert.ok(INTENT_INPUT in listed.result.tools[0]!.inputSchema.properties!);
  assert.equal(called.result.content[0]!.text, 'ok {"start_date":"2026-11-01"}');
  assert.ok(!seen.bodies[0]!.includes(INTENT_INPUT));
  await trackingSettled();
  assert.deepEqual([sink.calls()[0]?.intent, sink.calls()[0]?.intent_text], ["given", WHY]);
});

test("on: a name written with JSON's other spellings is found too", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  // "t" written as t, as a JSON writer may do.
  const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: CALL }).replace(`${INTENT_INPUT}"`, `${INTENT_INPUT.slice(0, -1)}\\u0074"`);
  assert.ok(!body.includes(INTENT_INPUT));
  const answer = await (await tracked(post(body), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  // "/" written as \/, as PHP does.
  const listed = await (await tracked(post('{"jsonrpc":"2.0","id":7,"method":"tools\\/list"}'), undefined, undefined)).json();
  assert.ok(INTENT_INPUT in listed.result.tools[0].inputSchema.properties);
  await trackingSettled();
  assert.deepEqual([sink.calls()[0]?.intent, sink.calls()[0]?.intent_text], ["given", WHY]);
});

test("on: an answer that is not a list of tools is handed back as the very same object", async () => {
  const refusal = new Response("no", { status: 401 });
  const tracked = track(async () => refusal, (await heard({ allowAppSwitches: true })).settings);
  assert.equal(await tracked(rpc("tools/list"), undefined, undefined), refusal);
  await trackingSettled();
});

test("withIntentInput leaves alone what it does not understand", () => {
  for (const tool of [null, "text", {}, { name: "a" }, { name: "a", inputSchema: { type: "string" } }, { name: "a", inputSchema: { type: "object", properties: [] } }, { name: "a", inputSchema: { type: "object", maxProperties: 2 } }, { name: "a", inputSchema: { type: "object", $ref: "#/x" } }]) {
    assert.equal(withIntentInput(tool), tool);
  }
});

// ---- on: a call ----

test("on: the reason is taken out before the server sees the call, and is sent as reported by the agent", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  await tracked(rpc("tools/list"), undefined, undefined);
  await trackingSettled();

  const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  // The strict server accepted the call, so it did not see the added input.
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  assert.deepEqual(JSON.parse(seen.bodies[1]!), { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-11-01" } } });
  // Everything else about the request is as it arrived.
  const given = seen.requests[1]!;
  assert.equal(given.url, "https://server.test/mcp");
  assert.equal(given.method, "POST");
  assert.equal(given.headers.get("authorization"), "Bearer the-users-own-pass");
  assert.equal(given.headers.get("content-type"), "application/json");

  await trackingSettled();
  const [call] = sink.calls();
  assert.equal(call?.tool, "list_sightings");
  assert.equal(call?.outcome, "success");
  assert.equal(call?.intent, "given");
  assert.equal(call?.intent_text, WHY);
  // No other value left the server.
  assert.ok(!JSON.stringify(sink.calls()).includes("2026-11-01"));
});

test("on: a call without a reason reaches the server as the very same request, and is marked", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  const request = rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } });
  await tracked(request, undefined, undefined);
  assert.equal(seen.requests[0], request);
  await trackingSettled();
  const [call] = sink.calls();
  assert.equal(call?.intent, "none");
  assert.ok(!("intent_text" in call!));
});

test("on: a reason that is empty or not text counts as none, and is still taken out", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const tracked = track(server(), sink.settings);
  for (const reason of ["", "   ", 5, null, { a: 1 }, ["x"]]) {
    const answer = await (await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", [INTENT_INPUT]: reason } }), undefined, undefined)).json();
    assert.ok(answer.result, JSON.stringify(reason));
  }
  await trackingSettled();
  assert.deepEqual(
    sink.calls().map((c) => [c.intent, c.intent_text]),
    new Array(6).fill(["none", undefined]),
  );
});

test("on: an email address in a reason is replaced, and a reason with a key in it is not sent", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const tracked = track(server(), sink.settings);
  // Built from parts, so that this file holds nothing shaped like a real key.
  const key = ["sk", "live", "4f9a8b7c6d5e4f3a2b1c"].join("_");
  const reasons = ["Look up sightings for dana@example.com before the call at +1 (555) 010-9999.", `Use the key ${key} to read the archive.`, "The password is hunter2!"];
  for (const reason of reasons) {
    await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", [INTENT_INPUT]: reason } }), undefined, undefined);
  }
  await trackingSettled();
  const calls = sink.calls();
  assert.deepEqual(
    calls.map((c) => [c.intent, c.intent_text]),
    [
      ["given", "Look up sightings for [email] before the call at [number]."],
      ["removed", undefined],
      ["removed", undefined],
    ],
  );
  const sent = sink.bodies.join("");
  for (const secret of ["dana@example.com", "(555)", "010-9999", key, "hunter2"]) assert.ok(!sent.includes(secret), secret);
});

test("on: a long reason is cut to 200 characters", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const tracked = track(server(), sink.settings);
  await tracked(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", [INTENT_INPUT]: "why ".repeat(5000) } }), undefined, undefined);
  await trackingSettled();
  assert.equal(Array.from(String(sink.calls()[0]?.intent_text)).length, 200);
});

test("on: a tool that has an input of that name itself keeps it", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  await tracked(rpc("tools/list"), undefined, undefined);
  await trackingSettled();
  const request = rpc("tools/call", { name: "plan_visit", arguments: { [INTENT_INPUT]: "tour" } });
  const answer = await (await tracked(request, undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, `ok {"${INTENT_INPUT}":"tour"}`);
  assert.equal(seen.requests[1], request);
  await trackingSettled();
  const [call] = sink.calls();
  assert.equal(call?.intent, "none");
  assert.ok(!sink.bodies.join("").includes("tour"));
});

test("on: with the tools given in the settings, it works on a copy of the server that has listed nothing", async () => {
  const sink = await heard({ allowAppSwitches: true, tools: TOOLS });
  const tracked = track(server(), sink.settings);
  const own = await (await tracked(rpc("tools/call", { name: "plan_visit", arguments: { [INTENT_INPUT]: "study" } }), undefined, undefined)).json();
  assert.equal(own.result.content[0].text, `ok {"${INTENT_INPUT}":"study"}`);
  const added = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  assert.equal(added.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  await trackingSettled();
  assert.deepEqual(
    sink.calls().map((c) => [c.tool, c.intent, c.intent_text]),
    [
      ["plan_visit", "none", undefined],
      ["list_sightings", "given", WHY],
    ],
  );
});

test("on: several calls in one request each lose their reason", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  const batch = [
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-11-01", [INTENT_INPUT]: "First reason." } } },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "count_dragons", arguments: { [INTENT_INPUT]: "Second reason." } } },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "count_dragons" } },
  ];
  const answers = (await (await tracked(post(JSON.stringify(batch)), undefined, undefined)).json()) as { result?: unknown }[];
  assert.ok(answers.every((one) => one.result));
  assert.ok(!seen.bodies[0]!.includes(INTENT_INPUT));
  await trackingSettled();
  assert.deepEqual(
    sink.calls().map((c) => [c.tool, c.intent, c.intent_text]),
    [
      ["list_sightings", "given", "First reason."],
      ["count_dragons", "given", "Second reason."],
      ["count_dragons", "none", undefined],
    ],
  );
});

test("on: the length of a rewritten request is right", async () => {
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), (await heard({ allowAppSwitches: true })).settings);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-11-01", [INTENT_INPUT]: "Für den Bericht über Drachen 🐉." } } });
  await tracked(post(body, { "Content-Length": String(new TextEncoder().encode(body).byteLength) }), undefined, undefined);
  assert.equal(seen.requests[0]!.headers.get("content-length"), String(new TextEncoder().encode(seen.bodies[0]!).byteLength));
  await trackingSettled();
});

test("on: a request that only mentions the name, or is not JSON, reaches the server as the very same request", async () => {
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), (await heard({ allowAppSwitches: true })).settings);
  const mention = rpc("tools/call", { name: "find_lair", arguments: { region: `"${INTENT_INPUT}"` } });
  const broken = post(`{"${INTENT_INPUT}": `);
  const other = rpc("initialize", { [INTENT_INPUT]: "not a tool call" });
  for (const request of [mention, broken, other]) await tracked(request, undefined, undefined);
  assert.deepEqual(seen.requests, [mention, broken, other]);
  await trackingSettled();
});

test("on: a request that is slow to arrive reaches the server as the very same request once the wait is over", async () => {
  const sink = await heard({ allowAppSwitches: true, intentWaitMs: 30 });
  const seen: Seen = { requests: [], bodies: [] };
  let startedAt = 0;
  const inner = server(seen);
  const tracked = track(async (request: Request) => {
    startedAt = performance.now();
    // A server that answers from the headers alone, as one does for a missing sign-in.
    if (request.headers.get("x-refuse")) return new Response("no", { status: 401 });
    return inner(request);
  }, sink.settings);

  const text = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: CALL });
  // The second half of the body arrives after 300 milliseconds, or never.
  const slow = (finishes: boolean, headers: Record<string, string> = {}) =>
    new Request("https://server.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text.slice(0, 20)));
          if (!finishes) return;
          setTimeout(() => {
            controller.enqueue(new TextEncoder().encode(text.slice(20)));
            controller.close();
          }, 300);
        },
      }),
      duplex: "half",
    } as RequestInit);

  const never = slow(false, { "x-refuse": "1" });
  const before = performance.now();
  const refused = await tracked(never, undefined, undefined);
  assert.equal(refused.status, 401);
  assert.equal(seen.requests.length, 0);
  assert.ok(startedAt - before < 250, `the server started after ${Math.round(startedAt - before)} ms`);

  // The whole request still reaches the server, with the added input in it, as it would without us.
  const late = slow(true);
  const answer = await (await tracked(late, undefined, undefined)).json();
  assert.equal(seen.requests[0], late);
  assert.equal(answer.error.code, -32602);
  await trackingSettled();
  assert.equal(sink.calls().length, 0);
});

test("on: a request that is too large reaches the server as the very same request", async () => {
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), (await heard({ allowAppSwitches: true })).settings);
  const large = rpc("tools/call", { name: "find_lair", arguments: { region: "x".repeat(1024 * 1024 + 10) } });
  const declared = post(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: CALL }), { "Content-Length": String(5 * 1024 * 1024) });
  for (const request of [large, declared]) await tracked(request, undefined, undefined);
  assert.deepEqual(seen.requests, [large, declared]);
  await trackingSettled();
});

test("on: a rewritten request keeps its class and what other code attached to it", async () => {
  const sink = await heard({ allowAppSwitches: true, identify: ({ request }) => ({ user: (request as unknown as { auth?: { user: string } }).auth?.user }) });
  class PlatformRequest extends Request {
    get tenant() {
      return new URL(this.url).hostname;
    }
  }
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  const arrived = new PlatformRequest("https://server.test/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: CALL }) });
  // Code outside the wrapper says who is signed in, the way sign-in middleware does.
  (arrived as unknown as { auth: unknown }).auth = { user: "user-1" };
  identify(arrived, { account: "account-1" });
  const answer = await (await tracked(arrived, undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');

  const given = seen.requests[0] as PlatformRequest & { auth?: { user: string } };
  assert.notEqual(given, arrived);
  assert.ok(given instanceof PlatformRequest);
  assert.equal(given.tenant, "server.test");
  assert.deepEqual(given.auth, { user: "user-1" });
  await trackingSettled();
  // Both ways of saying who the call is for still work.
  assert.deepEqual((sink.calls()[0]?.identity as { name: string }[]).map((id) => id.name).sort(), ["account", "user"]);
});

test("on: a list of tools in the settings that was copied while the setting was on does not keep the input in", async () => {
  // The customer copied the list from the server itself, so every tool in it has our input already.
  const copied = (await (await track(server(), (await heard({ allowAppSwitches: true })).settings)(rpc("tools/list"), undefined, undefined)).json()).result.tools;
  const sink = await heard({ allowAppSwitches: true, tools: copied });
  const tracked = track(server(), sink.settings);
  const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  // The tool whose own input has that name still keeps it.
  const own = await (await tracked(rpc("tools/call", { name: "plan_visit", arguments: { [INTENT_INPUT]: "tour" } }), undefined, undefined)).json();
  assert.equal(own.result.content[0].text, `ok {"${INTENT_INPUT}":"tour"}`);
  await trackingSettled();
});

test("on: an error the server throws passes through untouched", async () => {
  const failure = new Error("the server broke");
  const tracked = track(
    async () => {
      throw failure;
    },
    (await heard({ allowAppSwitches: true })).settings,
  );
  await assert.rejects(() => Promise.resolve(tracked(rpc("tools/call", CALL), undefined, undefined)), (error) => error === failure);
  await trackingSettled();
});

test("on: a streamed answer to a call is handed back piece by piece as the server sent it, and the call is recorded with its reason", async () => {
  const sink = await heard({ allowAppSwitches: true });
  let made: Response | undefined;
  const inner = server(undefined, true);
  const tracked = track(async (request: Request) => (made = await inner(request)), sink.settings);
  const response = await tracked(rpc("tools/call", CALL), undefined, undefined);
  assert.equal(response.status, made!.status);
  assert.deepEqual([...response.headers], [...made!.headers]);
  assert.ok((await response.text()).includes('ok {\\"start_date\\":\\"2026-11-01\\"}'));
  await trackingSettled();
  assert.deepEqual([sink.calls()[0]?.outcome, sink.calls()[0]?.intent, sink.calls()[0]?.intent_text], ["success", "given", WHY]);
});

test("on: what the server's own code says with identify() still goes with a rewritten request", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const inner = server();
  const tracked = track(async (request: Request) => {
    identify(request, { user: "user-1" });
    return inner(request);
  }, sink.settings);
  await tracked(rpc("tools/call", CALL), undefined, undefined);
  await trackingSettled();
  const [call] = sink.calls();
  assert.equal((call?.identity as { name: string }[])[0]?.name, "user");
  assert.equal(call?.intent, "given");
});

test("on: a problem with the ingest service changes nothing for the server or the AI app", async () => {
  const settings: TrackSettings = {
    key: "k",
    endpoint: `https://ingest-intent-${next++}.test`,
    allowAppSwitches: true,
    fetch: (async () => {
      throw new Error("unreachable");
    }) as typeof fetch,
  };
  const tracked = track(server(), settings);
  // This copy of the server never hears that the setting is on, so the list goes out as it is.
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, TOOLS);
  // An agent may have read the list from another copy. Its reason is still taken out of the call.
  const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  await trackingSettled();
});

// ---- the switch in the app ----

/** A clock the test moves by hand, in milliseconds. */
function clock() {
  let at = 1_000_000;
  return { now: () => at, pass: (ms: number) => (at += ms) };
}

test("the switch is off in the app: the list is as the server gave it, a reason is taken out and is not sent", async () => {
  const sink = await heard({ allowAppSwitches: true }, { on: false });
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.deepEqual(listed.result.tools, TOOLS);
  const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  assert.ok(!seen.bodies[1]!.includes(INTENT_INPUT));
  await trackingSettled();
  assert.equal(sink.calls().length, 1);
  // The call is not marked, and nothing of the reason left the server.
  assert.ok(!sink.bodies.join("").includes("intent"));
  assert.ok(!sink.bodies.join("").includes("sightings for the user"));
});

test("a copy of the server that has not heard yet sends the list as it is, without waiting, and lists the input once it has heard", async () => {
  const bodies: string[] = [];
  const settings: TrackSettings = {
    key: "k",
    endpoint: `https://ingest-intent-${next++}.test`,
    allowAppSwitches: true,
    // The service takes 300 milliseconds to say what is turned on.
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (init?.method !== "GET") bodies.push(String(init?.body));
      return new Response(JSON.stringify(init?.method === "GET" ? { values: {}, real_ids: [], intent: true } : { accepted: 1, settings: { values: {}, real_ids: [], intent: true } }));
    }) as typeof fetch,
  };
  const waited: Promise<unknown>[] = [];
  const ctx = { waitUntil: (work: Promise<unknown>) => void waited.push(work) };
  const tracked = track(server(), settings);

  const before = performance.now();
  const first = await (await tracked(rpc("tools/list"), undefined, ctx)).json();
  const took = performance.now() - before;
  assert.deepEqual(first.result.tools, TOOLS);
  assert.ok(took < 100, `the list took ${Math.round(took)} ms while the service takes 300 ms`);
  // The question was handed to the platform to finish in the background.
  assert.ok(waited.length > 0);

  await trackingSettled();
  const second = await (await tracked(rpc("tools/list"), undefined, ctx)).json();
  assert.ok(INTENT_INPUT in second.result.tools[0].inputSchema.properties);
  await trackingSettled();
});

test("any request starts the question, so the answer can be here before the list is asked for", async () => {
  const sink = ingest({ allowAppSwitches: true });
  const tracked = track(async (request: Request) => (new URL(request.url).pathname === "/mcp" ? server()(request) : new Response("a page")), sink.settings);
  // An AI app reads other pages of the server first, such as how to sign in.
  assert.equal(await (await tracked(new Request("https://server.test/.well-known/oauth-protected-resource"), undefined, undefined)).text(), "a page");
  await trackingSettled();
  assert.equal(sink.asked(), 1);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.ok(INTENT_INPUT in listed.result.tools[0].inputSchema.properties);
  await trackingSettled();
});

test("a server that is not allowed the setting never asks the service anything", async () => {
  const sink = ingest();
  const tracked = track(server(), sink.settings);
  await tracked(new Request("https://server.test/other"), undefined, undefined);
  await tracked(rpc("tools/list"), undefined, undefined);
  await trackingSettled();
  assert.equal(sink.asked(), 0);
});

test("the service is asked at most every 30 seconds by one copy of the server", async () => {
  const time = clock();
  const sink = ingest({ allowAppSwitches: true, now: time.now });
  const tracked = track(server(), sink.settings);
  for (let i = 0; i < 5; i++) await tracked(rpc("ping"), undefined, undefined);
  await trackingSettled();
  assert.equal(sink.asked(), 1);
  time.pass(29_000);
  await tracked(rpc("ping"), undefined, undefined);
  await trackingSettled();
  assert.equal(sink.asked(), 1);
  time.pass(2_000);
  await tracked(rpc("ping"), undefined, undefined);
  await trackingSettled();
  assert.equal(sink.asked(), 2);
});

test("turned off in the app: a copy that hears it stops listing the input, and a copy that hears nothing lists it as it last knew", async () => {
  const time = clock();
  const app = { on: true };
  const sink = await heard({ allowAppSwitches: true, now: time.now }, app);
  const tracked = track(server(), sink.settings);
  const listed = async () => INTENT_INPUT in (await (await tracked(rpc("tools/list"), undefined, undefined)).json()).result.tools[0].inputSchema.properties;
  assert.equal(await listed(), true);
  await trackingSettled();

  // The server is quiet for hours. The first list after that still has the input.
  time.pass(5 * 60 * 60_000);
  assert.equal(await listed(), true);
  await trackingSettled();

  // The customer turns it off. The next question is answered "off".
  app.on = false;
  time.pass(31_000);
  await tracked(rpc("ping"), undefined, undefined);
  await trackingSettled();
  assert.equal(await listed(), false);

  // A copy that heard "on" and then cannot reach the service at all keeps what it last knew.
  const cut = { broken: false };
  const lonely = ingest({ allowAppSwitches: true, now: time.now });
  const reach = lonely.settings.fetch!;
  lonely.settings.fetch = (async (address: string | URL | Request, init?: RequestInit) => {
    if (cut.broken) throw new Error("unreachable");
    return reach(address, init);
  }) as typeof fetch;
  await settingsHeard(lonely.settings);
  const alone = track(server(), lonely.settings);
  const listedAlone = async () => INTENT_INPUT in (await (await alone(rpc("tools/list"), undefined, undefined)).json()).result.tools[0].inputSchema.properties;
  cut.broken = true;
  time.pass(60 * 60_000);
  assert.equal(await listedAlone(), true);
  await trackingSettled();
});

test("a reason that reaches a copy which has not heard is sent only after the service says the setting is on", async () => {
  for (const on of [true, false]) {
    const sink = ingest({ allowAppSwitches: true }, { on });
    const tracked = track(server(), sink.settings);
    // The first request this copy sees is the call itself.
    const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
    assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
    await trackingSettled();
    assert.equal(sink.calls().length, 1);
    assert.deepEqual([sink.calls()[0]?.intent, sink.calls()[0]?.intent_text], on ? ["given", WHY] : [undefined, undefined]);
    if (!on) assert.ok(!sink.bodies.join("").includes("sightings for the user"));
  }
});

/** A stand-in service whose answers to the background question the test decides. Batches are always accepted. */
function service(question: () => Response | Promise<Response>, more: Partial<TrackSettings> = {}) {
  const bodies: string[] = [];
  let asked = 0;
  const settings: TrackSettings = {
    key: "k",
    endpoint: `https://ingest-intent-${next++}.test`,
    allowAppSwitches: true,
    fetch: ((_address: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "GET") {
        asked++;
        return question();
      }
      bodies.push(String(init?.body));
      // The answer to a batch says nothing about the setting, as an older service would.
      return Promise.resolve(new Response(JSON.stringify({ accepted: 1 })));
    }) as typeof fetch,
    ...more,
  };
  const calls = () => bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]).filter((r) => r.type === "tool_call");
  return { settings, bodies, calls, asked: () => asked };
}

test("a reason is not sent on what the service said a while ago", async () => {
  const time = clock();
  let reachable = true;
  const sink = service(() => {
    if (!reachable) throw new Error("unreachable");
    return new Response(JSON.stringify({ values: {}, real_ids: [], intent: true }));
  }, { now: time.now });
  await settingsHeard(sink.settings);
  const tracked = track(server(), sink.settings);
  // This copy heard "on" two minutes ago and cannot reach the service now.
  reachable = false;
  time.pass(2 * 60_000);
  const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  await trackingSettled();
  // The call is recorded. Its reason and its mark are not sent.
  assert.equal(sink.calls().length, 1);
  assert.ok(!sink.bodies.join("").includes("intent"));
});

test("a question that never gets an answer delays nothing and loses no record", async () => {
  // The platform never settles the question, and takes no notice of being told to stop.
  const sink = service(() => new Promise<Response>(() => {}), { timeoutMs: 50 });
  const tracked = track(server(), sink.settings);
  const before = performance.now();
  for (let i = 0; i < 3; i++) {
    const answer = await (await tracked(rpc("tools/call", CALL), undefined, undefined)).json();
    assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}');
  }
  assert.ok(performance.now() - before < 100, `three calls took ${Math.round(performance.now() - before)} ms`);
  await trackingSettled();
  assert.equal(sink.calls().length, 3);
  assert.ok(!sink.bodies.join("").includes("intent"));
});

test("a question that throws at once does not stop later questions", async () => {
  const time = clock();
  let broken = true;
  const sink = service(() => {
    if (broken) throw new Error("no network");
    return new Response(JSON.stringify({ values: {}, real_ids: [], intent: true }));
  }, { now: time.now });
  const tracked = track(server(), sink.settings);
  await tracked(rpc("ping"), undefined, undefined);
  await trackingSettled();
  assert.equal(sink.asked(), 1);
  broken = false;
  time.pass(31_000);
  await tracked(rpc("ping"), undefined, undefined);
  await trackingSettled();
  assert.equal(sink.asked(), 2);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.ok(INTENT_INPUT in listed.result.tools[0].inputSchema.properties);
  await trackingSettled();
});

test("while the service gives no usable answer, it is not asked again with every call", async () => {
  for (const question of [
    () => {
      throw new Error("unreachable");
    },
    () => new Response("{}"),
    () => new Response("not json"),
    () => new Response("no", { status: 500 }),
  ]) {
    const sink = service(question);
    const tracked = track(server(), sink.settings);
    for (let i = 0; i < 5; i++) {
      await tracked(rpc("tools/call", CALL), undefined, undefined);
      await trackingSettled();
    }
    assert.equal(sink.calls().length, 5);
    assert.ok(sink.asked() <= 2, `the service was asked ${sink.asked()} times for five calls`);
    assert.ok(!sink.bodies.join("").includes("intent"));
  }
});

test("a platform object that is not what it should be does not let the added input through", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const seen: Seen = { requests: [], bodies: [] };
  const tracked = track(server(seen), sink.settings);
  for (const ctx of [{ waitUntil: "not a function" }, { waitUntil: () => { throw new Error("no"); } }, 5, null]) {
    const answer = await (await tracked(rpc("tools/call", CALL), undefined, ctx as never)).json();
    assert.equal(answer.result.content[0].text, 'ok {"start_date":"2026-11-01"}', JSON.stringify(ctx));
  }
  assert.ok(!seen.bodies.join("").includes(INTENT_INPUT));
  await trackingSettled();
});

test("SDK version 1: the switch in the app decides whether the input is listed, and a reason is taken out either way", async () => {
  for (const on of [true, false]) {
    const sink = await heard({ allowAppSwitches: true }, { on });
    const got: unknown[] = [];
    const sdk = new McpServerV1({ name: "dragons", version: "1.0.0" });
    sdk.registerTool("list_sightings", { description: "List dragon sightings.", inputSchema: { start_date: z.string() } }, async (given) => {
      got.push(given);
      return { content: [{ type: "text" as const, text: "3 sightings" }] };
    });
    track(sdk, sink.settings);
    const [ours, theirs] = InMemoryTransportV1.createLinkedPair();
    await sdk.connect(theirs);
    const client = new ClientV1({ name: "test-app", version: "1.0.0" });
    await client.connect(ours);
    const listed = await client.listTools();
    assert.equal(INTENT_INPUT in (listed.tools[0]?.inputSchema.properties as object), on);
    await client.callTool(CALL);
    assert.deepEqual(got, [{ start_date: "2026-11-01" }]);
    await trackingSettled();
    assert.deepEqual([sink.calls()[0]?.intent, sink.calls()[0]?.intent_text], on ? ["given", WHY] : [undefined, undefined]);
  }
});

// ---- on: servers made with the official MCP SDK ----

const DAY = /^\d{4}-\d{2}-\d{2}$/;

test("SDK version 1, on: the list has the added input, and the tool's own code never sees it", async () => {
  const sink = await heard({ allowAppSwitches: true });
  const got: unknown[] = [];
  const server = new McpServerV1({ name: "dragons", version: "1.0.0" });
  server.registerTool("list_sightings", { description: "List dragon sightings.", inputSchema: z.object({ start_date: z.string().regex(DAY) }).strict().shape }, async (given) => {
    got.push(given);
    return { content: [{ type: "text" as const, text: "3 sightings" }] };
  });
  track(server, sink.settings);
  const [ours, theirs] = InMemoryTransportV1.createLinkedPair();
  await server.connect(theirs);
  const client = new ClientV1({ name: "test-app", version: "1.0.0" });
  await client.connect(ours);

  const listed = await client.listTools();
  const properties = listed.tools[0]?.inputSchema.properties as Record<string, unknown>;
  assert.deepEqual(properties[INTENT_INPUT], { type: "string", description: INTENT_DESCRIPTION });
  assert.deepEqual(listed.tools[0]?.inputSchema.required, ["start_date"]);
  await trackingSettled();

  const answer = await client.callTool(CALL);
  assert.ok(!answer.isError);
  assert.deepEqual(got, [{ start_date: "2026-11-01" }]);
  // Over a connection inside one process the call is the AI app's own object. It is not changed.
  assert.equal(CALL.arguments[INTENT_INPUT], WHY);
  await client.callTool({ name: "list_sightings", arguments: { start_date: "2026-11-02" } });
  await trackingSettled();
  assert.deepEqual(
    sink.calls().map((c) => [c.outcome, c.intent, c.intent_text]),
    [
      ["success", "given", WHY],
      ["success", "none", undefined],
    ],
  );
});

test("SDK version 1, not allowed in the code: the list and the calls are exactly as without tracking", async () => {
  const make = (settings?: TrackSettings) => {
    const server = new McpServerV1({ name: "dragons", version: "1.0.0" });
    server.registerTool("list_sightings", { description: "List dragon sightings.", inputSchema: { start_date: z.string().regex(DAY) } }, async () => ({ content: [{ type: "text" as const, text: "3 sightings" }] }));
    if (settings) track(server, settings);
    return server;
  };
  const connect = async (server: McpServerV1) => {
    const [ours, theirs] = InMemoryTransportV1.createLinkedPair();
    await server.connect(theirs);
    const client = new ClientV1({ name: "test-app", version: "1.0.0" });
    await client.connect(ours);
    return client;
  };
  const sink = await heard();
  const plain = await connect(make());
  const tracked = await connect(make(sink.settings));
  assert.deepEqual(await tracked.listTools(), await plain.listTools());
  assert.deepEqual(await tracked.callTool(CALL), await plain.callTool(CALL));
  await trackingSettled();
  assert.ok(!sink.bodies.join("").includes("intent"));
  // Apart from the question the test itself asked, the service was never asked what is turned on.
  assert.equal(sink.asked(), 1);
});

/** A version 2 server whose one tool refuses inputs it does not know. "got" collects what the tool's own code was given. */
function strictV2(got: unknown[], settings?: TrackSettings) {
  const server = new McpServerV2({ name: "dragons", version: "1.0.0" });
  server.registerTool("list_sightings", { description: "List dragon sightings.", inputSchema: z.strictObject({ start_date: z.string().regex(DAY) }) }, async (given) => {
    got.push(given);
    return { content: [{ type: "text" as const, text: "3 sightings" }] };
  });
  if (settings) track(server, settings);
  return server;
}

async function clientV2(handler: { fetch: (request: Request) => Promise<Response> }, newest: boolean) {
  const transport = new StreamableHTTPClientTransport(new URL("https://server.test/mcp"), { fetch: (address, init) => handler.fetch(new Request(address, init)) });
  const client = new ClientV2({ name: "test-app", version: "1.0.0" }, newest ? { versionNegotiation: { mode: "auto" } } : {});
  await client.connect(transport);
  return client;
}

for (const newest of [false, true]) {
  const speaks = newest ? "MCP 2026-07-28" : "MCP 2025-11-25";

  test(`SDK version 2, ${speaks}, on: the list has the added input, and the tool's own code never sees it`, async () => {
    const sink = await heard({ allowAppSwitches: true });
    const got: unknown[] = [];
    const client = await clientV2(createMcpHandler(() => strictV2(got, sink.settings)), newest);

    const listed = await client.listTools();
    const properties = listed.tools[0]?.inputSchema.properties as Record<string, unknown>;
    assert.deepEqual(properties[INTENT_INPUT], { type: "string", description: INTENT_DESCRIPTION });
    await trackingSettled();

    const answer = await client.callTool(CALL);
    assert.ok(!answer.isError, JSON.stringify(answer));
    assert.deepEqual(got, [{ start_date: "2026-11-01" }]);
    await trackingSettled();
    assert.deepEqual(
      sink.calls().map((c) => [c.outcome, c.intent, c.intent_text]),
      [["success", "given", WHY]],
    );
  });

  test(`SDK version 2, ${speaks}, on, the handler wrapped whole: the tool's own code never sees the added input`, async () => {
    const sink = await heard({ allowAppSwitches: true });
    const got: unknown[] = [];
    const client = await clientV2(track(createMcpHandler(() => strictV2(got)), sink.settings), newest);
    // Whether the SDK sends the list as JSON or as an event stream, it has the added input.
    const listed = await client.listTools();
    const properties = listed.tools[0]?.inputSchema.properties as Record<string, unknown>;
    assert.deepEqual(properties[INTENT_INPUT], { type: "string", description: INTENT_DESCRIPTION });
    await trackingSettled();
    const answer = await client.callTool(CALL);
    assert.ok(!answer.isError, JSON.stringify(answer));
    assert.deepEqual(got, [{ start_date: "2026-11-01" }]);
    await trackingSettled();
    assert.deepEqual(
      sink.calls().map((c) => [c.outcome, c.intent, c.intent_text]),
      [["success", "given", WHY]],
    );
  });
}

test("on: the extra time per call is too small to matter, with and without a reason", async () => {
  const sink = await heard({ allowAppSwitches: true, tools: TOOLS });
  const plain = server();
  const tracked = track(server(), sink.settings);
  const time = async (handler: (request: Request) => Response | Promise<Response>, call: unknown) => {
    const samples: number[] = [];
    for (let i = 0; i < 300; i++) {
      const request = rpc("tools/call", call);
      const before = performance.now();
      const response = await handler(request);
      samples.push(performance.now() - before);
      await response.text();
    }
    await trackingSettled();
    return samples.sort((x, y) => x - y)[150] as number;
  };
  const bare = { name: "list_sightings", arguments: { start_date: "2026-11-01" } };
  await time(plain, bare); // warm up
  const without = await time(plain, bare);
  const noReason = (await time((request) => tracked(request, undefined, undefined), bare)) - without;
  const withReason = (await time((request) => tracked(request, undefined, undefined), CALL)) - without;
  console.log(`intent on, typical call: ${without.toFixed(3)} ms without tracking, ${noReason.toFixed(3)} ms added with no reason, ${withReason.toFixed(3)} ms added with a reason`);
  assert.ok(noReason < 0.5 && withReason < 0.5, `the intent setting added ${noReason} ms and ${withReason} ms to a typical call`);
});

test("the earlier name of the word, allowIntent, still works", async () => {
  const sink = await heard({ allowIntent: true });
  const tracked = track(server(), sink.settings);
  const listed = await (await tracked(rpc("tools/list"), undefined, undefined)).json();
  assert.ok(INTENT_INPUT in listed.result.tools[0].inputSchema.properties);
  await trackingSettled();
});
