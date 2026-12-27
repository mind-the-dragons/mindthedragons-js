// What is published: the package says the same version as the code, and the file a server
// imports from offers the one line, identify and the plain function.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as hatchling from "../src/index.ts";
import { SDK_VERSION } from "../src/recorder.ts";

test("the package and the code say the same version", () => {
  const described = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  assert.equal(described.version, SDK_VERSION);
  assert.equal(hatchling.version, SDK_VERSION);
});

test("a server's code can import the one line, identify and the plain function, and nothing else", () => {
  assert.deepEqual(Object.keys(hatchling).sort(), ["createRecorder", "identify", "track", "version"]);
});
