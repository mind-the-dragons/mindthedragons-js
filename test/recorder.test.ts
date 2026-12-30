import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRecorder, stableJson, toolVersion, type ToolDefinition } from "../src/recorder.ts";

const SIGHTINGS: ToolDefinition = {
  name: "list_sightings",
  description: "List dragon sightings.",
  inputSchema: { type: "object", properties: { start_date: { type: "string" }, region: { type: "string" } }, required: ["start_date"] },
};

/** A stand-in for the ingest service. It keeps every body it receives. */
function fakeIngest(answer: (bodies: string[]) => Response | Promise<Response> = () => new Response("{}")) {
  const bodies: string[] = [];
  const headers: Headers[] = [];
  const fetch = async (_address: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init?.body));
    headers.push(new Headers(init?.headers));
    return answer(bodies);
  };
  const records = () => bodies.flatMap((body) => JSON.parse(body).records as Record<string, unknown>[]);
  return { fetch: fetch as typeof globalThis.fetch, bodies, headers, records };
}

test("a rejected call sends the name of the input and the reason, and nothing else about it", async () => {
  const ingest = fakeIngest();
  const recorder = createRecorder({ key: "k1", endpoint: "http://ingest.test/", tools: [SIGHTINGS], fetch: ingest.fetch });
  recorder.record({
    tool: "list_sightings",
    outcome: "invalid_arguments",
    failureKind: "validation",
    invalidInputs: [{ name: "start_date", reason: "wrong_format" }],
    durationMs: 12.4,
    time: new Date("2026-11-23T12:00:00Z"),
  });
  await recorder.flush();

  const [definition, call] = ingest.records();
  assert.equal(ingest.headers[0]?.get("authorization"), "Bearer k1");
  assert.deepEqual(definition, {
    v: 1,
    type: "tool_definition",
    id: definition?.id,
    time: "2026-11-23T12:00:00.000Z",
    tool: "list_sightings",
    tool_version: await toolVersion(SIGHTINGS),
    inputs: ["start_date", "region"],
    required: ["start_date"],
  });
  assert.deepEqual(call, {
    v: 1,
    type: "tool_call",
    id: call?.id,
    time: "2026-11-23T12:00:00.000Z",
    tool: "list_sightings",
    tool_version: await toolVersion(SIGHTINGS),
    outcome: "invalid_arguments",
    failure_kind: "validation",
    invalid_inputs: [{ name: "start_date", reason: "wrong_format" }],
    duration_ms: 12,
  });
});

test("an input name that is not in the tool's definition is counted and never sent", async () => {
  const ingest = fakeIngest();
  const recorder = createRecorder({ key: "k1", endpoint: "http://ingest.test", tools: [SIGHTINGS], fetch: ingest.fetch });
  recorder.record({
    tool: "list_sightings",
    outcome: "invalid_arguments",
    invalidInputs: [
      { name: "my password is hunter2", reason: "other" },
      { name: "secret_note", reason: "NEVER-SEND-THIS-VALUE-12345" },
      { name: "region", reason: "something we do not know" },
    ],
  });
  recorder.record({ tool: "a_tool_we_were_not_told_about", outcome: "invalid_arguments", invalidInputs: [{ name: "id", reason: "missing" }] });
  await recorder.flush();

  const sent = ingest.bodies.join("");
  for (const never of ["hunter2", "secret_note", "NEVER-SEND", "something we do not know"]) {
    assert.ok(!sent.includes(never), `"${never}" was sent`);
  }
  const calls = ingest.records().filter((r) => r.type === "tool_call");
  assert.deepEqual(calls[0]?.invalid_inputs, [{ name: "region", reason: "other" }]);
  assert.equal(calls[0]?.invalid_inputs_not_in_definition, 2);
  assert.equal(calls[1]?.invalid_inputs, undefined);
  assert.equal(calls[1]?.invalid_inputs_not_in_definition, 1);
  assert.equal(calls[1]?.tool_version, undefined);
});

