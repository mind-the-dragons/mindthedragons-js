// Which chat a call belongs to. Some AI apps send an ID for the chat with every
// tool call. The tracking code scrambles it on the customer's server and sends only the scrambled
// form, with the name of the field it came in. The ID itself never leaves the server.

import { test } from "node:test";
import assert from "node:assert/strict";
import { track, trackingSettled, type TrackSettings } from "../src/track.ts";
import { CHAT_SOURCES } from "../src/recorder.ts";

const TOOLS = [{ name: "list_sightings", inputSchema: { type: "object", properties: { start_date: { type: "string" } } } }];

function server() {
  return async (request: Request): Promise<Response> => {
    const message = (await request.json()) as { id: number; method: string };
    const result = message.method === "tools/list" ? { tools: TOOLS } : { content: [{ type: "text", text: "ok" }] };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }), { headers: { "Content-Type": "application/json" } });
  };
}

let next = 0;
function sinkFor(more: Partial<TrackSettings> = {}) {
  const bodies: string[] = [];
  const settings: TrackSettings = {
    key: "the-servers-key",
    endpoint: `https://ingest-chat-${next++}.test`,
    tools: TOOLS as never,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "GET") bodies.push(String(init?.body));
      return new Response(JSON.stringify({ accepted: 1, settings: { values: {}, real_ids: [] } }));
    }) as typeof fetch,
    ...more,
  };
  const calls = () => bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]).filter((r) => r.type === "tool_call");
  return { settings, bodies, calls };
}

function call(meta?: unknown) {
  return new Request("https://server.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-11-01" }, ...(meta !== undefined ? { _meta: meta } : {}) } }),
  });
}

test("the ID of a chat is sent scrambled, with the field it came in, and never as it is", async () => {
  const sink = sinkFor();
  const tracked = track(server(), sink.settings);
  // Each call is sent before the next is made, so the records are in the order of the calls.
  for (const meta of [{ "openai/session": "conv_first-chat-0001" }, { "openai/session": "conv_first-chat-0001", progressToken: 2 }, { "openai/session": "conv_second-chat-0002" }]) {
    await tracked(call(meta), undefined, undefined);
    await trackingSettled();
  }
  const [first, again, second] = sink.calls();
  assert.match(String(first?.chat), /^[0-9a-f]{32}$/);
  assert.equal(first?.chat_source, "openai/session");
  // The same chat gives the same text, another chat another one.
  assert.equal(again?.chat, first?.chat);
  assert.notEqual(second?.chat, first?.chat);
  assert.ok(!sink.bodies.join("").includes("conv_"));
});

test("a call with no chat ID says nothing about a chat, and the answer is untouched", async () => {
  const sink = sinkFor();
  const tracked = track(server(), sink.settings);
  const answer = await (await tracked(call(), undefined, undefined)).json();
  assert.equal(answer.result.content[0].text, "ok");
  // What is not text, is empty or very long, or comes in a field that is not known, is no chat ID.
  for (const meta of [{ "claudecode/toolUseId": "toolu_01", progressToken: 2 }, { "openai/session": 5 }, { "openai/session": "" }, { "openai/session": "  " }, { "openai/session": "x".repeat(600) }, { "openai/session": { id: "a" } }, { session: "abc" }, "text", null]) {
    await tracked(call(meta), undefined, undefined);
  }
  await trackingSettled();
  assert.equal(sink.calls().length, 10);
  for (const one of sink.calls()) assert.ok(!("chat" in one) && !("chat_source" in one), JSON.stringify(one));
});

test("every known field is read, and the first one that holds an ID is the one used", async () => {
  const sink = sinkFor();
  const tracked = track(server(), sink.settings);
  for (const meta of [...CHAT_SOURCES.map((field) => ({ [field]: `chat-in-${field}` })), { sessionId: "another", "openai/session": "chat-in-openai/session" }]) {
    await tracked(call(meta), undefined, undefined);
    await trackingSettled();
  }
  assert.deepEqual(sink.calls().slice(0, CHAT_SOURCES.length).map((one) => one.chat_source), [...CHAT_SOURCES]);
  const last = sink.calls()[CHAT_SOURCES.length];
  assert.deepEqual([last?.chat_source, last?.chat], ["openai/session", sink.calls()[0]?.chat]);
});

test("a blank or very long text in one field does not hide the ID in the next, and a padded text is not kept", async () => {
  const sink = sinkFor();
  const tracked = track(server(), sink.settings);
  for (const meta of [{ "openai/session": "   ", sessionId: "abc" }, { "openai/session": `${" ".repeat(250_000)}conv_padded`, sessionId: "abc" }, { "openai/session": `${" ".repeat(250_000)}conv_padded` }]) {
    await tracked(call(meta), undefined, undefined);
    await trackingSettled();
  }
  const [blank, long, only] = sink.calls();
  assert.equal(blank?.chat_source, "sessionId");
  assert.deepEqual([long?.chat_source, long?.chat], ["sessionId", blank?.chat]);
  assert.ok(!("chat" in only!));
});

test("the scrambled ID of a chat depends on the server's secret, and is not the scrambled ID of a user with the same text", async () => {
  const one = sinkFor({ identify: () => ({ user: "same-text" }) });
  const other = sinkFor({ idSecret: "another-secret-of-the-customer" });
  await track(server(), one.settings)(call({ "openai/session": "same-text" }), undefined, undefined);
  await track(server(), other.settings)(call({ "openai/session": "same-text" }), undefined, undefined);
  await trackingSettled();
  const [first] = one.calls();
  assert.notEqual(first?.chat, other.calls()[0]?.chat);
  assert.notEqual(first?.chat, (first?.identity as { name: string; value: string }[])[0]?.value);
});
