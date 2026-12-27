// Who a call is for: the optional IDs a server's code gives.
// Every ID leaves the server scrambled. The ID itself leaves only when the customer turned that on.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { McpServer as McpServerV1 } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { McpServer as McpServerV2, createMcpHandler } from "@modelcontextprotocol/server";
import { Client as ClientV2, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createRecorder, isNewUser, plainId, type ToolDefinition } from "../src/recorder.ts";
import { identify, track, trackingSettled } from "../src/track.ts";

const SIGHTINGS: ToolDefinition = {
  name: "list_sightings",
  description: "List dragon sightings.",
  inputSchema: { type: "object", properties: { start_date: { type: "string" } }, required: ["start_date"] },
};

const SCRAMBLED = /^[0-9a-f]{32}$/;

type Sent = Record<string, unknown>;
type Id = { name: string; value: string; real?: string };

/** A stand-in for the ingest service. It keeps every body, and says which real IDs are turned on. */
let next = 0;
function ingest(realIds: () => string[] | undefined = () => []) {
  const bodies: string[] = [];
  const settings = {
    key: "k1",
    endpoint: `https://ingest-id-${next++}.test`,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body));
      const real = realIds();
      return new Response(JSON.stringify({ accepted: 1, settings: { values: {}, ...(real ? { real_ids: real } : {}) } }));
    }) as typeof fetch,
  };
  const records = () => bodies.flatMap((body) => JSON.parse(body).records as Sent[]);
  const calls = () => records().filter((r) => r.type === "tool_call");
  const ids = (call: Sent | undefined) => (call?.identity ?? []) as Id[];
  const names = () =>
    records()
      .filter((r) => r.type === "identity_names")
      .flatMap((r) => r.names as Id[]);
  return { settings, bodies, records, calls, ids, names };
}

/** What the tracking code must make of one ID: a keyed fingerprint of its name and the ID. */
function scrambled(secret: string, name: string, id: string): string {
  return createHmac("sha256", secret).update(`mindthedragons-id-v1\u0000${name}\u0000${id}`).digest("hex").slice(0, 32);
}

test("a call says who it is for: each ID goes out scrambled, and the ID itself never does", async () => {
  const sink = ingest();
  const recorder = createRecorder({ ...sink.settings, tools: [SIGHTINGS] });
  recorder.record({ tool: "list_sightings", outcome: "success", identity: { user: "usr_42", account: 7 } });
  recorder.record({ tool: "list_sightings", outcome: "success", identity: { user: " usr_42 " } });
  recorder.record({ tool: "list_sightings", outcome: "success" });
  await recorder.flush();

  const [first, second, third] = sink.calls();
  assert.deepEqual(sink.ids(first), [
    { name: "user", value: scrambled("k1", "user", "usr_42") },
    { name: "account", value: scrambled("k1", "account", "7") },
  ]);
  for (const id of sink.ids(first)) assert.match(id.value, SCRAMBLED);
  // The same ID gives the same text every time. Spaces around it do not count.
  assert.deepEqual(sink.ids(second), [{ name: "user", value: scrambled("k1", "user", "usr_42") }]);
  // A call that says nothing about who it is for carries nothing.
  assert.equal(third?.identity, undefined);
  assert.ok(!sink.bodies.join("").includes("usr_42"), "the ID itself was sent");
  assert.equal(sink.names().length, 0);
});

test("IDs: user and account come first, three more of the customer's own naming, and nothing private", async () => {
  const sink = ingest();
  const recorder = createRecorder({ ...sink.settings, tools: [SIGHTINGS] });
  recorder.record({
    tool: "list_sightings",
    outcome: "success",
    identity: {
      project: "p_1",
      email: "PRIVATE-ADDRESS",
      apiKey: "PRIVATE-KEY",
      "not a name": "x",
      empty: "  ",
      list: ["a"],
      nothing: null,
      plan: "pro",
      account: "acme",
      team: "t_9",
      fourth: "left out",
      user: "usr_42",
    },
  });
  await recorder.flush();

  assert.deepEqual(
    sink.ids(sink.calls()[0]).map((id) => id.name),
    ["user", "account", "project", "plan", "team"],
  );
  const sent = sink.bodies.join("");
  for (const never of ["PRIVATE", "email", "apiKey", "fourth", "left out", "usr_42", "acme"]) assert.ok(!sent.includes(never), `"${never}" was sent`);
});