test("a tool's definition goes with every batch, with the same id until the definition changes", async () => {
  const ingest = fakeIngest();
  const recorder = createRecorder({ key: "k1", endpoint: "http://ingest.test", tools: [SIGHTINGS], fetch: ingest.fetch });
  recorder.record({ tool: "list_sightings", outcome: "success" });
  recorder.record({ tool: "list_sightings", outcome: "success" });
  await recorder.flush();
  recorder.record({ tool: "list_sightings", outcome: "success" });
  await recorder.flush();
  let definitions = ingest.records().filter((r) => r.type === "tool_definition");
  // Once per batch, not once per call. The id is the same, so the ingest service stores it once.
  assert.equal(definitions.length, 2);
  assert.equal(definitions[0]?.id, definitions[1]?.id);
  assert.equal(definitions[0]?.id, `def-${await toolVersion(SIGHTINGS)}`);
  // In every batch the definition comes before the calls that need it.
  for (const body of ingest.bodies) assert.equal(JSON.parse(body).records[0].type, "tool_definition");

  const changed = { ...SIGHTINGS, description: "List dragon sightings from a start date, written as year-month-day." };
  recorder.setTools([changed]);
  recorder.record({ tool: "list_sightings", outcome: "success" });
  await recorder.flush();
  definitions = ingest.records().filter((r) => r.type === "tool_definition");
  assert.equal(definitions.length, 3);
  assert.notEqual(definitions[0]?.id, definitions[2]?.id);
});

test("a send that fails because the service is still starting is tried once more, with the same record ids", async () => {
  const ingest = fakeIngest((bodies) => (bodies.length === 1 ? new Response("starting", { status: 503 }) : new Response("{}")));
  const recorder = createRecorder({ key: "k1", endpoint: "http://ingest.test", tools: [SIGHTINGS], fetch: ingest.fetch });
  recorder.record({ tool: "list_sightings", outcome: "success" });
  await recorder.flush();
  assert.equal(ingest.bodies.length, 2);
  assert.equal(ingest.bodies[0], ingest.bodies[1]);
  assert.equal(recorder.dropped(), 0);
});

test("a refusal such as a wrong key is not tried again", async () => {
  const ingest = fakeIngest(() => new Response("no", { status: 401 }));
  const recorder = createRecorder({ key: "wrong", endpoint: "http://ingest.test", tools: [SIGHTINGS], fetch: ingest.fetch });
  recorder.record({ tool: "list_sightings", outcome: "success" });
  await recorder.flush();
  assert.equal(ingest.bodies.length, 1);
  assert.equal(recorder.dropped(), 1);
});

test("the fingerprint does not depend on the order of the keys", async () => {
  const a = { name: "t", inputSchema: { type: "object", properties: { a: {}, b: {} } } };
  const b = { inputSchema: { properties: { b: {}, a: {} }, type: "object" }, name: "t" };
  assert.equal(stableJson(a), stableJson(b));
  assert.equal(await toolVersion(a), await toolVersion(b));
  assert.match(await toolVersion(a), /^[0-9a-f]{16}$/);
});

test("when the ingest service refuses, nothing is thrown and the records are counted as dropped", async () => {
  const ingest = fakeIngest(() => new Response("no", { status: 401 }));
  const recorder = createRecorder({ key: "wrong", endpoint: "http://ingest.test", tools: [SIGHTINGS], fetch: ingest.fetch });
  recorder.record({ tool: "list_sightings", outcome: "success" });
  await recorder.flush();
  assert.equal(recorder.dropped(), 1);
});

test("when the ingest service cannot be reached, nothing is thrown", async () => {
  const recorder = createRecorder({ key: "k1", endpoint: "http://127.0.0.1:1", tools: [SIGHTINGS], timeoutMs: 500 });
  recorder.record({ tool: "list_sightings", outcome: "success" });
  await recorder.flush();
  assert.equal(recorder.dropped(), 1);
});

