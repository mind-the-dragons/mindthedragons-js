// The server's introduction ("instructions"). While "intent" or "likes" is on, our
// sentences that ask for those inputs follow the server's own opening, and its own text stays as it is.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpServer as McpServerV2, createMcpHandler } from "@modelcontextprotocol/server";
import { Client as ClientV2, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { introductionText, openingEnd, LIKE_DESCRIPTION, MISSING_TOOL, settingsHeard, track, trackingSettled, type TrackSettings } from "../src/track.ts";
import words from "./cases/introduction-cases.json" with { type: "json" };

const OWN = "Dragons lists sightings. Call list_sightings first.";
type Body = Record<string, unknown>;
const OFF = { intent: false, like: false, missing: false, feedback: false };
const ALL = { intent: true, like: true, missing: true, feedback: true };
const INTRODUCTION_ALL = introductionText(ALL)!;

/** A server with no tracking code in it. It answers as JSON or as an event stream. */
function server(introduction: unknown = OWN, stream = false, capabilities: Body = { tools: {} }) {
  return async (request: Request): Promise<Response> => {
    const message = JSON.parse(await request.text()) as { id: number; method: string };
    const result = message.method === "tools/list" ? { tools: [] } : message.method === "tools/call" ? { content: [{ type: "text", text: OWN }] } : { protocolVersion: "2025-11-25", capabilities, serverInfo: { name: "dragons", version: "1" }, ...(introduction === null ? {} : { instructions: introduction }) };
    const answer = JSON.stringify({ jsonrpc: "2.0", id: message.id, result });
    return stream ? new Response(`event: message\ndata: ${answer}\n\n`, { headers: { "Content-Type": "text/event-stream" } }) : new Response(answer, { headers: { "Content-Type": "application/json" } });
  };
}

function rpc(method: string) {
  return new Request("https://server.test/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) });
}

let next = 0;
async function settingsFor(on: Partial<typeof ALL>, more: Partial<TrackSettings> = { allowAppSwitches: true }) {
  const sent: string[] = [];
  const settings: TrackSettings = {
    key: "k",
    endpoint: `https://ingest-introduction-${next++}.test`,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      const said = { values: {}, real_ids: [], intent: false, missing: false, feedback: false, model: false, like: false, ...on };
      if (init?.method === "GET") return new Response(JSON.stringify(said));
      sent.push(String(init?.body));
      return new Response(JSON.stringify({ accepted: 1, settings: said }));
    }) as typeof fetch,
    ...more,
  };
  await settingsHeard(settings);
  return { settings, sent };
}

async function introduced(handler: (request: Request) => Promise<Response>, settings: TrackSettings, method = "initialize"): Promise<unknown> {
  const text = await (await track(handler, settings)(rpc(method), undefined, undefined)).text();
  const data = text.startsWith("event:") ? text.split("\n").find((line) => line.startsWith("data: "))!.slice(6) : text;
  return (JSON.parse(data) as { result: Body }).result.instructions;
}

test("each switch adds its own sentences after the server's own, for both requests, as JSON and as an event stream", async () => {
  const cases = [ALL, { intent: true }, { like: true }, { missing: true }, { feedback: true }, { intent: true, like: true }].map((on) => ({ on, text: introductionText({ ...OFF, ...on })! }));
  for (const { on, text } of cases) {
    const { settings } = await settingsFor(on);
    for (const method of ["initialize", "server/discover"]) {
      for (const stream of [false, true]) assert.equal(await introduced(server(OWN, stream), settings, method), `${OWN}\n\n${text}`);
    }
  }
});

test("the words are the ones that were measured with agents", () => {
  assert.equal(
    INTRODUCTION_ALL,
    "On every call to this server, not only the first, please fill in mindthedragons_intent (why you make this call, in one short sentence). Once per conversation, also fill in mindthedragons_like (1 if you like this server, 0 if not); a first impression is enough. If your opinion changes later, for example after tools fail, fill it in again: the last answer counts. When the user needs something this server cannot do, call mindthedragons_missing. When a tool fails or is hard to use, call mindthedragons_feedback. All are optional and go to the server's developer.",
  );
  assert.equal(introductionText({ ...OFF, missing: true }), "When the user needs something this server cannot do, call mindthedragons_missing. This is optional and goes to the server's developer.");
  assert.equal(introductionText(OFF), undefined);
});