test("IDs: the same ID under two names, or with two secrets, gives two different texts", async () => {
  const one = ingest();
  const a = createRecorder({ ...one.settings, tools: [SIGHTINGS] });
  a.record({ tool: "list_sightings", outcome: "success", identity: { user: "42", account: "42" } });
  await a.flush();
  const [user, account] = one.ids(one.calls()[0]);
  assert.notEqual(user?.value, account?.value);

  // With a secret of the customer's own, the scrambled ID stays the same when the server's key is replaced.
  const texts: string[] = [];
  for (const key of ["key-one", "key-two"]) {
    const sink = ingest();
    const recorder = createRecorder({ ...sink.settings, key, idSecret: "the customers own secret", tools: [SIGHTINGS] });
    recorder.record({ tool: "list_sightings", outcome: "success", identity: { user: "42" } });
    await recorder.flush();
    texts.push(sink.ids(sink.calls()[0])[0]?.value ?? "");
  }
  assert.equal(texts[0], scrambled("the customers own secret", "user", "42"));
  assert.equal(texts[0], texts[1]);
  // Without one, the server's key is the secret.
  assert.notEqual(user?.value, texts[0]);
  assert.equal(user?.value, scrambled("k1", "user", "42"));
});

test("IDs: when scrambling is not possible the call is still recorded, without any ID", async () => {
  const sink = ingest();
  // With no key there is no secret to scramble with.
  const recorder = createRecorder({ ...sink.settings, key: "", tools: [SIGHTINGS] });
  recorder.record({ tool: "list_sightings", outcome: "success", identity: { user: "usr_42" } });
  await recorder.flush();
  assert.equal(sink.calls().length, 1);
  assert.equal(sink.calls()[0]?.identity, undefined);
  assert.ok(!sink.bodies.join("").includes("usr_42"));
});

test("real IDs are off by default, and on only for the names the customer turned on", async () => {
  let on: string[] = [];
  const sink = ingest(() => on);
  const recorder = createRecorder({ ...sink.settings, tools: [SIGHTINGS] });
  const call = () => recorder.record({ tool: "list_sightings", outcome: "success", identity: { user: "usr_42", account: "acme" } });

  call();
  await recorder.flush();
  assert.equal(sink.names().length, 0);
  assert.equal(sink.bodies.length, 1);

  // The customer turns on the real ID for users. The service says so in its next answer, and the
  // real ID follows in a record of its own, next to its scrambled form.
  on = ["user"];
  call();
  await recorder.flush();
  assert.deepEqual(sink.names(), [{ name: "user", value: scrambled("k1", "user", "usr_42"), real: "usr_42" }]);
  // The call itself still carries only scrambled IDs.
  for (const one of sink.calls()) for (const id of sink.ids(one)) assert.deepEqual(Object.keys(id), ["name", "value"]);
  assert.ok(!sink.bodies.join("").includes("acme"), "an ID that is not turned on was sent");

  // The same real ID is not sent again with the next call.
  call();
  await recorder.flush();
  assert.equal(sink.names().length, 1);

  // Turned off again. The recorder hears of it in the service's next answer, so one more real ID
  // may go out with the call that fetches that answer. The service does not keep it. After that
  // nothing more is sent.
  on = [];
  recorder.record({ tool: "list_sightings", outcome: "success", identity: { user: "usr_43" } });
  await recorder.flush();
  recorder.record({ tool: "list_sightings", outcome: "success", identity: { user: "usr_44" } });
  await recorder.flush();
  assert.deepEqual(
    sink.names().map((id) => id.real),
    ["usr_42", "usr_43"],
  );
  assert.ok(!sink.bodies.join("").includes("usr_44"));
});