test("when the ingest service never answers, flush gives up after the time limit", async () => {
  // A real server that accepts the connection and then stays silent.
  const silent = http.createServer(() => {});
  await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
  const port = (silent.address() as { port: number }).port;
  try {
    const recorder = createRecorder({ key: "k1", endpoint: `http://127.0.0.1:${port}`, tools: [SIGHTINGS], timeoutMs: 200 });
    const before = performance.now();
    recorder.record({ tool: "list_sightings", outcome: "success" });
    const recordTook = performance.now() - before;
    await recorder.flush();
    const flushTook = performance.now() - before;
    assert.ok(recordTook < 20, `record() took ${recordTook} ms`);
    assert.ok(flushTook < 1500, `flush() took ${flushTook} ms`);
    assert.equal(recorder.dropped(), 1);
  } finally {
    silent.closeAllConnections();
    await new Promise((resolve) => silent.close(resolve));
  }
});

test("record() never throws, whatever it is given", () => {
  const recorder = createRecorder({ key: "k1", endpoint: "http://ingest.test", fetch: fakeIngest().fetch });
  // Deliberately wrong shapes, as a server with a mistake in its own code might pass.
  recorder.record({ tool: "x", outcome: "success", invalidInputs: null as never });
  recorder.record(null as never);
  recorder.setTools(null as never);
  recorder.setTools([{ name: "x", inputSchema: "not an object" }]);
});

test("safeValue: every case in the list that the ingest service's filter is checked against too", async () => {
  const { safeValue } = await import("../src/recorder.ts");
  const { readFileSync } = await import("node:fs");
  const list = JSON.parse(readFileSync(new URL("./cases/safe-value-cases.json", import.meta.url), "utf8")) as { cases: { name: string; parts: string[]; want: string | null }[] };
  assert.ok(list.cases.length > 100);
  for (const one of list.cases) {
    const value = one.parts.join("");
    assert.equal(safeValue(one.name, value) ?? null, one.want, `${one.name}: ${JSON.stringify(value)}`);
  }
  // Numbers and true or false are sent as text. Lists and objects are never sent.
  assert.equal(safeValue("limit", 500), "500");
  assert.equal(safeValue("flag", true), "true");
  assert.equal(safeValue("project", ["a"]), undefined);
  assert.equal(safeValue("project", { a: 1 }), undefined);
  assert.equal(safeValue("project", null), undefined);
});

test("safeValue: a very long value cannot keep the server busy", async () => {
  const { safeValue } = await import("../src/recorder.ts");
  const hostile = ["https://a.test/?".repeat(10_000), "www.".repeat(40_000), "a://".repeat(40_000), `https://${"/".repeat(100_000)}`, "password=".repeat(20_000), "_key".repeat(40_000), "Bearer ".repeat(20_000), `${"!".repeat(100_000)}a`];
  for (const long of ["a".repeat(200_000), "a.a.".repeat(50_000), "eyJ".repeat(70_000), `${"x".repeat(100_000)}@`, "abcdefg-".repeat(25_000), ...hostile]) {
    const started = performance.now();
    safeValue("project", long);
    assert.ok(performance.now() - started < 100, `a long value took ${Math.round(performance.now() - started)} ms`);
  }
});

test("a tool name that is not a plain name is never sent, and an app name with special characters does not lose the record", async () => {
  const sink = fakeIngest();
  const recorder = createRecorder({ key: "k", endpoint: "https://ingest.test", tools: [SIGHTINGS], fetch: sink.fetch as typeof fetch });
  recorder.record({ tool: "please email bob@example.com the Q3 numbers", outcome: "error" });
  recorder.record({ tool: "list_sightings", outcome: "success", client: "Näme with ünicode 通义灵码" });
  recorder.record({ tool: "list_sightings", outcome: "success", client: "通义灵码" });
  await recorder.flush();

  const sent = sink.bodies.join("");
  assert.ok(!sent.includes("bob@example.com"));
  const calls = (JSON.parse(sink.bodies[0] ?? "{}").records as Record<string, unknown>[]).filter((r) => r.type === "tool_call");
  assert.equal(calls.length, 2);
  // Only plain printable characters are kept, which is what the ingest service accepts.
  assert.equal(calls[0]?.client, "Nme with nicode");
  assert.equal(calls[1]?.client, undefined);
});

