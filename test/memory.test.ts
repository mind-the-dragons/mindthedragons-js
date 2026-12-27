// What a copy of the server remembers about the settings that change what agents see.
// A copy lists what the settings add as it last knew them. On a platform that
// starts new copies, such as Cloudflare Workers, a new copy reads what an earlier copy knew from
// the platform's own cache, so that it knows at once and does not have to hear from the ingest
// service first. Nothing waits for that read, and the service's own answer always replaces it.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRecorder, type SettingsMemory } from "../src/recorder.ts";
import { MISSING_TOOL, track, trackingSettled, type TrackSettings } from "../src/track.ts";

/** A stand-in for the platform's cache. */
function fakeMemory() {
  const kept = new Map<string, { body: string; cacheControl: string | null }>();
  const memory: SettingsMemory = {
    match: async (address) => (kept.has(address) ? new Response(kept.get(address)!.body) : undefined),
    put: async (address, response) => {
      kept.set(address, { body: await response.text(), cacheControl: response.headers.get("cache-control") });
    },
  };
  return { kept, memory };
}

/** A stand-in ingest service that says what is on, and can be made to never answer. */
function service(on: { intent?: boolean; missing?: boolean }, state = { silent: false }) {
  let asked = 0;
  const send = (async (_address: string | URL | Request, init?: RequestInit) => {
    asked++;
    if (state.silent) return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("no answer"))));
    const said = { values: {}, real_ids: [], intent: on.intent === true, missing: on.missing === true, feedback: false, model: false };
    return new Response(JSON.stringify(init?.method === "GET" ? said : { accepted: 1, settings: said }));
  }) as typeof fetch;
  return { send, state, asked: () => asked };
}

const ADDRESS = "https://server.test/mcp";

test("a new copy lists what an earlier copy knew, before it has heard from the service", async () => {
  const { kept, memory } = fakeMemory();
  const said = service({ intent: true });
  const first = createRecorder({ key: "the-servers-key", endpoint: "https://ingest.test", fetch: said.send, memory });
  assert.equal(first.intentListed(), false);
  await first.recall(ADDRESS);
  await first.refresh();
  assert.equal(first.intentListed(), true);

  // What is remembered: four yes-or-no values and a time, under the server's own name, at an
  // address that holds nothing of the key.
  assert.equal(kept.size, 1);
  const [address, entry] = [...kept][0]!;
  assert.match(address!, /^https:\/\/server\.test\/__mindthedragons\/settings\/[0-9a-f]{64}$/);
  assert.ok(!address!.includes("the-servers-key"));
  assert.deepEqual(Object.keys(JSON.parse(entry!.body)).sort(), ["at", "errors", "feedback", "intent", "like", "missing", "model"]);
  assert.match(entry!.cacheControl ?? "", /^max-age=\d+$/);

  // A new copy of the same server, while the service does not answer.
  const silent = service({ intent: true }, { silent: true });
  const second = createRecorder({ key: "the-servers-key", endpoint: "https://ingest.test", fetch: silent.send, memory, timeoutMs: 50 });
  assert.equal(second.intentListed(), false);
  await second.recall(ADDRESS);
  assert.equal(second.intentListed(), true);
  assert.equal(second.missingListed(), false);
  assert.equal(second.missingKnownOff(), true);
  // It read the memory once. A second request does not read it again.
  assert.equal(second.recall(ADDRESS), undefined);

  // A server with another key, or another ingest address, reads nothing of this one.
  for (const other of [{ key: "another-key", endpoint: "https://ingest.test" }, { key: "the-servers-key", endpoint: "https://other-ingest.test" }]) {
    const stranger = createRecorder({ ...other, fetch: silent.send, memory, timeoutMs: 50 });
    await stranger.recall(ADDRESS);
    assert.equal(stranger.intentListed(), false);
  }
});

test("what the service says replaces what was remembered, and is remembered in its place", async () => {
  const { kept, memory } = fakeMemory();
  const on = { intent: true };
  const said = service(on);
  const first = createRecorder({ key: "k", endpoint: "https://ingest.test", fetch: said.send, memory });
  await first.recall(ADDRESS);
  await first.refresh();

  // The customer turns the setting off. A new copy first lists it as remembered, then hears "off".
  on.intent = false;
  const second = createRecorder({ key: "k", endpoint: "https://ingest.test", fetch: said.send, memory });
  await second.recall(ADDRESS);
  assert.equal(second.intentListed(), true);
  await second.refresh();
  assert.equal(second.intentListed(), false);
  assert.equal(JSON.parse([...kept.values()][0]!.body).intent, false);

  // The next new copy lists nothing.
  const third = createRecorder({ key: "k", endpoint: "https://ingest.test", fetch: service({}, { silent: true }).send, memory, timeoutMs: 50 });
  await third.recall(ADDRESS);
  assert.equal(third.intentListed(), false);
});

