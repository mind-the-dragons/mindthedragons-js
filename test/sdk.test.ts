// The one-line install on servers made with the official MCP SDK for TypeScript.
// These tests run the real SDK packages, version 1 and version 2, with their own clients.

import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport as InMemoryTransportV1 } from "@modelcontextprotocol/sdk/inMemory.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { McpServer as McpServerV2, createMcpHandler } from "@modelcontextprotocol/server";
import { Client as ClientV2, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { track, trackingSettled, type TrackSettings } from "../src/track.ts";

/** A stand-in ingest service. Each test gets its own address, so each gets its own recorder. */
let next = 0;
function ingest(slowMs = 0) {
  const bodies: string[] = [];
  const settings = {
    key: "k",
    endpoint: `https://ingest-sdk-${next++}.test`,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs));
      bodies.push(String(init?.body));
      return new Response("{}");
    }) as typeof fetch,
  };
  const calls = () => bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]).filter((r) => r.type === "tool_call");
  return { settings, bodies, calls };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const SIGHTINGS = "List dragon sightings from a start date on.";

async function listSightings({ start_date }: { start_date: string }) {
  if (start_date === "2026-02-30") throw new Error("The archive is closed: PRIVATE-ERROR-DETAIL");
  return { content: [{ type: "text" as const, text: "3 sightings" }] };
}

/** A version 1 server. With settings it gets the one line. Its own code is the same either way. */
function serverV1(settings?: TrackSettings) {
  const server = new McpServerV1({ name: "dragons", version: "1.0.0" });
  server.registerTool(
    "list_sightings",
    { description: SIGHTINGS, inputSchema: { start_date: z.string().regex(DAY), limit: z.number().int().min(1).max(50).optional() } },
    listSightings,
  );
  if (settings) track(server, settings); // the one line
  return server;
}

/** A version 2 server. */
function serverV2(settings?: TrackSettings) {
  const server = new McpServerV2({ name: "dragons", version: "1.0.0" });
  server.registerTool(
    "list_sightings",
    { description: SIGHTINGS, inputSchema: z.object({ start_date: z.string().regex(DAY), limit: z.number().int().min(1).max(50).optional() }) },
    listSightings,
  );
  if (settings) track(server, settings); // the one line
  return server;
}

async function clientV1(server: McpServerV1, name = "test-app") {
  const [ours, theirs] = InMemoryTransportV1.createLinkedPair();
  await server.connect(theirs);
  const client = new ClientV1({ name, version: "1.0.0" });
  await client.connect(ours);
  return client;
}

/** A version 2 client that talks to a handler in this process, with no network. */
async function clientV2(handler: { fetch: (request: Request) => Promise<Response> }, name = "test-app", newest = false) {
  const transport = new StreamableHTTPClientTransport(new URL("https://server.test/mcp"), {
    fetch: (address, init) => handler.fetch(new Request(address, init)),
  });
  // By default the client speaks MCP 2025-11-25. With "auto" it asks the server first and uses MCP 2026-07-28.
  const client = new ClientV2({ name, version: "1.0.0" }, newest ? { versionNegotiation: { mode: "auto" } } : {});
  await client.connect(transport);
  return client;
}

const GOOD = { name: "list_sightings", arguments: { start_date: "2026-11-01" } };
const BAD = { name: "list_sightings", arguments: { start_date: "11/01/2026", limit: 500 } };
const FAILS = { name: "list_sightings", arguments: { start_date: "2026-02-30" } };

test("SDK version 1: one line records a success, a rejected call with its inputs, and a failure", async () => {
  const sink = ingest();
  const client = await clientV1(serverV1(sink.settings), "Dragon Desktop");
  await client.listTools();
  await trackingSettled();

  await client.callTool(GOOD);
  await client.callTool(BAD);
  await client.callTool(FAILS);
  await trackingSettled();

  const calls = sink.calls();
  assert.deepEqual(
    calls.map((c) => [c.tool, c.outcome]),
    [
      ["list_sightings", "success"],
      ["list_sightings", "invalid_arguments"],
      ["list_sightings", "error"],
    ],
  );
  assert.deepEqual(calls[1]?.invalid_inputs, [
    { name: "start_date", reason: "wrong_format" },
    { name: "limit", reason: "out_of_range" },
  ]);
  // Over a connection with no HTTP headers, the app's name comes from its "initialize".
  assert.equal(calls[0]?.client, "Dragon Desktop");
  assert.equal(typeof calls[0]?.duration_ms, "number");
});