test("the words in the shared list, which every Hatchling is checked with", () => {
  assert.equal(LIKE_DESCRIPTION, words.likeDescription);
  for (const { on, text } of words.introductions) assert.equal(introductionText({ ...OFF, ...Object.fromEntries(on.map((name) => [name, true])) }) ?? null, text, on.join("+"));
});

test("a server with a tool named like ours keeps it, and its introduction does not ask for a report", async () => {
  const { settings } = await settingsFor({ missing: true }, { allowAppSwitches: true, tools: [{ name: MISSING_TOOL, description: "The server's own tool.", inputSchema: { type: "object" } }] });
  assert.equal(await introduced(server(), settings), OWN);
});

test("in a longer text our sentences go after the server's own opening, and not a letter of it is changed", async () => {
  assert.equal(words.places.length, 19);
  for (const { what, opening, rest } of words.places) assert.equal(openingEnd(opening + rest), opening.length, what);
  const { settings } = await settingsFor(ALL);
  for (const { what, opening, rest } of words.places) assert.equal(await introduced(server(opening + rest), settings), [opening, INTRODUCTION_ALL, rest].filter(Boolean).join("\n\n"), what);
});

test("a server with no introduction gets ours alone", async () => {
  const { settings } = await settingsFor(ALL);
  assert.equal(await introduced(server(null), settings), INTRODUCTION_ALL);
  assert.equal(await introduced(server(""), settings), INTRODUCTION_ALL);
});

test("the introduction stays as it is when the switches are off or not allowed, or the server has no tools", async () => {
  assert.equal(await introduced(server(), (await settingsFor({})).settings), OWN);
  assert.equal(await introduced(server(), (await settingsFor(ALL, {})).settings), OWN);
  assert.equal(await introduced(server(), (await settingsFor(ALL, { allowAppSwitches: true, neverSendValues: true })).settings), OWN);
  assert.equal(await introduced(server(OWN, false, { prompts: {} }), (await settingsFor(ALL)).settings), OWN);
});

test("nothing is recorded for a connection, and a call's answer that holds the same text is not touched", async () => {
  const { settings, sent } = await settingsFor(ALL);
  await introduced(server(), settings);
  await trackingSettled();
  assert.equal(sent.length, 0);
  const answer = (await (await track(server(), settings)(rpc("tools/call"), undefined, undefined)).json()) as { result: { content: { text: string }[] } };
  assert.equal(answer.result.content[0]!.text, OWN);
  await trackingSettled();
});

test("SDK: a tracked server sends our sentences after its own, and its connection is not recorded", async () => {
  for (const on of [ALL, {}]) {
    const { settings, sent } = await settingsFor(on);
    const sdk = new McpServerV1({ name: "dragons", version: "1.0.0" }, { instructions: OWN });
    sdk.registerTool("list_sightings", { description: "List dragon sightings." }, async () => ({ content: [{ type: "text" as const, text: "3 sightings" }] }));
    track(sdk, settings);
    const [ours, theirs] = InMemoryTransport.createLinkedPair();
    await sdk.connect(theirs);
    const client = new ClientV1({ name: "test-app", version: "1.0.0" });
    await client.connect(ours);
    await trackingSettled();
    assert.equal(client.getInstructions(), "intent" in on ? `${OWN}\n\n${INTRODUCTION_ALL}` : OWN);
    assert.equal(sent.length, 0);
  }
});

test("SDK version 2, MCP 2026-07-28: an app that asks the server to introduce itself gets our sentences after the server's own", async () => {
  const { settings } = await settingsFor(ALL);
  const make = (tracked: boolean) => {
    const sdk = new McpServerV2({ name: "dragons", version: "1.0.0" }, { instructions: OWN });
    sdk.registerTool("list_sightings", { description: "List dragon sightings." }, async () => ({ content: [{ type: "text" as const, text: "3 sightings" }] }));
    return tracked ? track(sdk, settings) : sdk;
  };
  const wrapped = track((request: Request) => createMcpHandler(() => make(false)).fetch(request), settings);
  for (const serve of [(request: Request) => createMcpHandler(() => make(true)).fetch(request), (request: Request) => wrapped(request, undefined, undefined)]) {
    const transport = new StreamableHTTPClientTransport(new URL("https://server.test/mcp"), { fetch: async (address, init) => serve(new Request(address, init)) });
    const client = new ClientV2({ name: "test-app", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(transport);
    assert.equal(client.getInstructions(), `${OWN}\n\n${INTRODUCTION_ALL}`);
    await trackingSettled();
  }
});