test("what is remembered is not used when it is too old, not readable, or when the customer's code rules the settings out", async () => {
  const day = 24 * 60 * 60 * 1000;
  for (const [body, want] of [
    [JSON.stringify({ intent: true, at: Date.now() - 29 * day }), true],
    [JSON.stringify({ intent: true, at: Date.now() - 31 * day }), false],
    [JSON.stringify({ intent: true }), false],
    [JSON.stringify({ intent: true, at: "now" }), false],
    [JSON.stringify({ intent: "yes", at: Date.now() }), false],
    [JSON.stringify([true]), false],
    ["not json", false],
  ] as const) {
    const { kept, memory } = fakeMemory();
    const probe = createRecorder({ key: "k", endpoint: "https://ingest.test", fetch: service({}, { silent: true }).send, memory, timeoutMs: 50 });
    // Find the address this recorder uses, then put the body there for a new copy.
    await probe.recall(ADDRESS);
    const writer = createRecorder({ key: "k", endpoint: "https://ingest.test", fetch: service({ intent: true }).send, memory });
    await writer.recall(ADDRESS);
    await writer.refresh();
    const [address] = [...kept.keys()];
    kept.set(address!, { body, cacheControl: null });
    const copy = createRecorder({ key: "k", endpoint: "https://ingest.test", fetch: service({}, { silent: true }).send, memory, timeoutMs: 50 });
    await copy.recall(ADDRESS);
    assert.equal(copy.intentListed(), want, body);
  }
  // "neverSendValues" rules the settings out: nothing is read and nothing is written.
  const { kept, memory } = fakeMemory();
  const never = createRecorder({ key: "k", endpoint: "https://ingest.test", fetch: service({ intent: true }).send, memory, neverSendValues: true });
  assert.equal(never.recall(ADDRESS), undefined);
  await never.refresh();
  assert.equal(kept.size, 0);
  // An address that is not a web address, a memory that throws, or no address at all: nothing breaks.
  const broken: SettingsMemory = { match: async () => { throw new Error("away"); }, put: async () => { throw new Error("away"); } };
  for (const [address, store] of [["not an address", memory], [undefined, memory], [5, memory], [ADDRESS, broken]] as const) {
    const copy = createRecorder({ key: "k", endpoint: "https://ingest.test", fetch: service({ intent: true }).send, memory: store });
    await copy.recall(address);
    await copy.refresh();
    assert.equal(copy.intentListed(), true);
  }
});

test("a write to the memory that never finishes does not hold up the records, and a key that is not valid stops the listing", async () => {
  const hanging: SettingsMemory = { match: async () => undefined, put: () => new Promise(() => {}) };
  const said = service({ intent: true });
  const recorder = createRecorder({ key: "k", endpoint: "https://ingest.test", fetch: said.send, memory: hanging, tools: [{ name: "list_sightings" }] });
  await recorder.recall(ADDRESS);
  recorder.record({ tool: "list_sightings", outcome: "success" });
  const started = performance.now();
  await recorder.flush();
  // The flush ended, after the second it gives a write at most.
  assert.ok(performance.now() - started < 4000);
  assert.equal(recorder.intentListed(), true);

  // The service says the key is not valid: nothing is listed any more, and that is remembered.
  const { kept, memory } = fakeMemory();
  const refused = (async () => new Response("{}", { status: 401 })) as typeof fetch;
  const first = createRecorder({ key: "k2", endpoint: "https://ingest.test", fetch: service({ intent: true }).send, memory });
  await first.recall(ADDRESS);
  await first.refresh();
  const later = createRecorder({ key: "k2", endpoint: "https://ingest.test", fetch: refused, memory });
  await later.recall(ADDRESS);
  assert.equal(later.intentListed(), true);
  await later.refresh();
  assert.equal(later.intentListed(), false);
  assert.equal(JSON.parse([...kept.values()][0]!.body).intent, false);
});

test("the first list of tools from a new copy has what the settings add, with the service not answering", async () => {
  const { memory } = fakeMemory();
  const tools = [{ name: "list_sightings", inputSchema: { type: "object", properties: { start_date: { type: "string" } } } }];
  const server = async (request: Request): Promise<Response> => {
    const message = (await request.json()) as { id: number; method: string };
    // The server's own work takes a moment, as real work does.
    await new Promise((resolve) => setTimeout(resolve, 5));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: message.method === "tools/list" ? { tools } : {} }), { headers: { "Content-Type": "application/json" } });
  };
  const list = () => new Request(ADDRESS, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  // An earlier copy heard that "missing capabilities" is on.
  const earlier: TrackSettings = { key: "k", endpoint: "https://ingest-memory-1.test", allowAppSwitches: true, memory, fetch: service({ missing: true }).send };
  await track(server, earlier)(list(), undefined, undefined);
  await trackingSettled();

  // A new copy: another recorder for the same server and key, and a service that never answers.
  const silent = service({}, { silent: true });
  const waited: Promise<unknown>[] = [];
  const fresh = createRecorder({ key: "k", endpoint: "https://ingest-memory-1.test", fetch: silent.send, memory, timeoutMs: 50 });
  const reading = fresh.recall(ADDRESS);
  if (reading) waited.push(reading);
  // Nothing waited for the service: the memory was read while the server did its own work.
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(fresh.missingListed(), true);
  await Promise.all(waited);
  // And the earlier copy lists the added tool in its own answers.
  const listed = (await (await track(server, earlier)(list(), undefined, undefined)).json()) as { result: { tools: { name: string }[] } };
  assert.deepEqual(listed.result.tools.map((tool) => tool.name), ["list_sightings", MISSING_TOOL]);
  await trackingSettled();
});

