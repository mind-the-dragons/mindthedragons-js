// "Error messages". The message a call that did not work answered with is
// sent only while the customer has the setting turned on in the app, after the filter for
// secrets, and never when the customer's code rules values out.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createRecorder, type ToolDefinition } from "../src/recorder.ts";

const NOTES: ToolDefinition = { name: "create_note", inputSchema: { type: "object", properties: { notebook_id: { type: "string" } } } };

/** A stand-in for the ingest service that says whether "error messages" is on. */
function ingestThatSays(errors: string | undefined) {
  const settings = { values: {}, real_ids: [], ...(errors ? { errors } : {}) };
  const records: Record<string, unknown>[] = [];
  const fetch = async (_address: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "GET") return new Response(JSON.stringify(settings));
    records.push(...(JSON.parse(String(init?.body)).records as Record<string, unknown>[]));
    return new Response(JSON.stringify({ accepted: 1, settings }));
  };
  return { fetch: fetch as typeof globalThis.fetch, calls: () => records.filter((one) => one.type === "tool_call") };
}

function failed(errorText: string) {
  return { tool: "create_note", outcome: "error" as const, errorText, durationMs: 5, time: new Date("2026-12-18T12:00:00Z") };
}

test("the message of a failed call is sent only while error messages are on, after the filter for secrets", async () => {
  // Built from parts, so that this file holds nothing shaped like a real key.
  const key = ["sk", "live", "4f9a8b7c6d5e4f3a2b1c"].join("_");

  const on = ingestThatSays("message");
  const recorder = createRecorder({ key: "k1", endpoint: "http://ingest.test/", tools: [NOTES], fetch: on.fetch });
  // The first batch of a server brings the news that the setting is on. Its own message is not sent:
  // a server where it is off must never ask the service anything for it.
  recorder.record(failed("No notebook with that id."));
  await recorder.flush();
  assert.equal(on.calls()[0]?.error_text, undefined);
  recorder.record(failed("No account for dana@example.com."));
  recorder.record(failed(`Upstream refused the key ${key}.`));
  recorder.record({ tool: "create_note", outcome: "success", errorText: "It worked.", time: new Date("2026-12-18T12:00:01Z") });
  await recorder.flush();
  assert.deepEqual(
    on.calls().map((call) => call.error_text),
    [undefined, "No account for [email]", undefined, undefined],
  );

  // Off, or a word this code does not know: the calls go out without their messages.
  for (const said of [undefined, "everything"]) {
    const off = ingestThatSays(said);
    const quiet = createRecorder({ key: "k1", endpoint: "http://ingest.test/", tools: [NOTES], fetch: off.fetch });
    quiet.record(failed("No notebook with that id."));
    await quiet.flush();
    assert.equal(off.calls().length, 1);
    assert.equal(JSON.stringify(off.calls()).includes("notebook with that id"), false);
  }

  // Ruled out in the customer's code: never sent, whatever the app says.
  const ruledOut = ingestThatSays("message");
  const never = createRecorder({ key: "k1", endpoint: "http://ingest.test/", tools: [NOTES], fetch: ruledOut.fetch, neverSendValues: true });
  never.record(failed("No notebook with that id."));
  await never.flush();
  assert.equal(JSON.stringify(ruledOut.calls()).includes("notebook with that id"), false);
});