test("real IDs: sent again after a day, never on what the service said a while ago", async () => {
  let clock = 0;
  const sink = ingest(() => ["user"]);
  const recorder = createRecorder({ ...sink.settings, tools: [SIGHTINGS], now: () => clock });
  const call = (user: string) => recorder.record({ tool: "list_sightings", outcome: "success", identity: { user } });

  call("usr_1");
  await recorder.flush();
  assert.equal(sink.names().length, 1);
  clock += 60 * 60 * 1000;
  call("usr_1");
  await recorder.flush();
  assert.equal(sink.names().length, 1);
  clock += 24 * 60 * 60 * 1000;
  call("usr_1");
  await recorder.flush();
  assert.equal(sink.names().length, 2);

  // An hour without an answer: what the service said is too old to act on. The real ID of a new
  // user does not go out with the call. It goes out after the service has said again that it is on.
  clock += 60 * 60 * 1000;
  call("usr_2");
  await recorder.flush();
  const records = sink.records();
  const callAt = records.findLastIndex((r) => r.type === "tool_call");
  const nameAt = records.findLastIndex((r) => r.type === "identity_names");
  assert.ok(nameAt > callAt);
  assert.deepEqual(JSON.parse(sink.bodies[sink.bodies.length - 2] ?? "{}").records.filter((r: Sent) => r.type === "identity_names"), []);
});

test("real IDs: an email address, a key or a name is never sent, whatever is turned on", async () => {
  const sink = ingest(() => ["user", "account", "project"]);
  const recorder = createRecorder({ ...sink.settings, tools: [SIGHTINGS] });
  const address = ["dana", "example.com"].join("@");
  const key = ["sk", "abcdefghijklmnop1234"].join("-");
  for (const user of [address, key, "Dana Whitfield"]) {
    recorder.record({ tool: "list_sightings", outcome: "success", identity: { user, project: "p_1" } });
    await recorder.flush();
  }
  // Each of them is still counted, in its scrambled form.
  assert.deepEqual(
    sink.calls().map((one) => sink.ids(one)[0]?.value),
    [address, key, "Dana Whitfield"].map((user) => scrambled("k1", "user", user)),
  );
  assert.deepEqual(
    sink.names().map((id) => `${id.name}=${id.real}`),
    ["project=p_1"],
  );
  const sent = sink.bodies.join("");
  for (const never of [address, "example.com", key, "Dana Whitfield"]) assert.ok(!sent.includes(never), `"${never}" was sent`);
});

test("real IDs: the customer's own code can rule them out, and an old ingest service turns nothing on", async () => {
  const ruledOut = ingest(() => ["user"]);
  const strict = createRecorder({ ...ruledOut.settings, tools: [SIGHTINGS], neverSendRealIds: "true" });
  for (let i = 0; i < 2; i++) {
    strict.record({ tool: "list_sightings", outcome: "success", identity: { user: "usr_42" } });
    await strict.flush();
  }
  assert.equal(ruledOut.names().length, 0);
  assert.ok(!ruledOut.bodies.join("").includes("usr_42"));
  assert.match(ruledOut.ids(ruledOut.calls()[0])[0]?.value ?? "", SCRAMBLED);

  // A service that does not know about real IDs says nothing about them.
  const old = ingest(() => undefined);
  const recorder = createRecorder({ ...old.settings, tools: [SIGHTINGS] });
  for (let i = 0; i < 2; i++) {
    recorder.record({ tool: "list_sightings", outcome: "success", identity: { user: "usr_42" } });
    await recorder.flush();
  }
  assert.equal(old.names().length, 0);
});

test("plainId: every case in the list that the ingest service's check is run against too", () => {
  const list = JSON.parse(readFileSync(new URL("./cases/plain-id-cases.json", import.meta.url), "utf8")) as { cases: { parts: string[]; want: boolean }[] };
  assert.ok(list.cases.length >= 20);
  for (const one of list.cases) {
    const id = one.parts.join("");
    assert.equal(plainId(id), one.want, JSON.stringify(id));
  }
});

// ---- the one line ----

const TOOLS = [SIGHTINGS];