test("SDK version 1: the AI app gets exactly the answers it gets without tracking", async () => {
  const plain = await clientV1(serverV1());
  const tracked = await clientV1(serverV1(ingest().settings));
  assert.deepEqual(await tracked.listTools(), await plain.listTools());
  for (const call of [GOOD, BAD, FAILS, { name: "no_such_tool", arguments: {} }]) {
    assert.deepEqual(await tracked.callTool(call), await plain.callTool(call));
  }
  await trackingSettled();
});

test("SDK version 1: no value is ever sent, and a call to a tool the server does not have is left out", async () => {
  const sink = ingest();
  const client = await clientV1(serverV1(sink.settings));
  await client.listTools();
  await trackingSettled();
  await client.callTool({ name: "list_sightings", arguments: { start_date: "NEVER-SEND-THIS-VALUE-12345", secret_note: "also private" } });
  await client.callTool(FAILS);
  await client.callTool({ name: "PRIVATE-TOOL-NAME-AN-AGENT-MADE-UP", arguments: {} });
  await trackingSettled();

  const sent = sink.bodies.join("");
  for (const never of ["NEVER-SEND", "secret_note", "also private", "3 sightings", "PRIVATE-ERROR-DETAIL", "PRIVATE-TOOL-NAME"]) {
    assert.ok(!sent.includes(never), `"${never}" was sent`);
  }
  assert.deepEqual(
    sink.calls().map((c) => c.outcome),
    ["invalid_arguments", "error"],
  );
});