test("a new copy waits for the read at most 50 ms before its first list of tools", async () => {
  const tools = [{ name: "list_sightings" }];
  // A server that answers at once, faster than the cache can be read.
  const server = async (request: Request): Promise<Response> => {
    const message = (await request.json()) as { id: number };
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { tools } }), { headers: { "Content-Type": "application/json" } });
  };
  const list = () => new Request(ADDRESS, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  for (const [endpoint, readMs, listed] of [["https://ingest-wait-1.test", 20, true], ["https://ingest-wait-2.test", 1000, false]] as const) {
    const { memory } = fakeMemory();
    // An earlier copy heard that "missing capabilities" is on, and remembered it.
    const earlier = createRecorder({ key: "k", endpoint, fetch: service({ missing: true }).send, memory });
    await earlier.recall(ADDRESS);
    await earlier.refresh();
    const slow: SettingsMemory = { match: async (address) => (await new Promise((resolve) => setTimeout(resolve, readMs)), memory.match(address)), put: memory.put };
    const started = performance.now();
    const answer = (await (await track(server, { key: "k", endpoint, allowAppSwitches: true, memory: slow, fetch: service({}, { silent: true }).send, timeoutMs: 50 })(list(), undefined, undefined)).json()) as { result: { tools: { name: string }[] } };
    const took = performance.now() - started;
    assert.equal(answer.result.tools.some((tool) => tool.name === MISSING_TOOL), listed, endpoint);
    // A read slower than the limit is not waited for.
    assert.ok(took < 500, `${took} ms`);
  }
  await trackingSettled();
});

test("a call sent in one request together with a list of tools does not wait for the read", async () => {
  const server = async (request: Request): Promise<Response> => {
    const messages = (await request.json()) as { id: number }[];
    return new Response(JSON.stringify(messages.map((m) => ({ jsonrpc: "2.0", id: m.id, result: { tools: [] } }))), { headers: { "Content-Type": "application/json" } });
  };
  const body = [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "list_sightings", arguments: {} } }];
  const slow: SettingsMemory = { match: () => new Promise((resolve) => setTimeout(() => resolve(undefined), 1000)), put: async () => {} };
  const started = performance.now();
  await track(server, { key: "k", endpoint: "https://ingest-wait-3.test", allowAppSwitches: true, memory: slow, fetch: service({}, { silent: true }).send, timeoutMs: 50 })(new Request(ADDRESS, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), undefined, undefined);
  assert.ok(performance.now() - started < 40, "the answer waited");
  await trackingSettled();
});

test("on Node.js a server that has just started lists what an earlier start knew, from a small file, also with no address", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const said = service({ intent: true, missing: true });
  const first = createRecorder({ key: "a-key-for-the-file", endpoint: "https://ingest-file.test", fetch: said.send });
  // A server over standard input and output has no address.
  await first.recall(undefined);
  await first.refresh();
  assert.equal(first.intentListed(), true);

  // One small file, in the cache folder the tests were given, under a name that holds nothing of the key.
  const folder = join(process.env.LOCALAPPDATA!, "mindthedragons");
  const names = readdirSync(folder).filter((name) => !name.endsWith(".tmp"));
  assert.equal(names.length, 1);
  assert.match(names[0]!, /^switches-[0-9a-f]{32}\.json$/);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(folder, names[0]!), "utf8"))).sort(), ["at", "errors", "feedback", "intent", "like", "missing", "model"]);

  // The server starts again, and the service does not answer.
  const silent = service({}, { silent: true });
  const second = createRecorder({ key: "a-key-for-the-file", endpoint: "https://ingest-file.test", fetch: silent.send, timeoutMs: 50 });
  assert.equal(second.missingListed(), false);
  await second.recall("https://server.test/mcp");
  assert.equal(second.intentListed(), true);
  assert.equal(second.missingListed(), true);

  // Another server's key finds nothing, and a server that rules values out reads nothing.
  const other = createRecorder({ key: "another-key", endpoint: "https://ingest-file.test", fetch: silent.send, timeoutMs: 50 });
  await other.recall(undefined);
  assert.equal(other.intentListed(), false);
  const strict = createRecorder({ key: "a-key-for-the-file", endpoint: "https://ingest-file.test", fetch: silent.send, timeoutMs: 50, neverSendValues: true });
  assert.equal(strict.recall(undefined), undefined);
  assert.equal(strict.intentListed(), false);
});