// ---- values: found by the second independent review, December 8, 2026 ----

const BRIEFS_TOOL: ToolDefinition = { name: "list_briefs", inputSchema: { type: "object", properties: { project: { type: "string" }, note: { type: "string" } } } };

/** A stand-in ingest service that says "project" of "list_briefs" is on for every call, until told otherwise. */
function ingestWithValues() {
  const state = { on: true };
  const sink = fakeIngest(() => new Response(JSON.stringify({ settings: { values: state.on ? { list_briefs: { project: "all" } } : {} } })));
  const kinds = () => sink.bodies.map((body) => (JSON.parse(body).records as { type: string }[]).map((r) => r.type).join(","));
  return { ...sink, state, kinds };
}

test("values: what the service said is trusted for a minute only, so an input that was turned off is not sent hours later", async () => {
  const sink = ingestWithValues();
  let clock = 0;
  const recorder = createRecorder({ key: "k", endpoint: "https://ingest.test", tools: [BRIEFS_TOOL], fetch: sink.fetch as typeof fetch, now: () => clock });
  const call = async () => {
    recorder.record({ tool: "list_briefs", outcome: "success", inputs: { project: "Acme" } });
    await recorder.flush();
  };

  await call(); // The first call: the answer says it is on, and the value follows in a second request.
  await call(); // Moments later the value goes along with the call.
  assert.deepEqual(sink.kinds(), ["tool_definition,tool_call", "tool_definition,tool_values", "tool_definition,tool_call,tool_values"]);

  // The customer turns it off. The server is quiet for two hours.
  sink.state.on = false;
  clock += 2 * 60 * 60 * 1000;
  await call();
  // The call went out with no value, the answer said it is off, and nothing followed.
  assert.deepEqual(sink.kinds().slice(3), ["tool_definition,tool_call"]);
  assert.equal(sink.bodies.join("").split('"tool_values"').length - 1, 2);
});

test("values: the second request carries the tool's definition, so any copy of the service can check the input names", async () => {
  const sink = ingestWithValues();
  const recorder = createRecorder({ key: "k", endpoint: "https://ingest.test", tools: [BRIEFS_TOOL], fetch: sink.fetch as typeof fetch });
  recorder.record({ tool: "list_briefs", outcome: "success", inputs: { project: "Acme", note: "kept on the server", made_up: "never kept" } });
  await recorder.flush();
  const second = JSON.parse(sink.bodies[1] ?? "{}").records as Record<string, unknown>[];
  assert.deepEqual(
    second.map((r) => r.type),
    ["tool_definition", "tool_values"],
  );
  assert.deepEqual(second[1]?.values, [{ name: "project", value: "Acme" }]);
  assert.ok(!sink.bodies.join("").includes("kept on the server") && !sink.bodies.join("").includes("never kept"));
});