test("SDK version 1 over HTTP, a fresh server for each request: two headers say which AI app made the call", async () => {
  const sink = ingest();
  const handle = async (request: Request) => {
    const server = serverV1(sink.settings);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  };
  const post = (method: string, params: unknown) =>
    handle(
      new Request("https://server.test/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "User-Agent": "Claude-User",
          "X-Anthropic-Client": "claude-ai",
          Authorization: "Bearer the-users-own-pass",
          Cookie: "session=private-cookie",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );

  assert.equal((await post("tools/list", {})).status, 200);
  await trackingSettled();
  const answer = (await (await post("tools/call", BAD)).json()) as { result: { isError: boolean } };
  assert.equal(answer.result.isError, true);
  await trackingSettled();

  const [call] = sink.calls();
  assert.equal(call?.outcome, "invalid_arguments");
  assert.equal(call?.user_agent, "Claude-User");
  assert.equal(call?.vendor_client, "claude-ai");
  const sent = sink.bodies.join("");
  for (const never of ["the-users-own-pass", "private-cookie", "11/01/2026"]) {
    assert.ok(!sent.includes(never), `"${never}" was sent`);
  }
});

test("SDK version 2: the same one line, inside the function that makes a server for each request", async () => {
  const sink = ingest();
  const client = await clientV2(createMcpHandler(() => serverV2(sink.settings)), "Dragon Desktop", true);
  assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
  await client.listTools();
  await trackingSettled();

  const good = await client.callTool(GOOD);
  assert.deepEqual(good.content, [{ type: "text", text: "3 sightings" }]);
  await client.callTool(BAD).catch(() => {});
  await client.callTool(FAILS).catch(() => {});
  await trackingSettled();

  const calls = sink.calls();
  assert.deepEqual(
    calls.map((c) => [c.tool, c.outcome]),
    [
      ["list_sightings", "success"],
      ["list_sightings", "invalid_arguments"],
      ["list_sightings", "error"],
    ],
  );
  assert.deepEqual(calls[1]?.invalid_inputs, [
    { name: "start_date", reason: "wrong_format" },
    { name: "limit", reason: "out_of_range" },
  ]);
  assert.equal(calls[0]?.client, "Dragon Desktop");
  const sent = sink.bodies.join("");
  for (const never of ["11/01/2026", "3 sightings", "PRIVATE-ERROR-DETAIL"]) {
    assert.ok(!sent.includes(never), `"${never}" was sent`);
  }
});

test("SDK version 2, an AI app that speaks the older MCP 2025-11-25: calls are recorded the same way", async () => {
  const sink = ingest();
  const client = await clientV2(createMcpHandler(() => serverV2(sink.settings)), "Dragon Desktop");
  assert.equal(client.getNegotiatedProtocolVersion(), "2025-11-25");
  await client.listTools();
  await trackingSettled();
  await client.callTool(GOOD);
  await client.callTool(BAD).catch(() => {});
  await trackingSettled();

  const calls = sink.calls();
  assert.deepEqual(
    calls.map((c) => c.outcome),
    ["success", "invalid_arguments"],
  );
  // Each request gets a fresh server here, and this MCP version says the app's name only in its
  // first request. The call itself does not carry it, so there is no name to record.
  assert.equal(calls[0]?.client, undefined);
});

test("SDK version 2: the handler it makes can also be wrapped whole, like any request handler", async () => {
  const sink = ingest();
  const client = await clientV2(track(createMcpHandler(() => serverV2()), sink.settings));
  await client.listTools();
  await trackingSettled();
  await client.callTool(GOOD);
  await trackingSettled();
  assert.deepEqual(
    sink.calls().map((c) => [c.tool, c.outcome]),
    [["list_sightings", "success"]],
  );
});

test("SDK: a slow or broken ingest service never makes a tool call wait or fail", async () => {
  const slow = ingest(400);
  const client = await clientV1(serverV1(slow.settings));
  const started = performance.now();
  await client.callTool(GOOD);
  assert.ok(performance.now() - started < 200, "the call waited for the ingest service");

  const broken = {
    key: "k",
    endpoint: "https://ingest-sdk-broken.test",
    timeoutMs: 50,
    fetch: (async () => {
      throw new Error("the ingest service is down");
    }) as typeof fetch,
  };
  const other = await clientV1(serverV1(broken));
  const result = await other.callTool(GOOD);
  assert.deepEqual(result.content, [{ type: "text", text: "3 sightings" }]);
  await trackingSettled();
});

test("SDK: with no key the server is not touched, and the one line twice records each call once", async () => {
  const off = new McpServerV1({ name: "dragons", version: "1.0.0" });
  track(off, { key: undefined, endpoint: "https://ingest-sdk-off.test" });
  assert.equal(Object.hasOwn(off, "connect"), false);
  assert.equal(Object.hasOwn(off.server, "connect"), false);

  const sink = ingest();
  const server = serverV1(sink.settings);
  assert.equal(track(server, sink.settings), server);
  // Connecting the low-level server directly is watched as well.
  const [ours, theirs] = InMemoryTransportV1.createLinkedPair();
  await server.server.connect(theirs);
  const client = new ClientV1({ name: "test-app", version: "1.0.0" });
  await client.connect(ours);
  await client.callTool(GOOD);
  await trackingSettled();
  assert.equal(sink.calls().length, 1);
});

test("SDK version 1 with sessions: a request the server refuses as a whole is not recorded, either way of tracking", async () => {
  // The real SDK answers a call that names no session with 400, one that names a session it does
  // not know with 404, and a call sent with no id (a notification) with 202. No tool runs.
  for (const way of ["the server is tracked", "the request handler is wrapped"]) {
    const sink = ingest();
    const server = serverV1(way === "the server is tracked" ? sink.settings : undefined);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => "session-1", enableJsonResponse: true });
    await server.connect(transport);
    const plain = (request: Request) => transport.handleRequest(request);
    const handle = way === "the server is tracked" ? plain : track(plain, sink.settings);
    const post = async (message: Record<string, unknown>, session?: string) => {
      const response = await handle(
        new Request("https://server.test/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(session ? { "Mcp-Session-Id": session } : {}) },
          body: JSON.stringify({ jsonrpc: "2.0", ...message }),
        }),
        undefined,
        undefined,
      );
      const text = await response.text();
      await trackingSettled();
      return { status: response.status, text };
    };
    const call = { method: "tools/call", params: GOOD };

    // Before anyone has connected.
    const early = await post({ id: 1, ...call });
    assert.equal(early.status, 400, way);
    assert.ok(early.text.includes('"id":null'), early.text);

    const opened = await post({ id: 2, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test-app", version: "1.0.0" } } });
    assert.equal(opened.status, 200, opened.text);
    assert.equal((await post({ method: "notifications/initialized" }, "session-1")).status, 202);

    assert.equal((await post({ id: 3, ...call })).status, 400, way);
    assert.equal((await post({ id: 4, ...call }, "not-a-session")).status, 404, way);
    assert.equal((await post(call, "session-1")).status, 202, way);
    assert.equal(sink.calls().length, 0, `${way}: ${JSON.stringify(sink.calls())}`);

    // A call inside the session is a call.
    assert.equal((await post({ id: 5, ...call }, "session-1")).status, 200, way);
    assert.deepEqual(
      sink.calls().map((c) => [c.tool, c.outcome]),
      [["list_sightings", "success"]],
      way,
    );
  }
});