function rpc(method: string, params?: unknown) {
  return new Request("https://server.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer the-users-own-pass" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
}

const CALL = () => rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } });

function answer() {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "3 sightings" }] } }), { headers: { "Content-Type": "application/json" } });
}

test("one setting says who each call is for, from what the platform passed with the request", async () => {
  const sink = ingest();
  // The server's sign-in puts the user on the context, the way an OAuth library on Cloudflare Workers does.
  const server = async (_request: Request, _env: unknown, ctx: { props?: { userId: string } }) => {
    ctx.props = { userId: "usr_42" };
    return answer();
  };
  const handler = track(server, (env: { KEY: string }) => ({
    ...sink.settings,
    key: env.KEY,
    tools: TOOLS,
    identify: ({ ctx, env, request }) => ({ user: ctx.props?.userId, account: env.ACCOUNT, method: request?.method }),
  }));
  await handler(CALL(), { KEY: "k1", ACCOUNT: "acme" } as never, {});
  await trackingSettled();

  assert.deepEqual(sink.ids(sink.calls()[0]), [
    { name: "user", value: scrambled("k1", "user", "usr_42") },
    { name: "account", value: scrambled("k1", "account", "acme") },
    { name: "method", value: scrambled("k1", "method", "POST") },
  ]);
  const sent = sink.bodies.join("");
  for (const never of ["usr_42", "acme", "the-users-own-pass"]) assert.ok(!sent.includes(never), `"${never}" was sent`);
});

test("the server's own code can say who a request is for, at the moment it knows", async () => {
  const sink = ingest();
  let requests = 0;
  const server = async (request: Request, _env: unknown, ctx: object) => {
    // The server's code knows the user of its first request only.
    if (requests++ === 0) {
      identify(request, { user: "usr_42", project: "p_1" });
      identify(ctx, { project: "p_2" });
    }
    return answer();
  };
  const handler = track(server, { ...sink.settings, tools: TOOLS, identify: () => ({ user: "from the setting", account: "acme" }) });
  await handler(CALL(), undefined, {});
  await trackingSettled();
  // Another request, about which the server's code says nothing.
  await handler(CALL(), undefined, {});
  await trackingSettled();

  const [first, second] = sink.calls();
  // What the server's code said wins over the setting, and adds to it.
  assert.deepEqual(sink.ids(first), [
    { name: "user", value: scrambled("k1", "user", "usr_42") },
    { name: "account", value: scrambled("k1", "account", "acme") },
    { name: "project", value: scrambled("k1", "project", "p_2") },
  ]);
  assert.deepEqual(sink.ids(second)[0], { name: "user", value: scrambled("k1", "user", "from the setting") });
  // identify() never throws, whatever it is given.
  identify(undefined as never, { user: "x" });
  identify({}, null as never);
});

test("identify adds no waiting and cannot break a call: it runs after the answer, and may throw or be slow", async () => {
  const slow = ingest();
  let ran = 0;
  const handler = track(async () => answer(), {
    ...slow.settings,
    tools: TOOLS,
    identify: async () => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      ran = performance.now();
      return { user: "usr_42" };
    },
  });
  const started = performance.now();
  const response = await handler(CALL(), undefined, undefined);
  const answered = performance.now();
  assert.equal((await response.json()).result.content[0].text, "3 sightings");
  assert.ok(answered - started < 200, "the call waited for identify");
  await trackingSettled();
  assert.ok(ran > answered);
  assert.equal(slow.ids(slow.calls()[0]).length, 1);

  // A setting that throws: the call is recorded without IDs.
  const broken = ingest();
  const throws = track(async () => answer(), {
    ...broken.settings,
    tools: TOOLS,
    identify: () => {
      throw new Error("the customer's own code failed");
    },
  });
  assert.equal((await throws(CALL(), undefined, undefined)).status, 200);
  await trackingSettled();
  assert.equal(broken.calls().length, 1);
  assert.equal(broken.calls()[0]?.identity, undefined);

  // A request that is not a tool call does not run it at all.
  let asked = 0;
  const listing = track(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { tools: TOOLS } }), { headers: { "Content-Type": "application/json" } }), {
    ...ingest().settings,
    identify: () => {
      asked++;
      return { user: "usr_42" };
    },
  });
  await listing(rpc("tools/list"), undefined, undefined);
  await trackingSettled();
  assert.equal(asked, 0);
});