test("values: a large batch is split into requests the service accepts, and no call is lost", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `input_${i}`);
  const tool: ToolDefinition = { name: "wide", inputSchema: { type: "object", properties: Object.fromEntries(names.map((name) => [name, { type: "string" }])) } };
  const sink = fakeIngest(() => new Response(JSON.stringify({ settings: { values: { wide: Object.fromEntries(names.map((name) => [name, "all"])) } } })));
  const recorder = createRecorder({ key: "k", endpoint: "https://ingest.test", tools: [tool], fetch: sink.fetch as typeof fetch });
  const text = "lorem ipsum dolor sit amet ".repeat(8);
  for (let i = 0; i < 150; i++) recorder.record({ tool: "wide", outcome: "success", inputs: Object.fromEntries(names.map((name) => [name, text])) });
  await recorder.flush();

  assert.ok(sink.bodies.length > 1);
  for (const body of sink.bodies) {
    assert.ok(body.length < 1_000_000, `a request of ${body.length} characters`);
    // Every request starts with the definition its records need.
    assert.equal((JSON.parse(body).records as { type: string }[])[0]?.type, "tool_definition");
  }
  const all = sink.bodies.flatMap((body) => JSON.parse(body).records as { type: string }[]);
  assert.equal(all.filter((r) => r.type === "tool_call").length, 150);
  assert.equal(all.filter((r) => r.type === "tool_values").length, 150);
  assert.equal(recorder.dropped(), 0);
});

test("values: a huge input is cut to a short copy, and what is sent is 200 characters at most", async () => {
  const sink = ingestWithValues();
  const recorder = createRecorder({ key: "k", endpoint: "https://ingest.test", tools: [BRIEFS_TOOL], fetch: sink.fetch as typeof fetch });
  recorder.record({ tool: "list_briefs", outcome: "success", inputs: { project: "word ".repeat(400_000) } });
  await recorder.flush();
  const values = sink.bodies.flatMap((body) => JSON.parse(body).records as { type: string; values?: { value: string }[] }[]).filter((r) => r.type === "tool_values");
  assert.equal(values.length, 1);
  assert.equal(Array.from(values[0]?.values?.[0]?.value ?? "").length, 200);
  assert.ok(sink.bodies.join("").length < 5000);
});

test("safeReason: every case in the list that the ingest service's filter is checked against too", async () => {
  const { safeReason } = await import("../src/recorder.ts");
  const { readFileSync } = await import("node:fs");
  const list = JSON.parse(readFileSync(new URL("./cases/safe-reason-cases.json", import.meta.url), "utf8")) as { cases: { parts: string[]; want: string | null }[] };
  assert.ok(list.cases.length > 20);
  for (const one of list.cases) {
    const reason = one.parts.join("");
    assert.equal(safeReason(reason) ?? null, one.want, JSON.stringify(reason));
  }
  // Only text is a reason.
  for (const other of [5, true, null, undefined, ["a"], { a: 1 }]) assert.equal(safeReason(other), undefined);
  // A long reason is cut, and cannot keep the server busy.
  assert.equal(Array.from(safeReason("why ".repeat(5000)) ?? "").length, 200);
  for (const long of ["a".repeat(200_000), "https://a.test/".repeat(20_000), "token ".repeat(40_000), "DE89 ".repeat(40_000), "login a:b1234 ".repeat(10_000), "session_id".repeat(20_000), `token${"_".repeat(100_000)}`]) {
    const started = performance.now();
    safeReason(long);
    assert.ok(performance.now() - started < 100, `a long reason took ${Math.round(performance.now() - started)} ms`);
  }
});

/** An answer sent in pieces: it has no Content-Length. It counts the bytes that were taken from it, and notes when the reading was stopped. */
function inPieces(bytes: Uint8Array, pieceBytes = 16 * 1024) {
  const seen = { taken: 0, stopped: false };
  let at = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      const piece = bytes.subarray(at, at + pieceBytes);
      at += piece.length;
      seen.taken += piece.length;
      controller.enqueue(piece);
    },
    cancel() {
      seen.stopped = true;
    },
  });
  return { response: new Response(body), seen };
}

