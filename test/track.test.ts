import { test } from "node:test";
import assert from "node:assert/strict";
import { checkArguments, track, trackingSettled } from "../src/track.ts";

// ---- a tiny MCP server with no tracking code in it at all ----

const TOOLS = [
  {
    name: "list_sightings",
    description: "List dragon sightings from a start date on.",
    inputSchema: {
      type: "object",
      properties: {
        start_date: { type: "string", format: "date", description: "Written as year-month-day." },
        region: { type: "string", enum: ["north", "south"] },
        limit: { type: "integer", minimum: 1, maximum: 50 },
      },
      required: ["start_date"],
      additionalProperties: false,
    },
  },
];

type Style = "result" | "protocol-error" | "stream";

/** Answers tools/list and tools/call. It rejects bad arguments the way the given style says. */
function server(style: Style = "result") {
  return async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== "/mcp") return new Response("other page");
    const message = (await request.json()) as { id: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    const reply = (body: unknown) => {
      const text = JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(body as object) });
      if (style === "stream") {
        return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} })}\n\nevent: message\ndata: ${text}\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return new Response(text, { headers: { "Content-Type": "application/json", "X-From-Server": "yes" } });
    };
    if (message.method === "tools/list") return reply({ result: { tools: TOOLS } });
    if (message.method === "tools/call") {
      if (message.params?.name !== "list_sightings") return reply({ error: { code: -32602, message: "Unknown tool" } });
      const date = message.params.arguments?.start_date;
      const bad = typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date);
      if (bad && style === "protocol-error") return reply({ error: { code: -32602, message: `Invalid arguments: start_date "${String(date)}" is not a date` } });
      if (bad) return reply({ result: { content: [{ type: "text", text: `start_date "${String(date)}" is not a date` }], isError: true } });
      if (message.params.arguments?.region === "north") return reply({ result: { content: [{ type: "text", text: "The north is closed today." }], isError: true } });
      return reply({ result: { content: [{ type: "text", text: "3 sightings" }] } });
    }
    return reply({ error: { code: -32601, message: "Method not found" } });
  };
}

function rpc(method: string, params?: unknown, path = "/mcp") {
  return new Request(`https://server.test${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer the-users-own-pass" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
  });
}

/** A stand-in ingest service. Each test gets its own address, so each gets its own recorder. */
let next = 0;
function ingest(slowMs = 0, turnedOn: Record<string, Record<string, "all" | "rejected">> = {}) {
  const bodies: string[] = [];
  const settings = {
    key: "k",
    endpoint: `https://ingest-${next++}.test`,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs));
      bodies.push(String(init?.body));
      // The real service says in every answer which values the customer turned on in the app.
      return new Response(JSON.stringify({ accepted: 1, settings: { values: turnedOn } }));
    }) as typeof fetch,
  };
  const calls = () => bodies.flatMap((b) => JSON.parse(b).records as Record<string, unknown>[]).filter((r) => r.type === "tool_call");
  return { settings, bodies, calls };
}

// ---- the one line ----

test("one line records a rejected call and names the input, with no tracking code in the server", async () => {
  const sink = ingest();
  const handler = track(server(), sink.settings); // the one line

  await handler(rpc("tools/list"), undefined, undefined);
  await trackingSettled();
  const response = await handler(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "11/01/2026", limit: 500 } }), undefined, undefined);
  assert.equal((await response.json()).result.isError, true);
  await trackingSettled();

  const [call] = sink.calls();
  assert.equal(call?.tool, "list_sightings");
  assert.equal(call?.outcome, "invalid_arguments");
  assert.deepEqual(call?.invalid_inputs, [
    { name: "start_date", reason: "wrong_format" },
    { name: "limit", reason: "out_of_range" },
  ]);
  assert.match(String(call?.tool_version), /^[0-9a-f]{16}$/);
});

test("no value is ever sent: not an input, not an output, not the user's pass", async () => {
  const sink = ingest();
  const handler = track(server(), { ...sink.settings, tools: TOOLS });
  await handler(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "NEVER-SEND-THIS-VALUE-12345", secret_note: "also private" } }), undefined, undefined);
  await handler(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } }), undefined, undefined);
  await trackingSettled();

  const sent = sink.bodies.join("");
  for (const never of ["NEVER-SEND", "secret_note", "also private", "3 sightings", "is not a date", "the-users-own-pass"]) {
    assert.ok(!sent.includes(never), `"${never}" was sent`);
  }
  const calls = sink.calls();
  assert.deepEqual(calls[0]?.invalid_inputs, [{ name: "start_date", reason: "wrong_format" }]);
  assert.equal(calls[0]?.invalid_inputs_not_in_definition, 1);
  assert.equal(calls[1]?.outcome, "success");
});

test("two headers say which AI app made the call, and no other header is sent", async () => {
  const sink = ingest();
  const handler = track(server(), { ...sink.settings, tools: TOOLS });
  const request = rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } });
  request.headers.set("User-Agent", "Claude-User");
  request.headers.set("X-Anthropic-Client", "claude-ai");
  request.headers.set("Cookie", "session=private-cookie");
  request.headers.set("X-Forwarded-For", "203.0.113.9");
  await handler(request, undefined, undefined);
  await trackingSettled();

  const [call] = sink.calls();
  assert.equal(call?.user_agent, "Claude-User");
  assert.equal(call?.vendor_client, "claude-ai");
  const sent = sink.bodies.join("");
  for (const never of ["the-users-own-pass", "private-cookie", "203.0.113.9"]) {
    assert.ok(!sent.includes(never), `"${never}" was sent`);
  }
});

