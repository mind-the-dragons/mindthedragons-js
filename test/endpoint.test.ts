// The address to send to: what is made safe, what is refused, and what the log says.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { cleanEndpoint, createRecorder, DEFAULT_ENDPOINT } from "../src/recorder.ts";
import { track, trackingSettled } from "../src/track.ts";
import cases from "./cases/endpoint-cases.json" with { type: "json" };

/** What goes to the log while something runs. */
async function logged(run: () => unknown): Promise<string[]> {
  const lines: string[] = [];
  const kept = console.warn;
  console.warn = (...given: unknown[]) => void lines.push(given.join(" "));
  try {
    await run();
  } finally {
    console.warn = kept;
  }
  return lines;
}

const list = () => new Request("https://mcp.acme.test/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x" } }) });

test("a wrong address sends nothing, never breaks the server, and the log says so once without repeating it", async () => {
  const asked: string[] = [];
  const spy = (async (to: RequestInfo | URL) => (asked.push(String(to)), new Response("{}"))) as typeof fetch;
  const lines = await logged(async () => {
    for (let i = 0; i < 3; i++) {
      const handler = track(async () => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [] } }), { key: "k", endpoint: "mtd_secret_key", fetch: spy });
      const answer = await handler(list(), undefined as never, undefined as never);
      assert.deepEqual(await answer.json(), { jsonrpc: "2.0", id: 1, result: { content: [] } });
    }
    const recorder = createRecorder({ key: "k", endpoint: "ftp://ingest.test", fetch: spy });
    recorder.record({ tool: "x", outcome: "success", durationMs: 1 } as never);
    await recorder.flush();
    await trackingSettled();
  });
  assert.deepEqual(asked, []);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /"endpoint"/);
  assert.doesNotMatch(lines[0]!, /mtd_secret_key/);
});

test("every address in the shared list of cases", async () => {
  await logged(() => {
    for (const { given, sendsTo } of cases as { given: string | null; sendsTo: string | null }[]) {
      assert.equal(cleanEndpoint(given) ?? null, sendsTo, JSON.stringify(given));
    }
  });
  assert.equal(cleanEndpoint(undefined), DEFAULT_ENDPOINT);
});

test("with only a key, records go to the usual address over https", async () => {
  const asked: string[] = [];
  const spy = (async (to: RequestInfo | URL) => (asked.push(String(to)), new Response("{}"))) as typeof fetch;
  const handler = track(async () => Response.json({ jsonrpc: "2.0", id: 1, result: { content: [] } }), { key: "only-a-key", fetch: spy });
  await handler(list(), undefined as never, undefined as never);
  await trackingSettled();
  assert.ok(asked.length > 0);
  for (const to of asked) assert.ok(to.startsWith(`${DEFAULT_ENDPOINT}/v1/`), to);
});

test("a redirect is not followed, so the key and the records never go to another address", async () => {
  const seen: string[] = [];
  const service = createServer((request, response) => {
    seen.push(request.url ?? "");
    request.resume();
    response.writeHead(request.method === "GET" ? 302 : 307, { Location: "/elsewhere" }).end();
  });
  await new Promise<void>((done) => service.listen(0, "127.0.0.1", done));
  try {
    const recorder = createRecorder({ key: "k", endpoint: `http://127.0.0.1:${(service.address() as AddressInfo).port}` });
    recorder.record({ tool: "x", outcome: "success", durationMs: 1 } as never);
    await recorder.flush();
    assert.ok(seen.includes("/v1/records"));
    assert.ok(!seen.includes("/elsewhere"));
  } finally {
    service.closeAllConnections();
    service.close();
  }
});