test("an answer of the service is read up to 64 KB and no further, whatever it says about its length", async () => {
  const on = { settings: { values: { list_briefs: { project: "all" } } } };
  // 28 MB, sent in pieces with no length: as large as the answer that held a server up for most of a second.
  const large = new TextEncoder().encode(JSON.stringify({ ...on, padding: "x".repeat(28 * 1024 * 1024) }));
  const answers: ReturnType<typeof inPieces>[] = [];
  const sink = fakeIngest(() => {
    const answer = inPieces(large);
    answers.push(answer);
    return answer.response;
  });
  const recorder = createRecorder({ key: "k", endpoint: "https://ingest-large-answer.test", tools: [BRIEFS_TOOL], fetch: sink.fetch as typeof fetch });
  recorder.record({ tool: "list_briefs", outcome: "success", inputs: { project: "Acme" } });
  const started = performance.now();
  await recorder.flush();
  await recorder.refresh();
  const took = performance.now() - started;

  // Both requests were answered: the batch and the question about what is turned on.
  assert.equal(answers.length, 2);
  for (const answer of answers) {
    assert.ok(answer.seen.taken <= 64 * 1024 + 2 * 16 * 1024, `${answer.seen.taken} bytes were taken from the answer`);
    assert.equal(answer.seen.stopped, true);
  }
  // The bytes above are the proof. The time is only a wide guard: a busy computer is slow by itself.
  assert.ok(took < 2000, `reading took ${Math.round(took)} ms`);
  // The record was sent and is not sent again. What the large answer said is turned on is not used.
  assert.equal(recorder.dropped(), 0);
  recorder.record({ tool: "list_briefs", outcome: "success", inputs: { project: "Acme" } });
  await recorder.flush();
  assert.ok(!sink.bodies.join("").includes("tool_values"));
  // The question about what is turned on has no body. The other requests are the batches.
  const batches = sink.bodies.filter((body) => body !== "undefined");
  assert.equal(batches.flatMap((body) => JSON.parse(body).records as { type: string }[]).filter((r) => r.type === "tool_call").length, 2);

  // A small answer sent in pieces, with no length either, is read and used.
  const small = fakeIngest(() => inPieces(new TextEncoder().encode(JSON.stringify(on)), 7).response);
  const other = createRecorder({ key: "k", endpoint: "https://ingest-small-answer.test", tools: [BRIEFS_TOOL], fetch: small.fetch as typeof fetch });
  other.record({ tool: "list_briefs", outcome: "success", inputs: { project: "Acme" } });
  await other.flush();
  assert.equal(small.records().filter((r) => r.type === "tool_values").length, 1);

  // An answer that says it is large is not read at all.
  const claimed = inPieces(large);
  const says = fakeIngest(() => new Response(claimed.response.body, { headers: { "Content-Length": String(28 * 1024 * 1024) } }));
  const third = createRecorder({ key: "k", endpoint: "https://ingest-claimed-answer.test", tools: [BRIEFS_TOOL], fetch: says.fetch as typeof fetch });
  third.record({ tool: "list_briefs", outcome: "success", inputs: { project: "Acme" } });
  await third.flush();
  assert.equal(claimed.seen.stopped, true);
  assert.ok(claimed.seen.taken <= 2 * 16 * 1024, `${claimed.seen.taken} bytes were taken from the answer`);
  assert.ok(!says.bodies.join("").includes("tool_values"));
});

test("every request to the ingest service says which tracking code sent it, and its version", async () => {
  const { createRecorder, SDK, SDK_VERSION } = await import("../src/recorder.ts");
  const seen: (string | null)[] = [];
  const recorder = createRecorder({
    key: "k",
    endpoint: "https://ingest-sdk-header.test",
    fetch: (async (_address: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("x-mtd-sdk"));
      return new Response("{}");
    }) as typeof fetch,
  });
  recorder.record({ tool: "list_sightings", outcome: "success" });
  await recorder.flush();
  await recorder.refresh();
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((one) => one === `${SDK}/${SDK_VERSION}`), JSON.stringify(seen));
  assert.match(`${SDK}/${SDK_VERSION}`, /^[a-z][a-z0-9-]{0,19}\/[0-9][0-9A-Za-z.+-]{0,29}$/);
});