test("a server that rejects with a protocol error, as some servers do, is read the same way", async () => {
  const sink = ingest();
  const handler = track(server("protocol-error"), { ...sink.settings, tools: TOOLS });
  await handler(rpc("tools/call", { name: "list_sightings", arguments: {} }), undefined, undefined);
  await handler(rpc("tools/call", { name: "a_tool_that_does_not_exist", arguments: {} }), undefined, undefined);
  await trackingSettled();
  const calls = sink.calls();
  assert.equal(calls.length, 1, "a call to a tool that does not exist is not recorded");
  assert.equal(calls[0]?.outcome, "invalid_arguments");
  assert.deepEqual(calls[0]?.invalid_inputs, [{ name: "start_date", reason: "missing" }]);
});

test("a tool that fails for its own reasons is an error, not a rejected input", async () => {
  const sink = ingest();
  const handler = track(server(), { ...sink.settings, tools: TOOLS });
  await handler(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", region: "north" } }), undefined, undefined);
  await trackingSettled();
  assert.equal(sink.calls()[0]?.outcome, "error");
  assert.equal(sink.calls()[0]?.invalid_inputs, undefined);
});

test("an answer sent as a stream is read, and the AI app still gets every byte of it", async () => {
  const sink = ingest();
  const plain = await (await server("stream")(rpc("tools/call", { name: "list_sightings", arguments: {} }))).text();
  const handler = track(server("stream"), { ...sink.settings, tools: TOOLS });
  const response = await handler(rpc("tools/call", { name: "list_sightings", arguments: {} }), undefined, undefined);
  assert.equal(await response.text(), plain);
  await trackingSettled();
  assert.equal(sink.calls()[0]?.outcome, "invalid_arguments");
});

test("a stream the server keeps open after the result: the call is timed to the result, not to the close", async () => {
  const sink = ingest();
  const encoder = new TextEncoder();
  // Some servers do this: the result is sent at once, and the connection stays open for a while after it.
  const keepsOpen = async (request: Request) => {
    const { id } = (await request.json()) as { id: number };
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } })}\n\n`));
        await new Promise((resolve) => setTimeout(resolve, 700));
        controller.enqueue(encoder.encode(": still here\n\n"));
        controller.close();
      },
    });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  };
  const handler = track(keepsOpen, { ...sink.settings, tools: TOOLS });
  const asked = Date.now();
  const response = await handler(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } }), undefined, undefined);
  // The AI app reads the stream as it comes in.
  const received = response.text();

  await new Promise((resolve) => setTimeout(resolve, 250));
  const [call] = sink.calls();
  assert.ok(call, "the record was not sent until the stream closed");
  assert.ok(Number(call.duration_ms) < 200, `duration ${String(call.duration_ms)} ms`);
  assert.ok(Math.abs(Date.parse(String(call.time)) - asked) < 200, "the time of the call is when it was asked");

  // The AI app still receives the whole stream, to the end.
  assert.match(await received, /still here/);
  await trackingSettled();
});

// ---- long jobs ----

/** A server whose tool starts a long job and answers with whatever body it is given. */
function answersWith(result: unknown) {
  return async (request: Request): Promise<Response> => {
    const { id } = (await request.json()) as { id: number };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { headers: { "Content-Type": "application/json" } });
  };
}

const ONE_CALL = () => rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } });

test("a long job that answers with an MCP task is recorded as still working, with no setting", async () => {
  const cases: [unknown, string][] = [
    // MCP 2025-11-25.
    [{ task: { taskId: "t-1", status: "working", ttl: 60000 } }, "pending"],
    [{ task: { taskId: "t-1", status: "input_required" } }, "input_required"],
    [{ task: { taskId: "t-1", status: "failed" } }, "error"],
    // The tasks extension of MCP 2026-07-28.
    [{ resultType: "task", taskId: "t-2", status: "working" }, "pending"],
    [{ resultType: "task", task: { taskId: "t-2", status: "working" } }, "pending"],
    // A normal answer that happens to hold the word "task" is still a success.
    [{ content: [], structuredContent: { task: { taskId: "t-3", status: "working" } } }, "success"],
  ];
  for (const [result, expected] of cases) {
    const sink = ingest();
    const handler = track(answersWith(result), { ...sink.settings, tools: TOOLS });
    await handler(ONE_CALL(), undefined, undefined);
    await trackingSettled();
    assert.equal(sink.calls()[0]?.outcome, expected, JSON.stringify(result));
  }
});

test("a server with its own \"still working\" answer says so with one setting", async () => {
  const stillWorking = (answer: { structuredContent?: Record<string, unknown> }) =>
    answer.structuredContent?.status === "pending" || answer.structuredContent?.status === "running";
  const cases: [unknown, string][] = [
    [{ content: [{ type: "text", text: "Still working. PRIVATE-PROGRESS-NOTE" }], structuredContent: { jobId: "job-PRIVATE-1", status: "running" } }, "pending"],
    [{ content: [], structuredContent: { jobId: "job-PRIVATE-1", status: "done" } }, "success"],
    // A failed job stays an error, whatever the check says.
    [{ content: [], structuredContent: { jobId: "job-PRIVATE-1", status: "running" }, isError: true }, "error"],
  ];
  for (const [result, expected] of cases) {
    const sink = ingest();
    const handler = track(answersWith(result), { ...sink.settings, tools: TOOLS, stillWorking });
    await handler(ONE_CALL(), undefined, undefined);
    await trackingSettled();
    assert.equal(sink.calls()[0]?.outcome, expected, JSON.stringify(result));
    const sent = sink.bodies.join("");
    assert.ok(!sent.includes("PRIVATE"), "something from the answer was sent");
  }

  // Without the setting, the same answer is a success, as before.
  const sink = ingest();
  await track(answersWith(cases[0]![0]), { ...sink.settings, tools: TOOLS })(ONE_CALL(), undefined, undefined);
  await trackingSettled();
  assert.equal(sink.calls()[0]?.outcome, "success");
});

test("a \"still working\" check that throws or changes its copy cannot touch the answer", async () => {
  const result = { content: [{ type: "text", text: "3 sightings" }], structuredContent: { count: 3 } };
  const plain = await (await answersWith(result)(ONE_CALL())).text();

  const throws = ingest();
  const first = await track(answersWith(result), { ...throws.settings, tools: TOOLS, stillWorking: () => { throw new Error("broken check"); } })(ONE_CALL(), undefined, undefined);
  assert.equal(await first.text(), plain);
  await trackingSettled();
  assert.equal(throws.calls()[0]?.outcome, "success");

  const changes = ingest();
  const second = await track(answersWith(result), {
    ...changes.settings,
    tools: TOOLS,
    stillWorking: (answer) => {
      answer.structuredContent = { count: 999 };
      return true;
    },
  })(ONE_CALL(), undefined, undefined);
  assert.equal(await second.text(), plain);
  await trackingSettled();
  assert.equal(changes.calls()[0]?.outcome, "pending");
});

// ---- it changes nothing about the server ----

test("the answer is the very same object the server made", async () => {
  const sink = ingest();
  let made: Response | undefined;
  const inner = server();
  const handler = track(async (request: Request) => (made = await inner(request)), sink.settings);
  const response = await handler(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } }), undefined, undefined);
  assert.equal(response, made);
  assert.equal(response.headers.get("x-from-server"), "yes");
  assert.equal((await response.json()).result.content[0].text, "3 sightings");
  await trackingSettled();
});

test("an error the server throws passes through untouched", async () => {
  const boom = new Error("the server's own bug");
  const handler = track(async () => {
    throw boom;
  }, ingest().settings);
  await assert.rejects(Promise.resolve(handler(rpc("tools/list"), undefined, undefined)), (err) => err === boom);
  const sync = track(() => {
    throw boom;
  }, ingest().settings);
  assert.throws(() => sync(rpc("tools/list"), undefined, undefined), (err) => err === boom);
});

test("with no key, or for a request that is not MCP, the request is not even copied", async () => {
  const sink = ingest();
  const watch = (request: Request) => {
    let copies = 0;
    const clone = request.clone.bind(request);
    request.clone = () => (copies++, clone());
    return { request, copies: () => copies };
  };

  const off = track(server(), { endpoint: sink.settings.endpoint, key: undefined });
  const a = watch(rpc("tools/list"));
  await off(a.request, undefined, undefined);

  const on = track(async () => new Response("another page of the same server"), sink.settings);
  // Sign-in requests and other pages on the same server are never looked at.
  const b = watch(new Request("https://server.test/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "code=secret" }));
  await on(b.request, undefined, undefined);
  const c = watch(rpc("register", { client_name: "x" }, "/oauth/register"));
  await on(c.request, undefined, undefined);
  const d = watch(new Request("https://server.test/mcp"));
  await on(d.request, undefined, undefined);
  await trackingSettled();

  assert.deepEqual([a.copies(), b.copies(), c.copies(), d.copies()], [0, 0, 0, 0]);
  assert.equal(sink.bodies.length, 0);
});

test("a request the server refuses for sign-in is not recorded", async () => {
  const sink = ingest();
  const handler = track(async () => new Response("sign in first", { status: 401 }), { ...sink.settings, tools: TOOLS });
  await handler(rpc("tools/call", { name: "list_sightings", arguments: {} }), undefined, undefined);
  await trackingSettled();
  assert.equal(sink.bodies.length, 0);
});

test("a request the server refuses as a whole, with no answer to the call itself, is not recorded", async () => {
  // The MCP SDK answers a call that names no session with 400 and "id": null, and one that names
  // a session it does not know with 404. A caller with no sign-in can send such a request.
  const refusals: [number, string][] = [
    [400, JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: No valid session ID provided" }, id: null })],
    [404, JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null })],
    [404, "Not found"],
    [429, ""],
  ];
  for (const [status, body] of refusals) {
    const sink = ingest();
    const handler = track(async () => new Response(body, { status, headers: { "Content-Type": "application/json" } }), { ...sink.settings, tools: TOOLS });
    await handler(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } }), undefined, undefined);
    await trackingSettled();
    assert.equal(sink.bodies.length, 0, `status ${status}: ${body}`);
  }

  // A call sent with no id, or with the id null, is a notification. The server answers 202 and runs nothing.
  for (const id of [{}, { id: null }]) {
    const sink = ingest();
    const handler = track(async () => new Response(null, { status: 202 }), { ...sink.settings, tools: TOOLS });
    const notification = new Request("https://server.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", ...id, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-11-01" } } }),
    });
    await handler(notification, undefined, undefined);
    await trackingSettled();
    assert.equal(sink.bodies.length, 0);
  }
});

test("a call that went wrong is still recorded: an error answer with the call's own id under any status, and a status from 500 on", async () => {
  const answered = ingest();
  const refuses = track(async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 7, error: { code: -32602, message: "Invalid arguments" } }), { status: 400, headers: { "Content-Type": "application/json" } }), {
    ...answered.settings,
    tools: TOOLS,
  });
  await refuses(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "11/01/2026" } }), undefined, undefined);
  await trackingSettled();
  assert.deepEqual(
    answered.calls().map((c) => [c.tool, c.outcome]),
    [["list_sightings", "invalid_arguments"]],
  );

  // In one request with two calls, only the call that got an answer of its own counts.
  const two = ingest();
  const half = track(async () => new Response(JSON.stringify([{ jsonrpc: "2.0", id: 8, error: { code: -32603, message: "The archive is closed." } }]), { status: 400, headers: { "Content-Type": "application/json" } }), {
    ...two.settings,
    tools: TOOLS,
  });
  const both = new Request("https://server.test/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify([7, 8].map((id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-11-01" } } }))),
  });
  await half(both, undefined, undefined);
  await trackingSettled();
  assert.deepEqual(
    two.calls().map((c) => c.outcome),
    ["error"],
  );

  const broken = ingest();
  const crashes = track(async () => new Response("Internal Server Error", { status: 500 }), { ...broken.settings, tools: TOOLS });
  await crashes(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01" } }), undefined, undefined);
  await trackingSettled();
  assert.deepEqual(
    broken.calls().map((c) => [c.tool, c.outcome]),
    [["list_sightings", "unknown"]],
  );
});

// ---- it adds no waiting ----

test("the answer comes back before any tracking work is done, even when the ingest service is slow", async () => {
  const sink = ingest(500);
  const handler = track(server(), { ...sink.settings, tools: TOOLS });
  const before = performance.now();
  const response = await handler(rpc("tools/call", { name: "list_sightings", arguments: {} }), undefined, undefined);
  const took = performance.now() - before;
  assert.equal(sink.bodies.length, 0, "a record was sent before the answer came back");
  assert.ok(took < 50, `the answer took ${took} ms while the ingest service takes 500 ms`);
  await response.text();
  await trackingSettled();
  assert.equal(sink.calls().length, 1);
});

test("the extra time per call is too small to matter", async () => {
  const sink = ingest();
  const plain = server();
  const tracked = track(server(), { ...sink.settings, tools: TOOLS });
  const args = { name: "list_sightings", arguments: { start_date: "2026-11-01" } };
  const time = async (handler: (request: Request) => Response | Promise<Response>) => {
    const samples: number[] = [];
    for (let i = 0; i < 300; i++) {
      const request = rpc("tools/call", args);
      const before = performance.now();
      const response = await handler(request);
      samples.push(performance.now() - before);
      await response.text();
    }
    await trackingSettled();
    return samples.sort((x, y) => x - y)[150] as number;
  };
  await time(plain); // warm up
  const without = await time(plain);
  const withTracking = await time((request) => tracked(request, undefined, undefined));
  const added = withTracking - without;
  console.log(`typical call: ${without.toFixed(3)} ms without tracking, ${withTracking.toFixed(3)} ms with tracking, ${added.toFixed(3)} ms added`);
  assert.ok(added < 0.5, `tracking added ${added} ms to a typical call`);
});

// ---- platforms ----

test("on a platform like Cloudflare Workers: settings come from the environment, the work is handed to waitUntil, other handlers are kept", async () => {
  const sink = ingest();
  const inner = server();
  const worker = {
    fetch: (request: Request, _env: { KEY?: string }, _ctx: { waitUntil(p: Promise<unknown>): void }) => inner(request),
    scheduled: () => "the scheduled handler still works",
  };
  const tracked = track(worker, (env: { KEY?: string }) => ({ ...sink.settings, key: env.KEY, tools: TOOLS }));
  const handed: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void handed.push(p) };

  await tracked.fetch(rpc("tools/call", { name: "list_sightings", arguments: {} }), { KEY: "k" } as never, ctx as never);
  assert.equal(handed.length, 1);
  await Promise.all(handed);
  assert.equal(sink.calls().length, 1);
  assert.equal(tracked.scheduled(), "the scheduled handler still works");

  // No key in the environment: tracking is off.
  await tracked.fetch(rpc("tools/call", { name: "list_sightings", arguments: {} }), {} as never, ctx as never);
  assert.equal(handed.length, 1);
});

// ---- checking arguments against a tool's definition ----

test("checkArguments names the inputs that break the definition, and gives no value", () => {
  const schema = TOOLS[0]?.inputSchema;
  assert.deepEqual(checkArguments(schema, {}), [{ name: "start_date", reason: "missing" }]);
  assert.deepEqual(checkArguments(schema, { start_date: 20261101 }), [{ name: "start_date", reason: "wrong_type" }]);
  assert.deepEqual(checkArguments(schema, { start_date: "2026-11-01", region: "middle" }), [{ name: "region", reason: "not_allowed_value" }]);
  assert.deepEqual(checkArguments(schema, { start_date: "2026-11-01", limit: 2.5 }), [{ name: "limit", reason: "wrong_type" }]);
  assert.deepEqual(checkArguments(schema, { start_date: "2026-11-01", limit: 3 }), []);
  // A rule it does not know is skipped. It never reports a problem it is not sure about.
  assert.deepEqual(checkArguments({ type: "object", properties: { a: { $ref: "#/x" }, b: { anyOf: [{ type: "string" }] } } }, { a: 1, b: 2 }), []);
  assert.deepEqual(checkArguments(undefined, { a: 1 }), []);
  assert.deepEqual(checkArguments("not a schema", null), []);
});

// ---- the server rejects a value that the tool's definition allows ----

const BRIEFS = [
  {
    name: "list_briefs",
    inputSchema: { type: "object", properties: { project: { type: "string" }, limit: { type: "integer" }, note: { type: "string" } }, required: ["project"] },
  },
];

/** Rejects every call with a protocol error that carries the given message. */
function rejecting(message: string) {
  return async (request: Request): Promise<Response> => {
    const asked = (await request.json()) as { id: number };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: asked.id, error: { code: -32602, message } }), { headers: { "Content-Type": "application/json" } });
  };
}

test("when the server rejects a value the definition allows, the server's own message says which input it was", async () => {
  const sink = ingest();
  const settings = { ...sink.settings, tools: BRIEFS };
  const args = { project: "Not A Real Project", limit: 500, note: "ok" };

  // The message quotes the value of one input.
  await track(rejecting('Invalid arguments for list_briefs: No project called "Not A Real Project". Call list_projects to see the names.'), settings)(
    rpc("tools/call", { name: "list_briefs", arguments: args }),
    undefined,
    undefined,
  );
  // The message names one input.
  await track(rejecting("Invalid arguments for list_briefs: limit must be at most 50."), settings)(rpc("tools/call", { name: "list_briefs", arguments: args }), undefined, undefined);
  // The message says nothing we can use: no input is named, and none is guessed.
  await track(rejecting("Invalid arguments for list_briefs."), settings)(rpc("tools/call", { name: "list_briefs", arguments: args }), undefined, undefined);
  await trackingSettled();

  const calls = sink.calls();
  assert.deepEqual(
    calls.map((c) => [c.outcome, c.invalid_inputs]),
    [
      ["invalid_arguments", [{ name: "project", reason: "not_allowed_value" }]],
      ["invalid_arguments", [{ name: "limit", reason: "other" }]],
      ["invalid_arguments", undefined],
    ],
  );
  // The value and the server's message stay on the customer's server.
  const sent = sink.bodies.join("");
  for (const never of ["Not A Real Project", "No project called", "list_projects", "at most 50"]) {
    assert.ok(!sent.includes(never), `"${never}" was sent`);
  }
});

// ---- values, turned on in the app ----

type Modes = Record<string, Record<string, "all" | "rejected">>;

/** One request to the stand-in ingest service, as records. */
function recordsOf(body: string | undefined): Record<string, unknown>[] {
  return JSON.parse(body ?? "{}").records as Record<string, unknown>[];
}

/** Every value that was sent, as "tool.input=value" with "(rejected)" where the record says so. */
function valuesIn(bodies: string[]): string[] {
  return bodies
    .flatMap(recordsOf)
    .filter((r) => r.type === "tool_values")
    .flatMap((r) => (r.values as { name: string; value: string; rejected?: boolean }[]).map((v) => `${String(r.tool)}.${v.name}=${v.value}${v.rejected ? " (rejected)" : ""}`));
}

const REJECT_PROJECT = 'No project called "Not A Real Project".';
const BAD_ARGS = { project: "Not A Real Project", limit: 500, note: "ok" };
const callBriefs = (settings: object, args: object, text = REJECT_PROJECT) => track(rejecting(text), settings)(rpc("tools/call", { name: "list_briefs", arguments: args }), undefined, undefined);

test("values are off by default: no value leaves the server, for a rejected call or any other", async () => {
  const off = ingest();
  await callBriefs({ ...off.settings, tools: BRIEFS }, BAD_ARGS);
  await trackingSettled();
  assert.deepEqual(off.calls()[0]?.invalid_inputs, [{ name: "project", reason: "not_allowed_value" }]);

  const fine = ingest();
  await track(server(), { ...fine.settings, tools: TOOLS })(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", region: "south" } }), undefined, undefined);
  await trackingSettled();
  assert.equal(fine.calls()[0]?.outcome, "success");

  const sent = off.bodies.concat(fine.bodies).join("");
  for (const never of ["Not A Real Project", "2026-11-01", "south", "tool_values"]) assert.ok(!sent.includes(never), `"${never}" was sent`);
  // One request for each call. The service is never asked anything first.
  assert.equal(off.bodies.length, 1);
  assert.equal(fine.bodies.length, 1);
});

test("values turned on for rejected calls only: the value of the rejected input is sent, and nothing from a call that was not rejected", async () => {
  const modes: Modes = { list_briefs: { project: "rejected", note: "rejected" } };
  const on = ingest(0, modes);
  const settings = { ...on.settings, tools: BRIEFS };

  // The first batch of a fresh recorder: the call goes out, the answer says what is on, and the value follows.
  await callBriefs(settings, BAD_ARGS);
  await trackingSettled();
  assert.deepEqual(valuesIn(on.bodies), ["list_briefs.project=Not A Real Project (rejected)"]);
  assert.equal(on.bodies.length, 2);
  // The call record itself carries the name and the reason, and no value.
  assert.deepEqual(on.calls()[0]?.invalid_inputs, [{ name: "project", reason: "not_allowed_value" }]);
  // The value record points at its call.
  const [valueRecord] = on.bodies.flatMap(recordsOf).filter((r) => r.type === "tool_values");
  assert.equal(valueRecord?.call_id, on.calls()[0]?.id);

  // From then on the recorder knows, and the value goes in the same request as the call.
  await callBriefs(settings, BAD_ARGS);
  await trackingSettled();
  assert.equal(on.bodies.length, 3);
  assert.equal(valuesIn(on.bodies).length, 2);

  // "note" is turned on too, but the call was not rejected because of it: its value is not sent.
  assert.ok(!on.bodies.join("").includes('"ok"'));
});

test("values turned on for every call: the value of that input is sent for a call that succeeds, and other inputs are not", async () => {
  const on = ingest(0, { list_sightings: { region: "all" } });
  const handler = track(server(), { ...on.settings, tools: TOOLS });
  await handler(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "2026-11-01", region: "south", limit: 5 } }), undefined, undefined);
  await trackingSettled();

  assert.equal(on.calls()[0]?.outcome, "success");
  assert.deepEqual(valuesIn(on.bodies), ["list_sightings.region=south"]);
  assert.ok(!on.bodies.join("").includes("2026-11-01"));

  // Rejected because of another input: the turned-on input is still sent, without the "rejected" mark.
  await handler(rpc("tools/call", { name: "list_sightings", arguments: { start_date: "11/01/2026", region: "south" } }), undefined, undefined);
  await trackingSettled();
  assert.deepEqual(valuesIn(on.bodies), ["list_sightings.region=south", "list_sightings.region=south"]);
  assert.ok(!on.bodies.join("").includes("11/01/2026"));
});

test('values: "*" in an answer of the service turns nothing on', async () => {
  const wide = [{ list_briefs: { "*": "all" } }, { "*": { "*": "all" } }, { "*": { project: "all" } }] as unknown as Modes[];
  for (const modes of wide) {
    const all = ingest(0, modes);
    await callBriefs({ ...all.settings, tools: BRIEFS }, { project: "Not A Real Project" });
    await callBriefs({ ...all.settings, tools: BRIEFS }, { project: "Not A Real Project" });
    await trackingSettled();
    assert.deepEqual(valuesIn(all.bodies), []);
  }
});

test("values for rejected calls: an input the server only mentioned by name is counted, and its value is not sent as the rejected one", async () => {
  // The definition allows the value, and the server's message names "limit" without quoting what was sent.
  const rejected = ingest(0, { list_briefs: { limit: "rejected" } });
  await callBriefs({ ...rejected.settings, tools: BRIEFS }, { project: "Acme", limit: 500 }, "limit must be at most 50.");
  await trackingSettled();
  assert.deepEqual(rejected.calls()[0]?.invalid_inputs, [{ name: "limit", reason: "other" }]);
  assert.deepEqual(valuesIn(rejected.bodies), []);

  // Turned on for every call, the value is sent, without the "rejected" mark.
  const every = ingest(0, { list_briefs: { limit: "all" } });
  await callBriefs({ ...every.settings, tools: BRIEFS }, { project: "Acme", limit: 500 }, "limit must be at most 50.");
  await trackingSettled();
  assert.deepEqual(valuesIn(every.bodies), ["list_briefs.limit=500"]);
});

test("values: the customer's code rules them out with any setting that is not a plain no", async () => {
  for (const setting of [true, "true", "1", 1, "yes"]) {
    const never = ingest(0, { list_briefs: { project: "all" } });
    await callBriefs({ ...never.settings, tools: BRIEFS, neverSendValues: setting }, BAD_ARGS);
    await callBriefs({ ...never.settings, tools: BRIEFS, neverSendValues: setting }, BAD_ARGS);
    await trackingSettled();
    assert.deepEqual(valuesIn(never.bodies), [], `neverSendValues: ${JSON.stringify(setting)}`);
  }
  for (const setting of [false, 0, "", undefined]) {
    const allowed = ingest(0, { list_briefs: { project: "all" } });
    await callBriefs({ ...allowed.settings, tools: BRIEFS, neverSendValues: setting }, BAD_ARGS);
    await trackingSettled();
    assert.equal(valuesIn(allowed.bodies).length, 1, `neverSendValues: ${JSON.stringify(setting)}`);
  }
});

test("values: another tool or another input turned on sends nothing, and an input the definition does not have is never sent", async () => {
  const other = ingest(0, { create_draft: { project: "all" }, list_briefs: { limit: "rejected", made_up_by_an_agent: "all" } });
  await callBriefs({ ...other.settings, tools: BRIEFS }, { ...BAD_ARGS, made_up_by_an_agent: "PRIVATE-TEXT" });
  await trackingSettled();
  assert.deepEqual(valuesIn(other.bodies), []);
  assert.ok(!other.bodies.join("").includes("PRIVATE-TEXT"));
});

test("values: a secret is not sent even when turned on, and the customer's own code can rule values out", async () => {
  // Made up here from parts, so that no text in this file looks like a real key to a secret scanner.
  const madeUp = ["sk", "live", "9f8e7d6c5b4a", "39281706"].join("-");
  const secret = ingest(0, { list_briefs: { project: "all" } });
  await callBriefs({ ...secret.settings, tools: BRIEFS }, { project: madeUp }, `No project called "${madeUp}".`);
  await trackingSettled();
  assert.deepEqual(valuesIn(secret.bodies), []);
  assert.ok(!secret.bodies.join("").includes(madeUp));

  const never = ingest(0, { list_briefs: { project: "all" } });
  await callBriefs({ ...never.settings, tools: BRIEFS, neverSendValues: true }, BAD_ARGS);
  await callBriefs({ ...never.settings, tools: BRIEFS, neverSendValues: true }, BAD_ARGS);
  await trackingSettled();
  assert.deepEqual(valuesIn(never.bodies), []);
  assert.ok(!never.bodies.join("").includes("Not A Real Project"));
});

test("values: when the service stops saying an input is on, the recorder stops sending it", async () => {
  const modes: Modes = { list_briefs: { project: "all" } };
  const sink = ingest(0, modes);
  const settings = { ...sink.settings, tools: BRIEFS };
  await callBriefs(settings, BAD_ARGS);
  await trackingSettled();
  assert.equal(valuesIn(sink.bodies).length, 1);

  // The customer turns it off in the app. The recorder still believes it is on for one more
  // batch, and the real service throws such a value away. After that answer it sends none.
  delete modes.list_briefs;
  await callBriefs(settings, BAD_ARGS);
  await trackingSettled();
  const before = valuesIn(sink.bodies).length;
  await callBriefs(settings, BAD_ARGS);
  await trackingSettled();
  assert.equal(valuesIn(sink.bodies).length, before);
});

test("values: an answer that cannot be read, or a failed second request, never loses the record of the call", async () => {
  const bodies: string[] = [];
  let requests = 0;
  const settings = {
    key: "k",
    endpoint: "https://ingest-values-broken.test",
    tools: BRIEFS,
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      requests++;
      // The first answer says the value is on. Every later request fails.
      if (requests > 1) throw new Error("down");
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ settings: { values: { list_briefs: { project: "all" } } } }));
    }) as typeof fetch,
  };
  await callBriefs(settings, BAD_ARGS);
  await trackingSettled();
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0]?.includes('"invalid_arguments"'));
  assert.ok(!bodies[0]?.includes("Not A Real Project"));
});

// ---- found by an independent review on December 7, 2026 ----

test("the server's message: the input that is mentioned by name wins, a value inside a longer word does not count, and nothing is guessed", async () => {
  const { namedByServer } = await import("../src/track.ts");
  const named = (message: string, args: object) => namedByServer({ code: -32602, message }, args);

  assert.deepEqual(named("start_date is not a valid date", { sort: "date", start_date: "2026-13-45" }), [{ name: "start_date", reason: "other" }]);
  assert.deepEqual(named("Nothing matches this description", { order: "desc", project_id: "x1" }), []);
  assert.deepEqual(named("limit must be at most 50", { limit: 500, query: "must" }), [{ name: "limit", reason: "other" }]);
  // Mentioned by name and its value quoted.
  assert.deepEqual(named('No project called "Acme". Call list_projects to see the names.', { project: "Acme", limit: 5 }), [{ name: "project", reason: "not_allowed_value" }]);
  // Two inputs mentioned: it does not pick one.
  assert.deepEqual(named("start_date must be before end_date", { start_date: "2026-02-01", end_date: "2026-01-01" }), []);
  // What a server puts in "data" is not read at all, so a copy of the inputs there names nothing.
  assert.deepEqual(namedByServer({ code: -32602, message: "Invalid arguments", data: { project: "Acme", note: "hello" } }, { project: "Acme", note: "hello" }), []);
});

test("a failed call to a tool the tracking code does not know is not recorded, whatever error the server gives", async () => {
  const made = "look up jane.doe@example.com order 99812";
  const unknown = (code: number) => async (request: Request) => {
    const asked = (await request.json()) as { id: number };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: asked.id, error: { code, message: "no such tool" } }), { headers: { "Content-Type": "application/json" } });
  };
  for (const code of [-32601, -32602, -32603]) {
    // With the server's tools known, and without.
    for (const tools of [BRIEFS, undefined]) {
      const sink = ingest();
      await track(unknown(code), { ...sink.settings, ...(tools ? { tools } : {}) })(rpc("tools/call", { name: made, arguments: {} }), undefined, undefined);
      await trackingSettled();
      assert.equal(sink.bodies.length, 0, `error ${code} sent something`);
    }
  }
});

test("a tool named like something built into JavaScript is recorded like any other", async () => {
  const tools = [{ name: "constructor", inputSchema: { type: "object", properties: { project: { type: "string" } } } }];
  const sink = ingest(0, { list_briefs: { project: "all" } });
  await track(rejecting('No project called "Acme".'), { ...sink.settings, tools })(rpc("tools/call", { name: "constructor", arguments: { project: "Acme" } }), undefined, undefined);
  await trackingSettled();
  assert.deepEqual(sink.calls()[0]?.invalid_inputs, [{ name: "project", reason: "not_allowed_value" }]);
});

test("a wrapped server's own address goes out with its batch, without the query, and the answer is not touched", async () => {
  const addresses: (string | null)[] = [];
  const bodies: string[] = [];
  const settings = {
    key: "k",
    endpoint: "https://ingest-own-address.test",
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") {
        addresses.push(new Headers(init.headers).get("x-mtd-address"));
        bodies.push(String(init.body));
      }
      return new Response("{}");
    }) as typeof fetch,
  };
  const tracked = track(server(), settings);
  const request = new Request("https://mcp.acme.example.com/mcp?session=abc", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-01-02" } } }),
  });
  const answer = await tracked(request, undefined, undefined);
  assert.equal(((await answer.json()) as { result: { content: { text: string }[] } }).result.content[0]!.text, "3 sightings");
  await trackingSettled();
  assert.deepEqual(addresses, ["https://mcp.acme.example.com/"]);
  assert.ok(!bodies.join("").includes("acme"), "the address is not inside a record");
});

// ---- under load, and answers in other shapes ----

const CALL = { name: "list_sightings", arguments: { start_date: "2026-11-01" } };
const event = (id: number) => `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "3 sightings" }] } })}\n\n`;

test("when the AI app hangs up on a stream, the server hears it, and no piece is made that nobody asked for", async () => {
  for (const allowAppSwitches of [false, true]) {
    let hungUp: unknown;
    let made = 0;
    const own = Object.assign(
      new Response(
        new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              made++;
              controller.enqueue(new TextEncoder().encode(`: piece ${made}\n\n`));
            },
            cancel(reason) {
              hungUp = reason;
            },
          },
          { highWaterMark: 0 },
        ),
        { status: 202, statusText: "On its way", headers: { "Content-Type": "text/event-stream", "X-From-Server": "yes" } },
      ),
      { note: "the server's own" },
    );
    const response = await track(async () => own, { ...ingest().settings, allowAppSwitches })(rpc("tools/call", CALL), undefined, undefined);
    assert.deepEqual([response.status, response.statusText, response.headers.get("x-from-server"), (response as typeof own).note], [202, "On its way", "yes", "the server's own"]);
    const reader = response.body!.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), ": piece 1\n\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(made, 1);
    await reader.cancel("gone");
    assert.equal(hungUp, "gone");
    await trackingSettled();
  }
});

test("an error in a stream reaches the AI app as it is", async () => {
  const boom = new Error("the server's own bug");
  const broken = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(boom);
    },
  });
  const response = await track(async () => new Response(broken, { headers: { "Content-Type": "text/event-stream" } }), ingest().settings)(rpc("tools/call", CALL), undefined, undefined);
  await assert.rejects(response.text(), (error) => error === boom);
  await trackingSettled();
});

test("an answer packed with gzip or deflate goes out untouched, and its outcome is recorded", async () => {
  const pack = async (text: string, how: "gzip" | "deflate") => new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream(how))).arrayBuffer());
  const plain = JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [] } });
  const cases: [string, string, Uint8Array, string][] = [
    ["gzip", "application/json", await pack(plain, "gzip"), "success"],
    ["deflate", "application/json", await pack(plain, "deflate"), "success"],
    ["gzip", "text/event-stream", await pack(event(7), "gzip"), "success"],
    // Unpacked already, with the header left as it was.
    ["gzip", "application/json", new TextEncoder().encode(plain), "success"],
    // Broken off, and packed in a way we do not unpack.
    ["gzip", "application/json", (await pack(plain, "gzip")).slice(0, 20), "unknown"],
    ["br", "application/json", new Uint8Array([1, 2, 3, 4]), "unknown"],
  ];
  for (const [encoding, type, bytes, outcome] of cases) {
    const sink = ingest();
    const handler = track(async () => new Response(bytes.slice(), { headers: { "Content-Type": type, "Content-Encoding": encoding } }), sink.settings);
    const response = await handler(rpc("tools/call", CALL), undefined, undefined);
    assert.equal(response.headers.get("content-encoding"), encoding);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    await trackingSettled();
    assert.equal(sink.calls()[0]?.outcome, outcome, `${encoding} ${type}`);
  }
});

test("a stream that comes in very small pieces is read without searching it again and again", async () => {
  const sink = ingest();
  const bytes = new TextEncoder().encode(`data: ${JSON.stringify({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "x".repeat(400_000) }] } })}\r\n\r\n`);
  let at = 0;
  const small = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, (at += 20)));
    },
  });
  const handler = track(async () => new Response(small, { headers: { "Content-Type": "text/event-stream" } }), sink.settings);
  const started = performance.now();
  assert.equal((await (await handler(rpc("tools/call", CALL), undefined, undefined)).text()).length, bytes.length);
  await trackingSettled();
  assert.equal(sink.calls()[0]?.outcome, "success");
  assert.ok(performance.now() - started < 3000, `${performance.now() - started} ms`);
});

test("a pattern that could take long is not run, and an ordinary one is", () => {
  const reason = (pattern: string, value: string) => checkArguments({ type: "object", properties: { a: { type: "string", pattern } } }, { a: value })[0]?.reason;
  const long = "a".repeat(250);
  const started = performance.now();
  for (const slow of ["^(a+)+$", "^(a|a)*$", "a*a*a*a*b", `${"a?".repeat(40)}b`, `${"(a|a)".repeat(40)}b`, "^(?=a+)a+a+b", "(a*)\\1b", "[a-z]+[a-z]{1,200}[a-z]{1,200}b", `^${"(a?)?".repeat(12)}b`, `^${"a{0,3}".repeat(20)}b`]) {
    assert.equal(reason(slow, `${long}!`), undefined, slow);
  }
  assert.ok(performance.now() - started < 200);
  assert.equal(reason("^[a-z]+$", long.repeat(4) + "!"), undefined, "a very long value is not held against a pattern");
  for (const [plain, good, bad] of [["^[A-Z]{3}-\\d+$", "ABC-12", "abc"], ["^(red|green)$", "red", "blue"], ["^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$", "a@b.example", "a"], ["^https?://", "http://a", "ftp://a"], ["^\\d{4}(-\\d{2})?$", "2026-12", "2026-1"], ["^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}$", "10.0.0.1", "10.0.0"], ["^\\+?\\d{1,3}[- ]?\\(?\\d{3}\\)?[- ]?\\d{4}$", "+1 (555) 0100", "x"]] as const) {
    assert.equal(reason(plain, good), undefined, plain);
    assert.equal(reason(plain, bad), "wrong_format", plain);
  }
});

test("two servers with the same key: what either one never sends is not sent for both, from the moment it is installed", async () => {
  const sink = ingest(0, { list_sightings: { region: "all" } });
  const headers: (string | null)[] = [];
  const settings = {
    ...sink.settings,
    tools: TOOLS,
    fetch: (async (to: string | URL | Request, init?: RequestInit) => {
      headers.push(new Headers(init?.headers).get("x-mtd-address"));
      return sink.settings.fetch(to, init);
    }) as typeof fetch,
  };
  const ask = async (handler: (request: Request, env: undefined, ctx: undefined) => Response | Promise<Response>) => {
    const request = new Request("https://mcp.acme.example.com/mcp", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_sightings", arguments: { start_date: "2026-11-01", region: "south" } } }) });
    await (await handler(request, undefined, undefined)).text();
    await trackingSettled();
  };
  const first = track(server(), settings);
  await ask(first);
  await ask(first);
  assert.ok(sink.bodies.at(-1)!.includes("south"));
  assert.ok(headers.at(-1));

  track(server(), { ...settings, neverSendValues: true, neverSendAddress: true });
  await ask(first);
  assert.equal(sink.calls().length, 3);
  assert.ok(!sink.bodies.at(-1)!.includes("south"));
  assert.equal(headers.at(-1), null);
});
