// The Mind the Dragons Hatchling for JavaScript and TypeScript: what a server's code imports.
//
//   import { track } from "mindthedragons";
//   track(server, { key: process.env.MINDTHEDRAGONS_KEY, endpoint });
//
// track() is the one-line install. identify() says who a call is for from inside a server's own
// code. createRecorder() is the plain function for servers the one line does not cover.

export { track, identify } from "./track.ts";
export type { TrackSettings, IdentifySeen, ToolAnswer } from "./track.ts";
export { createRecorder, SDK_VERSION as version } from "./recorder.ts";
export type { AnswerFacts, CallFacts, FailureKind, Identity, InvalidReason, Outcome, Recorder, RecorderOptions, ToolDefinition } from "./recorder.ts";