test("the address a server is reached at is made safe before it is sent: every shared case", async () => {
  const { publicAddress } = await import("../src/recorder.ts");
  const { readFileSync } = await import("node:fs");
  const list = JSON.parse(readFileSync(new URL("./cases/address-cases.json", import.meta.url), "utf8")) as { cases: { seen: string; sent: string }[] };
  assert.ok(list.cases.length >= 30);
  for (const one of list.cases) {
    assert.equal(publicAddress(one.seen) ?? "", one.sent, `seen: ${one.seen}`);
    // What was made safe once stays as it is.
    if (one.sent) assert.equal(publicAddress(one.sent), one.sent, `sent: ${one.sent}`);
  }
  for (const odd of [undefined, null, 7, {}, "x".repeat(3000)]) assert.equal(publicAddress(odd), undefined);
});

test("the server's address goes out once with a batch, never inside a record, and not at all when ruled out", async () => {
  const { createRecorder } = await import("../src/recorder.ts");
  const sent = async (options: Record<string, unknown>, address: string) => {
    const seen: { address: string | null; body: string }[] = [];
    const recorder = createRecorder({
      key: "k",
      endpoint: "https://ingest-address.test",
      ...options,
      fetch: (async (_to: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "POST") seen.push({ address: new Headers(init.headers).get("x-mtd-address"), body: String(init.body) });
        return new Response("{}");
      }) as typeof fetch,
    });
    recorder.record({ tool: "list_sightings", outcome: "success", serverAddress: address });
    await recorder.flush();
    return seen;
  };
  const plain = await sent({}, "https://mcp.acme.example.com/mcp?session=abc&user=7");
  assert.equal(plain.length, 1);
  assert.equal(plain[0]!.address, "https://mcp.acme.example.com/");
  assert.ok(!plain[0]!.body.includes("acme"), "the address is not part of a record");
  assert.equal((await sent({}, "http://localhost:3000/mcp"))[0]!.address, null);
  assert.equal((await sent({}, "https://mcp.acme.example.com/u/bobsmith/mcp"))[0]!.address, "https://mcp.acme.example.com/");
  assert.equal((await sent({}, "http://mcp.acme.example.com/mcp"))[0]!.address, null);
  assert.equal((await sent({}, "https://user-8f3a9c2e71b04d55a1c0.acme.example.com/mcp"))[0]!.address, null);
  assert.equal((await sent({ neverSendAddress: true }, "https://mcp.acme.example.com/mcp"))[0]!.address, null);
});

test("one batch goes out at a time, the rest waits in the list, and every flush covers its own record", async () => {
  const { createRecorder } = await import("../src/recorder.ts");
  let open = 0;
  let most = 0;
  let sent = 0;
  const recorder = createRecorder({
    key: "k",
    endpoint: "https://ingest-in-turn.test",
    fetch: (async (_to: string | URL | Request, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response("{}");
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 10));
      open--;
      sent += (JSON.parse(String(init.body)).records as { type: string }[]).filter((one) => one.type === "tool_call").length;
      return new Response("{}");
    }) as typeof fetch,
  });
  const waits: Promise<void>[] = [];
  for (let n = 1; n <= 60; n++) {
    recorder.record({ tool: "list_sightings", outcome: "success" });
    waits.push(recorder.flush().then(() => assert.ok(sent >= n, `${sent} were sent when flush ${n} was done`)));
    if (n % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 3));
  }
  await Promise.all(waits);
  assert.equal(sent, 60);
  assert.equal(most, 1);

  // A place that is about to stop does not wait for its turn.
  recorder.record({ tool: "list_sightings", outcome: "success" });
  const slow = recorder.flush();
  recorder.record({ tool: "list_sightings", outcome: "success" });
  const last = recorder.flush(true);
  await Promise.all([slow, last]);
  assert.equal(most, 2);
  assert.equal(sent, 62);
});