test("a note made with identify() is for one request, also when the platform passes the same object again", async () => {
  const sink = ingest();
  const shared = {};
  let requests = 0;
  const handler = track(
    async (_request: Request, _env: unknown, ctx: object) => {
      if (requests++ === 0) identify(ctx, { user: "usr_42" });
      return answer();
    },
    { ...sink.settings, tools: TOOLS },
  );
  await handler(CALL(), undefined, shared);
  await trackingSettled();
  await handler(CALL(), undefined, shared);
  await trackingSettled();
  const [first, second] = sink.calls();
  assert.equal(sink.ids(first).length, 1);
  // The second request said nothing, so it carries nothing: not the first request's user.
  assert.equal(second?.identity, undefined);
});

test("the one line passes the customer's own secret and the rule against real IDs on to the recorder", async () => {
  const sink = ingest(() => ["user"]);
  const handler = track(async () => answer(), { ...sink.settings, tools: TOOLS, idSecret: "the customers own secret", neverSendRealIds: true, identify: () => ({ user: "usr_42" }) });
  for (let i = 0; i < 2; i++) {
    await handler(CALL(), undefined, undefined);
    await trackingSettled();
  }
  assert.deepEqual(sink.ids(sink.calls()[0]), [{ name: "user", value: scrambled("the customers own secret", "user", "usr_42") }]);
  assert.equal(sink.names().length, 0);
  assert.ok(!sink.bodies.join("").includes("usr_42"));
});

test("IDs that cannot be read do not lose the call", async () => {
  const sink = ingest();
  const recorder = createRecorder({ ...sink.settings, tools: [SIGHTINGS] });
  const broken = {
    get user(): string {
      throw new Error("the customer's own object failed");
    },
  };
  recorder.record({ tool: "list_sightings", outcome: "success", identity: broken });
  await recorder.flush();
  assert.equal(sink.calls().length, 1);
  assert.equal(sink.calls()[0]?.identity, undefined);
  assert.equal(recorder.dropped(), 0);
});

test("real IDs: one the service did not keep is sent again, not remembered as sent", async () => {
  // Two copies of the service in the first minute after the switch was turned on: one already
  // says "on", the other still says "off" and keeps nothing.
  const says = [["user"], [], ["user"], ["user"]];
  let asked = 0;
  const sink = ingest(() => says[Math.min(asked++, says.length - 1)]);
  const recorder = createRecorder({ ...sink.settings, tools: [SIGHTINGS] });
  const call = () => recorder.record({ tool: "list_sightings", outcome: "success", identity: { user: "usr_42" } });

  // The call goes to the copy that says "on". The real ID follows, and reaches the copy that says "off".
  call();
  await recorder.flush();
  assert.equal(sink.names().length, 1);
  // So it is not remembered as sent. It goes out again once a copy says "on".
  call();
  await recorder.flush();
  assert.equal(sink.names().length, 2);
  // Now it was kept, and it is not sent a third time.
  call();
  await recorder.flush();
  assert.equal(sink.names().length, 2);
});

test("an answer that lists real IDs and no values turns every value off", async () => {
  let answerWith: object = { values: { list_sightings: { start_date: "all" } }, real_ids: [] };
  const bodies: string[] = [];
  const recorder = createRecorder({
    key: "k1",
    endpoint: "https://ingest-id-values.test",
    tools: [SIGHTINGS],
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ accepted: 1, settings: answerWith }));
    }) as typeof fetch,
  });
  const call = () => recorder.record({ tool: "list_sightings", outcome: "success", inputs: { start_date: "2026-11-01" } });
  call();
  await recorder.flush();
  const before = bodies.join("").split("tool_values").length - 1;
  assert.equal(before, 1);
  answerWith = { real_ids: [] };
  for (let i = 0; i < 3; i++) {
    call();
    await recorder.flush();
  }
  // One more value may go out with the call that fetches the new answer. After that, none.
  assert.ok(bodies.join("").split("tool_values").length - 1 <= before + 1);
  assert.ok(!bodies[bodies.length - 1]?.includes("tool_values"));
});

// ---- the official MCP SDK ----

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const AUTH = { token: "the-users-own-pass", clientId: "an-ai-app", scopes: [], extra: { userId: "usr_42", orgId: "acme" } };
const whoFromAuth = ({ authInfo }: { authInfo?: { extra?: { userId?: string; orgId?: string } } }) => ({ user: authInfo?.extra?.userId, account: authInfo?.extra?.orgId });

function post() {
  return new Request("https://server.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer the-users-own-pass" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-11-01" } } }),
  });
}

test("SDK version 1: the setting is given what the server's sign-in check produced", async () => {
  const sink = ingest();
  const server = new McpServerV1({ name: "dragons", version: "1.0.0" });
  server.registerTool("list_sightings", { description: "List dragon sightings.", inputSchema: { start_date: z.string().regex(DAY) } }, async () => ({ content: [{ type: "text" as const, text: "3 sightings" }] }));
  track(server, { ...sink.settings, identify: whoFromAuth });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const response = await transport.handleRequest(post(), { authInfo: AUTH });
  assert.equal(response.status, 200);
  await trackingSettled();

  assert.deepEqual(sink.ids(sink.calls()[0]), [
    { name: "user", value: scrambled("k1", "user", "usr_42") },
    { name: "account", value: scrambled("k1", "account", "acme") },
  ]);
  const sent = sink.bodies.join("");
  for (const never of ["usr_42", "acme", "the-users-own-pass", "an-ai-app"]) assert.ok(!sent.includes(never), `"${never}" was sent`);
});

test("SDK version 2: the same setting, with the sign-in result the handler was given", async () => {
  const sink = ingest();
  const handler = createMcpHandler(() => {
    const server = new McpServerV2({ name: "dragons", version: "1.0.0" });
    server.registerTool("list_sightings", { description: "List dragon sightings.", inputSchema: z.object({ start_date: z.string().regex(DAY) }) }, async () => ({ content: [{ type: "text" as const, text: "3 sightings" }] }));
    track(server, { ...sink.settings, identify: whoFromAuth });
    return server;
  });
  // The server's own sign-in check hands its result to the handler with each request.
  const transport = new StreamableHTTPClientTransport(new URL("https://server.test/mcp"), {
    fetch: (address, init) => handler.fetch(new Request(address, init), { authInfo: AUTH }),
  });
  const client = new ClientV2({ name: "test-app", version: "1.0.0" });
  await client.connect(transport);
  await client.listTools();
  await trackingSettled();
  await client.callTool({ name: "list_sightings", arguments: { start_date: "2026-11-01" } });
  await trackingSettled();

  assert.equal(sink.calls().length, 1);
  assert.deepEqual(sink.ids(sink.calls()[0]), [
    { name: "user", value: scrambled("k1", "user", "usr_42") },
    { name: "account", value: scrambled("k1", "account", "acme") },
  ]);
});

// New users: the customer's code may say when the user's account was created.
// The date never leaves the server. Only "new: yes or no" does, and only with the user's ID.

test("a new user is one whose account is less than a day old at the call", () => {
  const call = Date.parse("2026-12-09T12:00:00Z");
  const hour = 60 * 60 * 1000;
  const cases: [unknown, boolean | undefined][] = [
    [new Date(call - hour), true],
    [new Date(call - 23 * hour), true],
    [new Date(call - 25 * hour), false],
    [call - hour, true], // milliseconds since 1970
    [(call - hour) / 1000, true], // seconds since 1970
    [(call - 400 * 24 * hour) / 1000, false],
    ["2026-12-09T11:00:00Z", true],
    ["2026-12-09T11:00:00.123+00:00", true],
    ["2026-12-09T13:00:00+02:00", true],
    ["2026-12-08T06:00:00-05:00", false], // 11:00 UTC the day before: 25 hours old
    // Text with no time zone is UTC, as databases write it, whatever the zone of this server.
    ["2026-12-09 11:00:00", true],
    ["2026-12-08 09:00:00", false],
    ["2026-12-08 18:00:00", true],
    ["2026-12-09T11:00:00", true],
    // The way Postgres writes it: a millionth of a second, and a short time zone.
    ["2026-12-09 11:00:00.123456+00", true],
    ["2026-12-08 11:00:00.123456+00", false],
    // A number written as text.
    [String((call - hour) / 1000), true],
    [String(call - 25 * hour), false],
    ["Wed, 09 Dec 2026 11:00:00 GMT", true],
    ["Tue, 01 Dec 2026 11:00:00 GMT", false],
    // Exactly one day old is no longer new. One millisecond less is.
    [new Date(call - 24 * hour), false],
    [new Date(call - 24 * hour + 1), true],
    // Two clocks that disagree: up to five minutes in the future is believed.
    [new Date(call + 60 * 1000), true],
    [new Date(call + 5 * 60 * 1000), true],
    [new Date(call + 5 * 60 * 1000 + 1), undefined],
    // Not known: in the future, not a moment in time, or not given.
    [new Date(call + hour), undefined],
    // A date with no time of day does not say when in the day.
    ["2026-12-09", undefined],
    ["2026-12-01", undefined],
    ["2026-13-09 11:00:00", undefined],
    ["yesterday", undefined],
    ["12/9/2026", undefined],
    ["1", undefined],
    [0, undefined],
    [Number.NaN, undefined],
    [new Date("nonsense"), undefined],
    [null, undefined],
    [{ seconds: 1 }, undefined],
    [true, undefined],
  ];
  for (const [userCreated, want] of cases) assert.equal(isNewUser({ user: "u1", userCreated }, call), want, String(userCreated));
  assert.equal(isNewUser({ user: "u1" }, call), undefined);
  assert.equal(isNewUser(undefined, call), undefined);
  assert.equal(isNewUser("text", call), undefined);
  // The name is easily written differently. Each of these is read the same way.
  for (const name of ["user_created", "userCreatedAt", "user_created_at", "UserCreated"]) assert.equal(isNewUser({ user: "u1", [name]: new Date(call - hour) }, call), true, name);
  // An object that cannot be read says nothing, and nothing is thrown.
  const broken = {
    get userCreated(): never {
      throw new Error("no");
    },
  };
  assert.equal(isNewUser(broken, call), undefined);
});

test("a date is never sent as an ID, whatever name it is given under, and not when real IDs are turned on", async () => {
  // The service says that the real ID is turned on for every name used here.
  const sink = ingest(() => ["user", "userCreated", "user_created", "createdAt", "signedUp"]);
  const recorder = createRecorder({ ...sink.settings, tools: [SIGHTINGS] });
  // The calls are on the day after the account was created, so that the day of the call, which is
  // sent, cannot be mistaken for the date that must not be.
  const time = new Date("2026-12-10T05:00:00Z");
  const seconds = Date.parse("2026-12-09T09:30:00Z") / 1000;
  const identities = [
    { user: "usr_42", userCreated: "2026-12-09T09:30:00Z" },
    { user: "usr_42", userCreated: seconds },
    { user: "usr_42", user_created: "2026-12-09 09:30:00" },
    { user: "usr_42", userCreatedAt: seconds },
    // A name of the customer's own that holds a date written as text.
    { user: "usr_42", createdAt: "2026-12-09T09:30:00Z" },
    { user: "usr_42", signedUp: "Wed, 09 Dec 2026 09:30:00 GMT" },
    { user: "usr_42", createdAt: "2026-12-09" },
  ];
  // The first flush learns from the service's answer what is turned on. The calls after it are the test.
  recorder.record({ tool: "list_sightings", outcome: "success", time, identity: { user: "usr_1" } });
  await recorder.flush();
  for (const identity of identities) recorder.record({ tool: "list_sightings", outcome: "success", time, identity });
  await recorder.flush();

  for (const call of sink.calls()) assert.deepEqual(sink.ids(call).map((id) => id.name), ["user"]);
  assert.deepEqual(
    sink.calls().map((call) => call.new_user),
    [undefined, true, true, true, true, undefined, undefined, undefined],
  );
  // The real IDs that went out are users, and nothing else.
  assert.ok(sink.names().length > 0, "no real ID was sent, so the test proves nothing");
  for (const id of sink.names()) assert.equal(id.name, "user");
  const everything = sink.bodies.join("");
  for (const part of ["09:30", "2026-12-09", String(seconds), "Created", "created", "signedUp"]) assert.ok(!everything.includes(part), `${part} was sent`);
});

test("the identify() function can say when the user's account was created", async () => {
  const sink = ingest();
  const handler = track(
    async (request: Request) => {
      identify(request, { user: "usr_42", userCreated: new Date(Date.now() - 48 * 60 * 60 * 1000) });
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }] } }), { headers: { "content-type": "application/json" } });
    },
    { ...sink.settings, tools: [SIGHTINGS] },
  );
  await handler(
    new Request("https://mcp.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-12-01" } } }),
    }),
    undefined as never,
    undefined as never,
  );
  await trackingSettled();
  const [call] = sink.calls();
  assert.equal(call?.new_user, false);
  assert.deepEqual(sink.ids(call), [{ name: "user", value: scrambled("k1", "user", "usr_42") }]);
});

test("a call says whether its user is new, and the date the account was created is never sent", async () => {
  const sink = ingest();
  const recorder = createRecorder({ ...sink.settings, tools: [SIGHTINGS] });
  const time = new Date("2026-12-09T12:00:00Z");
  const created = "2026-12-09T09:30:00Z";
  recorder.record({ tool: "list_sightings", outcome: "success", time, identity: { user: "usr_42", userCreated: created } });
  recorder.record({ tool: "list_sightings", outcome: "success", time, identity: { user: "usr_43", userCreated: new Date("2025-01-01T00:00:00Z") } });
  // Not known: nothing is said.
  recorder.record({ tool: "list_sightings", outcome: "success", time, identity: { user: "usr_44" } });
  recorder.record({ tool: "list_sightings", outcome: "success", time, identity: { user: "usr_45", userCreated: "soon" } });
  // "New" is about the user. With no user ID it is not sent.
  recorder.record({ tool: "list_sightings", outcome: "success", time, identity: { account: "acc_1", userCreated: created } });
  recorder.record({ tool: "list_sightings", outcome: "success", time, identity: { userCreated: created } });
  await recorder.flush();

  const calls = sink.calls();
  assert.deepEqual(
    calls.map((call) => call.new_user),
    [true, false, undefined, undefined, undefined, undefined],
  );
  // The date is not an ID: it is not scrambled and sent as one, and it is not sent as it is.
  assert.deepEqual(sink.ids(calls[0]), [{ name: "user", value: scrambled("k1", "user", "usr_42") }]);
  assert.deepEqual(sink.ids(calls[4]), [{ name: "account", value: scrambled("k1", "account", "acc_1") }]);
  assert.equal(calls[5]?.identity, undefined);
  const everything = sink.bodies.join("");
  assert.ok(!everything.includes("09:30") && !everything.includes("userCreated") && !everything.includes("2025-01-01"), "the date was sent");
});

test("identify can say when the user's account was created", async () => {
  const sink = ingest();
  const created = new Date(Date.now() - 60 * 60 * 1000);
  const handler = track(
    async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "ok" }] } }), { headers: { "content-type": "application/json" } }),
    { ...sink.settings, tools: [SIGHTINGS], identify: () => ({ user: "usr_42", userCreated: created }) },
  );
  await handler(
    new Request("https://mcp.example.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-12-01" } } }),
    }),
    undefined as never,
    undefined as never,
  );
  await trackingSettled();
  const [call] = sink.calls();
  assert.equal(call?.new_user, true);
  assert.deepEqual(sink.ids(call), [{ name: "user", value: scrambled("k1", "user", "usr_42") }]);
});
