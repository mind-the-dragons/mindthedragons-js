// The Mind the Dragons Hatchling: the one-line install.
//
//   export default track(myServer, { key });
//
// It wraps the server's request handler. The server's own code does not change.
//
// Rules this file must keep:
//   - It adds no waiting to the server's answer. Before the server runs, it only makes a copy of
//     the request. After the server answers, it only makes a copy of the answer and hands the
//     original straight back. Everything else happens afterwards, in the background.
//   - It never changes the request, the answer, or an error the server throws. The one exception
//     is the "intent" setting, which takes the customer's own code to allow it and a switch in
//     the Mind the Dragons app to turn it on (see "The intent setting" below). Without
//     "allowAppSwitches: true" in the customer's code, nothing in this file touches a request or an answer.
//     With it on, the server starts once the request has arrived, and a list of tools is read
//     before it goes out. That is the only waiting this file ever adds, and it is never on the
//     network.
//   - It reads inputs and outputs only in memory, on the customer's server, to work out facts:
//     which tool, whether the call was rejected, and which input was not valid. Only those facts
//     are sent. By default no value is sent. The one exception: when the customer turns on the
//     value of an input in the Mind the Dragons app, for one tool and one input, that value is
//     sent after the filter for secrets in recorder.ts. What a tool sends back is never sent.
//   - Who a call is for is optional. The customer's code says it, with the "identify" setting or
//     the identify() function. Each ID is scrambled on the customer's server before it is sent
//     (recorder.ts). The "identify" setting runs after the answer has gone out.
//   - Some AI apps send the ID of the chat a call belongs to, in the call's "_meta". It is read
//     after the answer has gone out and scrambled on the customer's server before it is sent
//     (recorder.ts). The ID itself never leaves.
//   - A problem in this file must never reach the customer's server. Every step is guarded.

import { type AnswerFacts, CHAT_SOURCES, cleanEndpoint, createRecorder, type SettingsMemory, EARLIER_INTENT_INPUT, EARLIER_MODEL_INPUT, LIKE_INPUT, INTENT_INPUT, MODEL_INPUT, type Identity, type Outcome, type Recorder, type ReportKind, type ToolDefinition } from "./recorder.ts";

export type { Identity } from "./recorder.ts";
export { LIKE_INPUT, INTENT_INPUT, MODEL_INPUT, createRecorder } from "./recorder.ts";

/**
 * What the "identify" setting is given. Which parts are there depends on how the server is built.
 * They are the server's own objects, so their shape is the server's own, and they are typed "any".
 */
export interface IdentifySeen {
  /** For a wrapped request handler: the request as it arrived. Its body may have been read already. */
  request?: Request;
  /** For a wrapped request handler: what the platform passed along with the request. */
  env?: any;
  ctx?: any;
  /** For a server of the official MCP SDK: what the server's own sign-in check produced. */
  authInfo?: any;
  /** For a server of the official MCP SDK: everything the SDK passed along with the message. */
  extra?: any;
}

export interface TrackSettings {
  /** The key for this server. Tracking is off when it is missing. */
  key?: string | undefined;
  /** The address to send to. Leave it out: the usual address is then used. */
  endpoint?: string | undefined;
  /**
   * The server's tool definitions, exactly as it lists them to AI apps. Optional: without it the
   * tracking code learns them from the server's own answers to "tools/list". Pass it on platforms
   * that start a fresh copy of the server for each request, such as Cloudflare Workers.
   */
  tools?: ToolDefinition[] | undefined;
  /** Only requests to this path are looked at. Default: paths that end in "/mcp", and requests that carry MCP headers. */
  path?: string | undefined;
  /**
   * For a server with long jobs that has its own way of answering "still working". It gets a copy
   * of a tool's answer and says whether that answer means the job is not finished yet. Such a call
   * is then recorded as "still working" and not as a success. It runs after the answer has gone
   * out, on the customer's server. Only the yes or no is used. Nothing from the answer is sent.
   * Not needed for servers that use MCP's own tasks: those are recognised without it.
   */
  stillWorking?: ((answer: ToolAnswer, tool: string) => boolean) | undefined;
  /**
   * Normally no value an agent sends leaves this server. In the Mind the Dragons app the customer
   * can turn on the value of one input of one tool. Set this to true to make sure no value ever
   * leaves this server, whatever is turned on in the app.
   */
  neverSendValues?: unknown;
  /**
   * Optional, and recommended. Says who a call is for, so the numbers can be seen for one user or
   * one account: { user, account }, and up to three IDs of your own naming, such as { project }.
   * It runs after the answer has gone out, so it adds no waiting. Each ID is scrambled on this
   * server before it is sent. In the Mind the Dragons app you can choose to see the IDs themselves.
   *
   *   identify: ({ request, env, ctx }) => ({ user: <your user's ID>, account: <your account's ID> })
   *
   * Where a server keeps these IDs is its own business. You fill that part in.
   */
  identify?: ((seen: IdentifySeen) => Identity | null | undefined | void | Promise<Identity | null | undefined | void>) | undefined;
  /**
   * A secret of your own that IDs are scrambled with. Optional. Without it the server's key is
   * used, and the scrambled IDs start over when that key is replaced. Set it once and keep it.
   */
  idSecret?: string | undefined;
  /**
   * Set this to true to make sure no ID ever leaves this server unscrambled, whatever is turned
   * on in the app.
   */
  neverSendRealIds?: unknown;
  /**
   * The public name this server is reached at, such as "https://mcp.acme.com/", is sent to Mind
   * the Dragons, so that it is known there without anyone typing it. The path and the query are
   * never sent. Nothing is sent for a request that came over plain http, for this computer, for
   * a private network, or when a part of the name could be an ID. Set this to true to send
   * nothing at all.
   */
  neverSendAddress?: unknown;
  /**
   * Set it to true once to allow the "intent" setting. It is then turned on and off in the Mind
   * the Dragons app, with no change to your code, and it is off until someone turns it on there.
   * While it is on, it changes what agents see: every tool this server lists gets one
   * more optional input, "mindthedragons_intent", where the agent can say in one short sentence why it
   * is calling the tool. The input is taken out of each call before your own code sees it. On
   * this server, email addresses, long numbers and the path of a link are taken out of the
   * sentence, and a sentence that looks like it holds a key or a password is not sent at all.
   * What is left is sent to Mind the Dragons, which shows it as "reported by the agent".
   * Turn it off in the app before you submit your server to an AI app directory for review: a
   * reviewer may not accept an input that a tool does not need for its own job. Then wait five
   * minutes and make one call to this server before you submit. "neverSendValues" rules it out.
   *
   * This server never waits for Mind the Dragons. Each copy of it asks in the background whether
   * the setting is on, and lists the input as it last knew it. On Cloudflare Workers a new copy
   * reads what an earlier copy knew from the platform's own cache. A copy that knows nothing yet
   * sends its list of tools as it is. After the setting is turned off, a server that was quiet
   * can list the input one more time, for the half second it takes to hear.
   *
   * A tool is left alone when its inputs are not a plain list, for example one built with
   * "anyOf". If one of your tools has an input named "mindthedragons_intent" itself, give your tools
   * in the "tools" setting, so that every copy of the server knows that input is the tool's own.
   *
   * The same word allows the other settings of this kind, each with its own switch in the app,
   * off until someone turns it on: "model name" (one more optional input, "mindthedragons_model",
   * where the agent names its AI model), "missing capabilities" and "feedback" (one more tool each).
   *
   * One thing is on from the start once this word is there: "likes". Every tool gets one more
   * optional input, "mindthedragons_like", where the agent can answer 1 or 0: whether it
   * likes this server. Only that yes or no is sent. It can be turned off in the app.
   *
   * While "intent", "likes", "missing capabilities" or "feedback" is on, the introduction this
   * server sends to an AI app that connects ("instructions") also has a few sentences that ask
   * agents for them. They come after your own opening lines. Your own text is not changed.
   */
  allowAppSwitches?: boolean | undefined;
  /** The earlier name of "allowAppSwitches". It still works. */
  allowIntent?: boolean | undefined;
  /**
   * With "intent" on: how long a request may take to arrive before it is handed to the server as
   * it is. Default 5000 milliseconds. Used by tests.
   */
  intentWaitMs?: number | undefined;
  /** Replaces the clock, in milliseconds. Used by tests. */
  now?: (() => number) | undefined;
  /** Replaces the place where a copy of the server keeps which settings are on. Used by tests. */
  memory?: SettingsMemory | undefined;
  /** Replaces the built-in fetch for sending records. Used by tests. */
  fetch?: typeof fetch | undefined;
  /** How long one try at sending may take. Default 10000 milliseconds. Sending happens after the answer has gone out. */
  timeoutMs?: number | undefined;
  /**
   * Only for a server of the official MCP SDK that runs on a platform which stops all work once
   * the answer is out, such as Cloudflare Workers: pass the platform's own "waitUntil" here, so
   * the records can still be sent. A wrapped request handler does not need it.
   */
  waitUntil?: ((work: Promise<unknown>) => void) | undefined;
}

/** A tool's answer, as the server sent it. */
export interface ToolAnswer {
  content?: unknown;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [field: string]: unknown;
}

/** What a platform such as Cloudflare Workers passes along with a request. */
interface Context {
  waitUntil?: (work: Promise<unknown>) => void;
}

type Never = Pick<TrackSettings, "neverSendValues" | "neverSendRealIds" | "neverSendAddress">;

type FetchHandler<Env, Ctx> = (request: Request, env: Env, ctx: Ctx) => Response | Promise<Response>;

const MAX_REQUEST_BYTES = 256 * 1024;
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

const recorders = new Map<string, Recorder>();
/** For each recorder, what the customer's code says is never sent. */
const ruledOut = new Map<string, Never>();
/** Work still going on in the background. Tests wait for it. */
const background = new Set<Promise<void>>();

/** Waits until all background work started so far has finished. For tests. */
export async function trackingSettled(): Promise<void> {
  while (background.size > 0) await Promise.all([...background]);
}

/** What the server's own code said about a request, with identify(). */
const noted = new WeakMap<object, Record<string, unknown>>();

/**
 * Says who a request is for, from inside the server's own code, at the moment that code knows it:
 *
 *   identify(request, { project: project.id });
 *
 * The first argument is the request the wrapped handler was given, or the context the platform
 * passed with it, when the platform makes a new one for each request. It only notes the IDs in memory. It adds no waiting and never throws. It adds to
 * what the "identify" setting says, and wins where both name the same ID.
 */
export function identify(about: object, identity: Identity): void {
  try {
    if (typeof about !== "object" || about === null || typeof identity !== "object" || identity === null) return;
    noted.set(about, { ...noted.get(about), ...identity });
  } catch {
    // A problem in our code must never reach the customer's server.
  }
}

/** The customer's "identify" may take this long. After that the call is recorded without IDs. */
const IDENTIFY_MS = 2000;

/**
 * Works out who a call is for: what the "identify" setting says, then what the server's code
 * noted with identify(). It runs after the answer has gone out. A setting that throws, or takes
 * too long, counts as saying nothing.
 */
async function whoIs(settings: TrackSettings, seen: IdentifySeen, about: unknown[]): Promise<Record<string, unknown> | undefined> {
  let out: Record<string, unknown> | undefined;
  if (typeof settings.identify === "function") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const said = await Promise.race([
        Promise.resolve(settings.identify(seen)),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), IDENTIFY_MS);
        }),
      ]);
      const object = asObject(said);
      if (object) out = { ...object };
    } catch {
      // Nothing is known from the setting.
    } finally {
      // Some platforms' types do not allow clearing a timer that was never set.
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  for (const one of about) {
    if (typeof one !== "object" || one === null) continue;
    const more = noted.get(one);
    // A note is for one request. It is forgotten once read, so it cannot stick to a later request
    // on a platform that passes the same object again.
    noted.delete(one);
    if (more) out = { ...out, ...more };
  }
  return out;
}

/**
 * Wraps a request handler. The handler can be a function, or an object with a fetch method
 * (the shape Cloudflare Workers use). Settings can be an object, or a function that receives
 * the platform's environment, for keys that are only known when a request arrives.
 */
export function track<Env = unknown, Ctx = unknown>(
  handler: FetchHandler<Env, Ctx>,
  settings: TrackSettings | ((env: Env) => TrackSettings),
): FetchHandler<Env, Ctx>;
export function track<T extends { fetch: FetchHandler<never, never> }>(handler: T, settings: TrackSettings | ((env: never) => TrackSettings)): T;
/**
 * Tracks a server made with the official MCP SDK for TypeScript: an McpServer or a Server, from
 * version 1 (`@modelcontextprotocol/sdk`) or version 2 (`@modelcontextprotocol/server`). Call it
 * once for each server object, before the server is connected. It hands back the same object.
 */
export function track<T extends { connect: (...given: never[]) => unknown }>(server: T, settings: TrackSettings): T;
export function track(handler: unknown, given: unknown): unknown {
  const settings = given as TrackSettings | ((env: unknown) => TrackSettings);
  try {
    // What this copy may never send counts from now on, before its first request.
    if (typeof settings === "object" && settings !== null && canSend(settings)) ruleOut(settings);
  } catch {
    // A problem in our code must never reach the customer's server.
  }
  if (typeof handler === "function") {
    return wrap(handler as FetchHandler<unknown, unknown>, settings);
  }
  if (typeof handler !== "object" || handler === null) return handler;
  if (typeof (handler as { fetch?: unknown }).fetch !== "function") {
    // Not a request handler. If it is a server of the official SDK, watch what it connects to.
    try {
      trackServer(handler as Record<string, unknown>, typeof settings === "function" ? settings(undefined) : settings);
    } catch {
      // A problem in our code must never reach the customer's server.
    }
    return handler;
  }
  const worker = handler as { fetch: FetchHandler<unknown, unknown> };
  const wrapped: Record<string, unknown> = {};
  // Keep every other handler the object has, such as "scheduled".
  for (let source: object | null = worker; source && source !== Object.prototype; source = Object.getPrototypeOf(source)) {
    for (const name of Object.getOwnPropertyNames(source)) {
      if (name === "constructor" || name in wrapped) continue;
      const value = (worker as unknown as Record<string, unknown>)[name];
      wrapped[name] = typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(worker) : value;
    }
  }
  wrapped.fetch = wrap((request, env, ctx) => worker.fetch(request as never, env as never, ctx as never), settings);
  return wrapped;
}

function wrap(
  handler: FetchHandler<unknown, unknown>,
  settings: TrackSettings | ((env: unknown) => TrackSettings),
): FetchHandler<unknown, unknown> {
  return (request, env, ctx) => {
    let copy: Request | undefined;
    let active: TrackSettings | undefined;
    let started = 0;
    let withIntent = false;
    try {
      active = typeof settings === "function" ? settings(env) : settings;
      // With "intent" allowed, this copy of the server asks in the background whether the setting
      // is on in the app. Any request starts it, so the answer is often here before an AI app
      // asks for the list of tools. Nothing waits for it.
      if (canSend(active) && intentAllowed(active)) hear(active, ctx, request.url);
      if (canSend(active) && isMcpRequest(request, active.path)) {
        copy = request.clone();
        started = performance.now();
        withIntent = intentAllowed(active);
      }
    } catch {
      copy = undefined;
    }
    // The customer's code allows the "intent" setting: the request is read before the server
    // runs, so that the agent's reason can be taken out of it.
    if (copy && active && withIntent) return serveWithIntent(handler, request, copy, env, ctx, active, started);

    // The server runs exactly as it would without us. If it throws, the error passes through untouched.
    const answer = handler(request, env, ctx);
    if (!copy || !active) return answer;

    const requestCopy = copy;
    const activeSettings = active;
    return Promise.resolve(answer).then((given) => {
      let response = given;
      try {
        const seen = listenTo(given);
        response = seen.answer;
        const work = observe(requestCopy, seen.copy, started, activeSettings, { request, env, ctx }).catch(() => {});
        background.add(work);
        void work.finally(() => background.delete(work));
        (ctx as Context | undefined)?.waitUntil?.(work);
      } catch {
        // Nothing we do may change the answer.
      }
      return response;
    });
  };
}

// ---- A server made with the official MCP SDK ----
//
// The SDK hands every message to the server through a "transport": requests arrive at the
// transport's "onmessage", and answers leave through its "send". Both versions of the SDK keep a
// handler that is already on the transport and call it for each message, so we can listen without
// changing what the server receives. We only read the messages. The originals pass through.

/** Servers and transports we already watch, so nothing is watched twice. */
const watched = new WeakSet<object>();
/** At most this many calls wait for their answer on one connection. Past that, the oldest is forgotten. */
const MAX_WAITING = 1000;

interface Waiting {
  method: string;
  params: Record<string, unknown>;
  started: number;
  userAgent: string | undefined;
  vendorClient: string | undefined;
  /** The address of the request the message came in, when it came over HTTP. */
  address: string | undefined;
  /** What the SDK passed along with the message. Only the customer's "identify" setting is given it. */
  extra: unknown;
  /** The agent's reason for the call, when the "intent" setting is on and the agent gave one. */
  intentText?: unknown;
  /** What the agent wrote as the name of its model, when the "model name" setting is on and the agent gave one. */
  modelText?: unknown;
  /** What the agent answered to the like question, when "likes" is on and the agent answered. */
  likeText?: unknown;
  /** For a call to a tool that a setting in the app adds: what the agent reported. */
  report?: Report;
  /** True once the server's answer to that call was replaced by the answer of the added tool. */
  reported?: boolean;
}

function trackServer(server: Record<string, unknown>, settings: TrackSettings): void {
  if (!canSend(settings)) return;
  // An McpServer keeps the low-level server in "server". Either one may be the one that gets connected.
  for (const target of [server, asObject(server.server)]) {
    if (!target || typeof target.connect !== "function" || watched.has(target)) continue;
    watched.add(target);
    const connect = target.connect as (this: unknown, ...given: unknown[]) => unknown;
    target.connect = function (this: unknown, ...given: unknown[]) {
      try {
        watchTransport(given[0], settings);
      } catch {
        // A problem in our code must never reach the customer's server.
      }
      return connect.apply(this, given);
    };
  }
}

function watchTransport(given: unknown, settings: TrackSettings): void {
  const transport = asObject(given);
  if (!transport || watched.has(transport) || typeof transport.send !== "function") return;
  watched.add(transport);

  const waiting = new Map<unknown, Waiting>();
  let client: string | undefined;

  const earlier = transport.onmessage;
  transport.onmessage = function (this: unknown, ...given: unknown[]) {
    try {
      // Version 2 of the SDK passes the request a message came in. Its address says which server this is.
      if (intentAllowed(settings)) hear(settings, settings, addressOf(given[1]));
      const message = asObject(given[0]);
      // A call to a tool that a setting in the app adds ("missing capabilities", "feedback") is
      // noted here. The message itself goes to the server untouched.
      const told = message && intentAllowed(settings) ? reportIn(message, knownTools.get(recorderFor(settings))) : undefined;
      if (message?.method === "initialize") {
        // The AI app says its name once, when it connects.
        const info = asObject(asObject(message.params)?.clientInfo);
        if (typeof info?.name === "string") client = info.name;
      }
      const introduces = INTRODUCTIONS.includes(message?.method) && intentAllowed(settings);
      if (message && (message.method === "tools/call" || message.method === "tools/list" || introduces) && message.id !== undefined && message.id !== null) {
        // With the "intent" setting allowed, the agent's reason is taken out of the message here.
        // The SDK hands this same message to the server next, so the server's own code never sees it.
        // So is the name of its model, with the "model name" setting.
        const taken = intentAllowed(settings) ? takeAdded(message, knownTools.get(recorderFor(settings))) : undefined;
        if (waiting.size >= MAX_WAITING) waiting.delete(waiting.keys().next().value);
        waiting.set(message.id, {
          ...(taken && "intent" in taken ? { intentText: taken.intent } : {}),
          ...(taken && "model" in taken ? { modelText: taken.model } : {}),
          ...(taken && "like" in taken ? { likeText: taken.like } : {}),
          ...(told ? { report: told } : {}),
          method: message.method as string,
          params: asObject(message.params) ?? {},
          started: performance.now(),
          // The only two request headers that are ever read. They tell which AI app made the call.
          userAgent: header(given[1], "user-agent"),
          vendorClient: header(given[1], "x-anthropic-client"),
          address: addressOf(given[1]),
          extra: message.method === "tools/call" && typeof settings.identify === "function" ? given[1] : undefined,
        });
      }
    } catch {
      // Nothing we do may keep the message from the server.
    }
    if (typeof earlier === "function") (earlier as (this: unknown, ...given: unknown[]) => unknown).apply(this, given);
  };

  const send = transport.send as (this: unknown, ...given: unknown[]) => unknown;
  transport.send = function (this: unknown, ...given: unknown[]) {
    // A copy that has just started may still be reading what an earlier copy remembered. Before a
    // list of tools or its introduction goes out it waits for that read, at most LIST_WAIT_MS, and
    // only while that read is under way: an answer to a call never waits.
    try {
      const answer = asObject(given[0]);
      if (answer && (answer.result !== undefined || answer.error !== undefined) && [...INTRODUCTIONS, "tools/list"].includes(waiting.get(answer.id)?.method) && intentAllowed(settings)) {
        const recorder = recorderFor(settings);
        if (recorder.recalling()) {
          const now = () => sendNow.apply(this, given);
          return recorder.recallWithin(LIST_WAIT_MS).then(now, now);
        }
      }
    } catch {
      // Nothing we do may hold up the answer.
    }
    return sendNow.apply(this, given);
  };
  const sendNow = function (this: unknown, ...given: unknown[]) {
    let message: RpcMessage | undefined;
    let asked: Waiting | undefined;
    let out = given;
    try {
      message = asObject(given[0]) as RpcMessage | undefined;
      asked = message && (message.result !== undefined || message.error !== undefined) ? waiting.get(message.id) : undefined;
      // With the "intent" setting on, the list of tools goes out with the added input. It is a
      // copy: the server's own objects are not changed.
      if (message && asked?.method === "tools/list" && intentAllowed(settings)) {
        const recorder = recorderFor(settings);
        const result = listWithAdditions(asObject(message.result), { intent: recorder.intentListed(), model: recorder.modelListed(), like: recorder.likeListed(), missing: recorder.missingListed(), feedback: recorder.feedbackListed() }, knownTools.get(recorder));
        if (result) out = [{ ...message, result }, ...given.slice(1)];
      }
      // The same for the server's introduction.
      if (message && INTRODUCTIONS.includes(asked?.method) && intentAllowed(settings)) {
        const recorder = recorderFor(settings);
        const result = introductionWithAdditions(asObject(message.result), { intent: recorder.intentListed(), like: recorder.likeListed(), missing: recorder.missingListed(), feedback: recorder.feedbackListed() }, knownTools.get(recorder));
        if (result) out = [{ ...message, result }, ...given.slice(1)];
      }
      // The server said it has no such tool. The agent gets the answer of the added tool.
      if (message && asked?.report && intentAllowed(settings) && !knownOff(recorderFor(settings), asked.report) && refused(message)) {
        out = [{ jsonrpc: "2.0", id: message.id, result: reported(asked.report) }, ...given.slice(1)];
        asked.reported = true;
      }
    } catch {
      out = given;
    }
    // The answer goes out first. Without the "intent" setting it is exactly as the server gave it.
    const sent = send.apply(this, out);
    try {
      if (message && asked) {
        waiting.delete(message.id);
        const finished = performance.now();
        // Everything else happens afterwards, in the background.
        const work = new Promise<void>((resolve) => setTimeout(resolve, 0))
          .then(() => finishCall(asked, message, finished, client, settings))
          .catch(() => {});
        background.add(work);
        void work.finally(() => background.delete(work));
        settings.waitUntil?.(work);
      }
    } catch {
      // Nothing we do may change the answer.
    }
    return sent;
  };
}

function finishCall(asked: Waiting, answer: RpcMessage, finished: number, client: string | undefined, settings: TrackSettings): Promise<void> {
  // The sending may have to wait for its turn. The call itself is no longer held in memory then.
  return recordAnswer(asked, answer, finished, client, settings).then((recorder) => recorder?.flush());
}

/** Records a call or a report. Returns the recorder when there is something to send. */
async function recordAnswer(asked: Waiting, answer: RpcMessage, finished: number, client: string | undefined, settings: TrackSettings): Promise<Recorder | undefined> {
  const recorder = recorderFor(settings);
  if (asked.method === "tools/list") {
    learnTools(recorder, settings, asked.params, asObject(answer.result));
    return undefined;
  }
  // The server's introduction is not a call.
  if (INTRODUCTIONS.includes(asked.method)) return undefined;
  if (asked.reported && asked.report) {
    // A report says who sent it, the way a call does.
    recorder.report(asked.report.text, asked.report.kind, {
      ...sentBy(asked.params, client),
      userAgent: asked.userAgent,
      vendorClient: asked.vendorClient,
      identity: await whoIs(settings, { authInfo: asObject(asked.extra)?.authInfo, extra: asked.extra }, []).catch(() => undefined),
      ...(intentAllowed(settings) ? { intentOn: true, modelText: modelSaid(asked.params, asked.modelText) } : {}),
    });
    return recorder;
  }
  const recorded = recordCall(recorder, settings, {
    params: asked.params,
    answer,
    durationMs: finished - asked.started,
    calledAt: new Date(Date.now() - (performance.now() - asked.started)),
    userAgent: asked.userAgent,
    vendorClient: asked.vendorClient,
    serverAddress: asked.address,
    client,
    identity: await whoIs(settings, { authInfo: asObject(asked.extra)?.authInfo, extra: asked.extra }, []),
    intentText: asked.intentText,
    modelText: asked.modelText,
    likeText: asked.likeText,
  });
  return recorded ? recorder : undefined;
}

/**
 * Reads one header of the HTTP request a message came in. Version 1 of the SDK passes the headers
 * as a plain object in "requestInfo", version 2 passes the request itself in "request". A message
 * that did not come over HTTP has neither.
 */
function header(extra: unknown, name: string): string | undefined {
  const info = asObject(extra);
  const headers = asObject(asObject(info?.request)?.headers ?? asObject(info?.requestInfo)?.headers);
  if (!headers) return undefined;
  if (typeof headers.get === "function") {
    const value: unknown = (headers as unknown as Headers).get(name);
    return typeof value === "string" ? value : undefined;
  }
  const value = headers[name];
  if (typeof value === "string") return value;
  return Array.isArray(value) && typeof value[0] === "string" ? value[0] : undefined;
}

function isMcpRequest(request: Request, path: string | undefined): boolean {
  if (request.method !== "POST") return false;
  if (!(request.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) return false;
  const pathname = new URL(request.url).pathname;
  if (path !== undefined) return pathname === path;
  return pathname.endsWith("/mcp") || request.headers.has("mcp-method") || request.headers.has("mcp-protocol-version");
}

/** Whether records can be sent with these settings: there is a key, and the address is not a wrong one. */
function canSend(settings: TrackSettings): boolean {
  return Boolean(settings.key) && cleanEndpoint(settings.endpoint) !== undefined;
}

/** Which recorder belongs to these settings. Two servers with the same key share one, unless their ID secrets differ. */
function recorderId(settings: TrackSettings): string {
  return JSON.stringify([cleanEndpoint(settings.endpoint), settings.key, typeof settings.idSecret === "string" ? settings.idSecret : null]);
}

/** Notes what these settings say is never sent. For servers that share a recorder the strictest setting counts for all. */
function ruleOut(settings: TrackSettings): Never {
  const id = recorderId(settings);
  let never = ruledOut.get(id);
  if (!never) ruledOut.set(id, (never = {}));
  let changed = false;
  for (const name of ["neverSendValues", "neverSendRealIds", "neverSendAddress"] as const) {
    if (!settings[name] || never[name]) continue;
    never[name] = true;
    changed = true;
  }
  if (changed) recorders.get(id)?.restrict(never);
  return never;
}

function recorderFor(settings: TrackSettings): Recorder {
  const id = recorderId(settings);
  const never = ruleOut(settings);
  let recorder = recorders.get(id);
  if (!recorder) {
    // A list of tools copied while a switch was on holds a tool of ours. It is not one of the
    // server's tools, so it is not kept: a call to it is then never recorded as a call.
    // An input of ours that was copied with a tool is taken out of it the same way.
    const tools = (settings.tools ?? []).filter((tool) => !copiedFromUs(tool)).map(withoutOurInputs);
    recorder = createRecorder({
      key: settings.key ?? "",
      endpoint: settings.endpoint,
      tools,
      ...(settings.timeoutMs !== undefined ? { timeoutMs: settings.timeoutMs } : {}),
      ...never,
      ...(typeof settings.idSecret === "string" ? { idSecret: settings.idSecret } : {}),
      ...(settings.fetch ? { fetch: settings.fetch } : {}),
      ...(settings.now ? { now: settings.now } : {}),
      ...(settings.memory ? { memory: settings.memory } : {}),
    });
    recorders.set(id, recorder);
    knownTools.set(recorder, new Map(tools.map((tool) => [tool.name, tool])));
  }
  return recorder;
}

/** The tool definitions each recorder knows, by tool name. */
const knownTools = new WeakMap<Recorder, Map<string, ToolDefinition>>();

interface RpcMessage {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * The answer to hand back, and a copy of it for us to read.
 *
 * An event stream is not copied with "clone". A cloned stream only stops when both copies are
 * stopped, so the server would not hear that the AI app hung up. Instead the stream is passed on
 * piece by piece, as fast as the AI app takes it, and each piece is also given to our copy, up to
 * a limit. When the AI app hangs up, the server hears it at once.
 */
function listenTo(response: Response): { answer: Response; copy: Response } {
  const body = response.body;
  if (!body || !(response.headers.get("content-type") ?? "").toLowerCase().includes("text/event-stream")) {
    return { answer: response, copy: response.clone() };
  }
  if (body.locked || response.bodyUsed) throw new TypeError("The answer has been read already.");
  let ours: ReadableStreamDefaultController<Uint8Array> | undefined;
  let size = 0;
  const heard = new ReadableStream<Uint8Array>({
    start(controller) {
      ours = controller;
    },
    cancel() {
      ours = undefined;
    },
  });
  const stop = () => {
    try {
      ours?.close();
    } catch {
      // It has ended already.
    }
    ours = undefined;
  };
  const keep = (piece: unknown) => {
    if (!ours) return;
    try {
      if (!(piece instanceof Uint8Array)) return stop();
      size += piece.byteLength;
      // The piece that goes over the limit is still given, so that the reader sees it was too much.
      ours.enqueue(piece.slice());
      if (size > MAX_ANSWER_BYTES) stop();
    } catch {
      stop();
    }
  };
  // The stream is only taken over when the first piece is asked for. If anything below fails, the
  // answer is still whole.
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const passed = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reader ??= body.getReader();
        let next: Awaited<ReturnType<typeof reader.read>>;
        try {
          next = await reader.read();
        } catch (error) {
          stop();
          throw error;
        }
        if (next.done) {
          stop();
          try {
            controller.close();
          } catch {
            // The AI app hung up in the meantime.
          }
          return;
        }
        keep(next.value);
        try {
          controller.enqueue(next.value);
        } catch {
          // The AI app hung up in the meantime.
        }
      },
      cancel(reason) {
        stop();
        return reader ? reader.cancel(reason) : body.cancel(reason);
      },
    },
    // Nothing is read ahead: the server is asked for a piece when the AI app asks for one.
    { highWaterMark: 0 },
  );
  const copy = new Response(heard, { status: response.status, headers: response.headers });
  const answer = new Response(passed, response);
  for (const name of Reflect.ownKeys(response)) {
    if (name in answer) continue;
    try {
      const property = Object.getOwnPropertyDescriptor(response, name);
      if (property) Object.defineProperty(answer, name, property);
    } catch {
      // What cannot be copied is left out.
    }
  }
  return { answer, copy };
}

/** Runs in the background: records what was asked and answered, and sends it. */
function observe(...seen: Parameters<typeof recordExchange>): Promise<void> {
  // The sending may have to wait for its turn. The request and the answer are no longer held in memory then.
  return recordExchange(...seen).then((recorder) => recorder?.flush());
}

/**
 * Runs in the background, after the answer has been handed back. "looked" is there with the
 * "intent" setting on: the request has been read already, and the agent's reasons taken out of it.
 * Returns the recorder when there is something to send.
 */
async function recordExchange(request: Request, response: Response, started: number, settings: TrackSettings, seenBy: IdentifySeen, looked?: Looked): Promise<Recorder | undefined> {
  // When the call happened: the moment the request arrived, not the moment we finished looking at it.
  const calledAt = new Date(Date.now() - (performance.now() - started));
  // A request larger than the limit is not recorded, with the setting on or off.
  let parsed: unknown = looked && looked.text.length <= MAX_REQUEST_BYTES ? looked.parsed : undefined;
  if (parsed === undefined) {
    const requestText = looked ? (looked.text.length <= MAX_REQUEST_BYTES ? looked.text : undefined) : await readText(request.body, MAX_REQUEST_BYTES);
    if (requestText === undefined) {
      void response.body?.cancel().catch(() => {});
      return undefined;
    }
    try {
      parsed = JSON.parse(requestText);
    } catch {
      parsed = undefined;
    }
  }
  const asked = (Array.isArray(parsed) ? parsed : [parsed]).map(asObject).filter((m): m is Record<string, unknown> => m !== undefined) as RpcMessage[];
  // A message with no id of its own is a notification. A server runs no tool for it and sends no
  // answer to it, so it is not a call.
  const sent = asked.filter((m) => (m.method === "tools/call" || m.method === "tools/list") && m.id !== undefined && m.id !== null);
  // Not a request we record, or the server refused it before any tool ran (for example, no sign-in).
  if (sent.length === 0 || response.status === 401 || response.status === 403) {
    void response.body?.cancel().catch(() => {});
    return undefined;
  }

  // A server may keep a streamed answer open after the result has been sent. The call is over when
  // the result arrives, so we stop reading then. That moment gives the duration.
  const { answers, finished } = await readAnswers(
    await unpacked(response),
    response.headers.get("content-type") ?? "",
    sent.map((m) => m.id),
  );
  const durationMs = finished - started;
  const answerTo = (message: RpcMessage) => answers.find((a) => a.id === message.id && (a.result !== undefined || a.error !== undefined));
  // The server refused the request itself, with an HTTP status from 400 to 499, for example
  // because it names no session or one the server does not know. Then no tool ran, whoever sent
  // it. Only a message that still got an answer with its own id counts. A status from 500 on is
  // a call that went wrong, and stays.
  const refusedWhole = response.status >= 400 && response.status < 500;
  const calls = refusedWhole ? sent.filter((m) => answerTo(m) !== undefined) : sent;
  if (calls.length === 0) return undefined;
  const recorder = recorderFor(settings);
  let recorded = false;
  // Who the request is for. The server has answered, so its own code has said what it knows.
  // With the "intent" setting on, the server may have been given a rewritten request. A note can
  // be on either one.
  const identity = calls.some((m) => m.method === "tools/call") ? await whoIs(settings, seenBy, [...new Set([request, seenBy.request, seenBy.ctx])]) : undefined;

  for (const message of calls) {
    const answer = answerTo(message);
    const params = asObject(message.params) ?? {};
    if (message.method === "tools/list") {
      learnTools(recorder, settings, params, asObject(answer?.result));
      continue;
    }
    const seen = {
      params,
      answer,
      durationMs,
      calledAt,
      // The only two request headers that are ever read. They tell which AI app made the call.
      userAgent: request.headers.get("user-agent") ?? undefined,
      vendorClient: request.headers.get("x-anthropic-client") ?? undefined,
      serverAddress: request.url,
      identity,
      intentText: looked?.intents.get(message),
      modelText: looked?.models.get(message),
      likeText: looked?.likes.get(message),
    };
    if (recordCall(recorder, settings, seen)) recorded = true;
  }
  return recorded ? recorder : undefined;
}

/** Learns the tool definitions from the server's own answer to "tools/list". */
function learnTools(recorder: Recorder, settings: TrackSettings, params: Record<string, unknown>, result: Record<string, unknown> | undefined): void {
  const listed = result?.tools;
  if (!Array.isArray(listed) || settings.tools) return;
  const tools = knownTools.get(recorder) ?? new Map<string, ToolDefinition>();
  if (params.cursor === undefined) tools.clear();
  for (const item of listed) {
    const tool = asObject(item);
    if (tool && typeof tool.name === "string") tools.set(tool.name, tool as unknown as ToolDefinition);
  }
  knownTools.set(recorder, tools);
  recorder.setTools([...tools.values()]);
}

/** One "tools/call" and its answer, however they reached us. */
interface CallSeen {
  params: Record<string, unknown>;
  answer: RpcMessage | undefined;
  durationMs: number;
  calledAt: Date;
  userAgent: string | undefined;
  vendorClient: string | undefined;
  /** The address of the request, when the call came over HTTP. */
  serverAddress?: string | undefined;
  /** The AI app's name from an earlier "initialize" on the same connection, when there was one. */
  client?: string | undefined;
  /** Who the call is for, as the customer's code said it. */
  identity?: Record<string, unknown> | undefined;
  /** The agent's reason for the call, when the "intent" setting is on and the agent gave one. */
  intentText?: unknown;
  /** What the agent wrote as the name of its model, when the "model name" setting is on and the agent gave one. */
  modelText?: unknown;
  /** What the agent answered to the like question, when "likes" is on and the agent answered. */
  likeText?: unknown;
}

/** Text that says there is nothing in it, once spaces are taken off. */
const EMPTY_TEXT = new Set(["", "[]", "{}", "null"]);

/** An answer's text up to this size is read as JSON to count its items. A larger one is not. */
const MAX_COUNTED_TEXT = 100 * 1024;

/** At most this many parts of an answer are looked at to work out its size. Past that, no facts are sent. */
const MAX_PARTS_MEASURED = 10_000;

/**
 * The size of a value written as JSON, worked out without writing it, so that a very large answer
 * is never copied. Exact for plain text; a character that JSON writes in a longer way counts as
 * one. Undefined past MAX_PARTS_MEASURED parts. A list or an object is walked part by part and
 * never copied, and a list that is longer than the parts still allowed is not walked at all, so
 * the work stays small however large the value is: what an agent sends is measured too.
 */
function sizeOf(value: unknown): number | undefined {
  let parts = 0;
  const measure = (item: unknown): number | undefined => {
    if (++parts > MAX_PARTS_MEASURED) return undefined;
    if (typeof item === "string") return item.length + 2;
    if (typeof item === "number" || typeof item === "boolean") return String(item).length;
    if (item === null || typeof item !== "object") return 4;
    if (Array.isArray(item)) {
      if (item.length > MAX_PARTS_MEASURED - parts) return undefined;
      let total = 2 + Math.max(0, item.length - 1);
      for (let at = 0; at < item.length; at++) {
        const size = measure(item[at]);
        if (size === undefined) return undefined;
        total += size;
      }
      return total;
    }
    let total = 2;
    let keys = 0;
    for (const key in item) {
      if (!Object.hasOwn(item, key)) continue;
      const size = measure((item as Record<string, unknown>)[key]);
      if (size === undefined) return undefined;
      total += size + key.length + 3 + (keys++ > 0 ? 1 : 0);
    }
    return total;
  };
  return measure(value);
}

/** How many items a value holds: the length of a list, or of the only list in an object. */
function itemsIn(value: unknown): number | undefined {
  if (Array.isArray(value)) return value.length;
  const object = asObject(value);
  if (!object) return undefined;
  const lists = Object.values(object).filter(Array.isArray);
  return lists.length === 1 ? lists[0]!.length : undefined;
}

/**
 * Facts about what a successful call sent back. They are worked out here, on
 * the customer's server, and only they are sent: whether the answer was empty, how many items it
 * held when that can be told, and its size. Only what MCP defines is looked at ("content" and
 * "structuredContent"), never words a server uses.
 */
function answerFacts(result: Record<string, unknown>): AnswerFacts | undefined {
  try {
    return answerFactsOf(result);
  } catch {
    return undefined;
  }
}

function answerFactsOf(result: Record<string, unknown>): AnswerFacts | undefined {
  const bytes = sizeOf(result);
  if (bytes === undefined) return undefined;
  const content = Array.isArray(result.content) ? result.content : [];
  const structured = asObject(result.structuredContent);
  let items = structured ? itemsIn(structured) : undefined;
  const texts = content.map((part) => asObject(part)).filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part!.text as string);
  if (items === undefined && content.length === 1 && texts.length === 1 && texts[0]!.length <= MAX_COUNTED_TEXT) {
    try {
      items = itemsIn(JSON.parse(texts[0]!));
    } catch {
      // Not JSON: the number of items is not known.
    }
  }
  const nothingInContent = texts.length === content.length && texts.every((text) => text.length <= 64 && EMPTY_TEXT.has(text.trim()));
  const nothingStructured = !structured || Object.keys(structured).length === 0;
  const empty = items === 0 || (nothingInContent && nothingStructured);
  return { empty, ...(items !== undefined ? { items } : {}), bytes };
}

/** The size of what an agent sent goes out rounded up to a whole number of these. */
const INPUT_SIZE_STEP = 16;

/**
 * The size of what the agent sent as the tool's inputs, worked out here, on the customer's server.
 * Only this number is sent, for an estimate of the tokens a call costs an agent. Never an input.
 * It is rounded up, because an exact size can tell two short values apart, such as true and false.
 * Rounded, it rarely can. The estimate is rough anyway.
 */
function inputSize(given: unknown): number | undefined {
  try {
    const size = given === undefined ? undefined : sizeOf(given);
    return size === undefined ? undefined : Math.ceil(size / INPUT_SIZE_STEP) * INPUT_SIZE_STEP;
  } catch {
    return undefined;
  }
}

/** The most characters of a failed call's message that are handed to the recorder, which cuts and filters it. */
const MAX_FAILURE = 1000;

/**
 * The message a call that did not work answered with: the text the agent received. It is the
 * message of a JSON-RPC error, or the text of a result the tool marked as an error. The recorder
 * filters it for secrets and sends it only while the customer has "error messages" turned on.
 */
function failureText(error: Record<string, unknown> | undefined, result: Record<string, unknown> | undefined): string | undefined {
  try {
    if (error) return typeof error.message === "string" ? error.message.slice(0, MAX_FAILURE) : undefined;
    if (result?.isError !== true || !Array.isArray(result.content)) return undefined;
    let text = "";
    for (const part of result.content) {
      const block = asObject(part);
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      text += (text ? " " : "") + block.text.slice(0, MAX_FAILURE);
      if (text.length >= MAX_FAILURE) break;
    }
    return text ? text.slice(0, MAX_FAILURE) : undefined;
  } catch {
    return undefined;
  }
}

/** Works out the facts of one tool call and hands them to the recorder. Returns false when nothing was recorded. */
/**
 * What a call itself says about who sent it: the AI app's name, and the ID of the chat. A report
 * from an agent is a call too, so it says the same.
 */
function sentBy(params: Record<string, unknown>, connected: string | undefined): { client?: string; chat?: unknown; chatSource?: string } {
  const meta = asObject(params._meta);
  const clientInfo = asObject(meta?.["io.modelcontextprotocol/clientInfo"]);
  const client = typeof clientInfo?.name === "string" ? clientInfo.name : connected;
  // The ID of the chat, from the first known field that holds one. The recorder scrambles it.
  // A field that is empty, blank, very long or not text holds no ID, and the next field is looked at.
  const chatSource = meta
    ? CHAT_SOURCES.find((field) => {
        const value = meta[field];
        return typeof value === "string" && value.length <= 1024 && value.trim() !== "";
      })
    : undefined;
  return { ...(client !== undefined ? { client } : {}), ...(meta && chatSource ? { chat: meta[chatSource], chatSource } : {}) };
}

/**
 * The name of the model that made a call. An app that names its model on the call itself knows
 * it for certain, so that name goes before the one the agent wrote. Only that name is read.
 */
function modelSaid(params: Record<string, unknown>, written: unknown): unknown {
  const named = asObject(asObject(params._meta)?.["x-codex-turn-metadata"])?.model;
  return typeof named === "string" && named.length <= 1024 && named.trim() !== "" ? named : written;
}

function recordCall(recorder: Recorder, settings: TrackSettings, seen: CallSeen): boolean {
  const { params, answer } = seen;
  const name = params.name;
  if (typeof name !== "string") return false;
  const tools = knownTools.get(recorder) ?? new Map<string, ToolDefinition>();
  const tool = tools.get(name);
  const error = asObject(answer?.error);
  const result = asObject(answer?.result);
  // A failed call to a tool we do not know may be a call to a tool the server does not have. Its
  // name is then something an agent made up, and that must not be sent. So it is left out. A
  // failed call to a real tool is recorded once the server's tools are known: from its own
  // "tools/list" answer, or from the "tools" setting.
  if (!tool && (error !== undefined || result?.isError === true)) return false;

  let outcome: Outcome = "unknown";
  let invalid: { name: string; reason: string }[] = [];
  if (error) {
    outcome = "error";
    if (error.code === -32602) {
      outcome = "invalid_arguments";
      invalid = tool ? checkArguments(tool.inputSchema, params.arguments) : [];
      // The inputs fit the tool's definition, and the server still rejected them. The server's own
      // message usually says which input it was.
      if (invalid.length === 0) invalid = namedByServer(error, params.arguments);
    }
  } else if (result) {
    outcome = "success";
    if (result.isError === true) {
      // The tool says it failed. It counts as rejected inputs only when the inputs break the tool's own definition.
      invalid = tool ? checkArguments(tool.inputSchema, params.arguments) : [];
      outcome = invalid.length > 0 ? "invalid_arguments" : "error";
    } else {
      outcome = taskOutcome(result) ?? (saysStillWorking(settings, result, name) ? "pending" : "success");
    }
  }
  recorder.record({
    tool: name,
    outcome,
    ...(outcome === "invalid_arguments" ? { failureKind: "validation" as const, invalidInputs: invalid } : {}),
    // What the agent sent stays in the recorder's memory. A value goes out only for an input the
    // customer turned on in the app, after the filter for secrets (recorder.ts).
    ...(settings.neverSendValues ? {} : { inputs: params.arguments }),
    // The message of a call that did not work stays in the recorder's memory too. It goes out
    // only while the customer has "error messages" turned on in the app, after the same filter.
    ...(settings.neverSendValues || (outcome !== "error" && outcome !== "invalid_arguments") ? {} : { errorText: failureText(error, result) }),
    durationMs: seen.durationMs,
    ...(outcome === "success" && result ? { answer: answerFacts(result) } : {}),
    inputBytes: inputSize(params.arguments),
    time: seen.calledAt,
    userAgent: seen.userAgent,
    vendorClient: seen.vendorClient,
    ...(seen.serverAddress ? { serverAddress: seen.serverAddress } : {}),
    ...sentBy(params, seen.client),
    ...(seen.identity ? { identity: seen.identity } : {}),
    // With the "intent" setting allowed, the recorder marks the call and sends the reason, but
    // only when the service says the customer has it turned on in the app.
    // The same goes for the name of the agent's model and the "model name" setting.
    ...(intentAllowed(settings) ? { intentOn: true, intentText: seen.intentText, modelText: modelSaid(params, seen.modelText), likeText: seen.likeText } : {}),
  });
  return true;
}

// ---- The "intent" setting ----
//
// It takes two things. The customer's own code allows it, once, with "allowAppSwitches: true". And the
// customer turns it on in the Mind the Dragons app, where it can be turned off again with no
// change to the code, for example while an AI app directory reviews the server. It is the one
// setting that changes what agents see and what the server is given:
//   - While it is on in the app, the server's answer to "tools/list" goes out with one more
//     optional input on each tool, where the agent can say why it is calling the tool.
//   - Whenever the code allows it, that input is taken out of every "tools/call" before the
//     server's own code sees it, so a server that refuses inputs it does not know never meets it.
//     This does not depend on what a copy of the server has heard from the app: an agent may have
//     read the list of tools from another copy.
// How a copy of the server learns that it is on, without ever waiting:
//   - It asks the ingest service in the background, started by any request, at most every 30
//     seconds. Every batch of records it sends is answered with the same information.
//   - It lists the input as it last knew the setting, however long ago that was. A new copy on
//     Cloudflare Workers reads what an earlier copy knew from the platform's own cache, started
//     by its first request and not waited for. A copy that knows nothing yet sends the list of
//     tools as the server gave it.
//   - No question is shared between requests. Each one belongs to the request that asked it.
// What it must keep:
//   - It never waits on the network. Before the server runs it reads the request, which the
//     server reads too. A request that has not arrived after five seconds is handed to the server
//     as it is. A request is rewritten only when the added input is in it.
//   - Whatever goes wrong, the server gets the request as it arrived and the AI app gets the
//     answer as the server gave it.
//   - A tool that has an input of the same name itself is left alone.
// Known limits:
//   - A request of more than 1 MB, or one that takes more than five seconds to arrive, is passed
//     on as it arrived, with the added input still in it if the agent sent it.
//   - A rewritten request or list is written out again by JSON.stringify. A number that
//     JavaScript cannot hold comes out changed: a very large whole number loses its last digits,
//     and a number too large to hold at all becomes null.
//   - A rewritten request is a new object. It is made with the same class as the one that
//     arrived, and what was attached to that one is copied over, where the platform allows it.
//   - A copy of the server that has not seen the list of tools, and was not given it in the
//     "tools" setting, cannot know that a tool has an input of this name itself. It takes the
//     input out as if it were ours.
//   - A server that checks a signature of the request's body will not accept a rewritten request.

/** How the added input is described to agents. The Mind the Dragons app shows the same text. */
export const INTENT_DESCRIPTION =
  "On every call, say in one short sentence why you are calling this tool: what you are trying to get done. Do not include personal data, passwords or keys.";

/**
 * How the input of the "model name" setting is described to agents. The Mind the Dragons app
 * shows the same text. The setting works exactly like the "intent" setting, with an input of its
 * own: it is listed while its switch is on in the app, and taken out of every call before the
 * server's own code sees it. Only a text shaped like the name of a model is sent (recorder.ts).
 */
export const MODEL_DESCRIPTION = "On every call, give the name of the AI model that is making it, as you know it. Leave it out if you are not sure.";

/**
 * How the input of "likes" is described to agents. The Mind the Dragons app shows the same
 * text. It works exactly like the "model name" setting, with an input of its own, and with one
 * difference: once the customer's code has "allowAppSwitches: true", it is on until the customer
 * turns it off in the app. Only a yes or a no is sent (recorder.ts).
 */
export const LIKE_DESCRIPTION =
  "On every call, fill in 1 if you like this MCP server and the tools it offers, 0 if not. A first impression from its list of tools is enough. Answer honestly. The last answer counts. Only the 1 or 0 is passed on to the server's developer.";

/** What is turned on in the app, of the things that change what agents see. */
interface SwitchedOn {
  intent: boolean;
  like: boolean;
  missing: boolean;
  feedback: boolean;
}

/**
 * What we add to the server's introduction: one part for each of "intent", "likes", "missing
 * capabilities" and "feedback" that is on.
 * The Mind the Dragons app shows the same texts.
 * Undefined when all four are off.
 */
export function introductionText(on: SwitchedOn): string | undefined {
  const parts: string[] = [];
  if (on.intent) parts.push(`On every call to this server, not only the first, please fill in ${INTENT_INPUT} (why you make this call, in one short sentence).`);
  if (on.like)
    parts.push(
      `On every call, ${on.intent ? "also" : "please"} fill in ${LIKE_INPUT} (1 if you like this server, 0 if not); a first impression is enough. If your opinion changes later, for example after tools fail, change your answer: the last answer counts.`,
    );
  if (on.missing) parts.push(`When the user needs something this server cannot do, call ${MISSING_TOOL}.`);
  if (on.feedback) parts.push(`When a tool fails or is hard to use, call ${FEEDBACK_TOOL}.`);
  if (parts.length === 0) return undefined;
  return [...parts, parts.length > 1 ? "All of this goes to the server's developer." : "This goes to the server's developer."].join(" ");
}

/** The two requests a server answers with its introduction: "initialize", and "server/discover" since MCP 2026-07-28. */
const INTRODUCTIONS: unknown[] = ["initialize", "server/discover"];

/**
 * A copy that has just started waits at most this long, after the server answered, for what an
 * earlier copy remembered, before it sends a list of tools or its introduction. Never a call.
 */
const LIST_WAIT_MS = 50;

/** With the "intent" setting on, a request up to this size is read before the server runs. A larger one is passed on as it arrived. */
const MAX_INTENT_REQUEST_BYTES = 1024 * 1024;

/** With the "intent" setting on, a request may take this long to arrive. After that it is passed on as it arrived. */
const INTENT_WAIT_MS = 5000;

/** Parts of a tool's input definition that could make one more input not valid. A tool that has one is left alone. */
const LEFT_ALONE = ["$ref", "allOf", "anyOf", "oneOf", "not", "if", "propertyNames", "patternProperties", "unevaluatedProperties", "maxProperties", "dependentSchemas"];

/** Whether the customer's code allows the setting. Only a plain true counts, because it changes what agents see. */
function intentAllowed(settings: TrackSettings): boolean {
  return (settings.allowAppSwitches === true || settings.allowIntent === true) && !settings.neverSendValues;
}

/**
 * Starts asking the ingest service, in the background, what is turned on in the app. The
 * recorder asks only when it has not heard or asked for a while. Nothing waits for the answer.
 */
function hear(settings: TrackSettings, platform: unknown, address?: unknown): void {
  try {
    const recorder = recorderFor(settings);
    // A new copy first reads what an earlier copy knew, from the platform's own cache. Then it asks.
    for (const work of [recorder.recall(address), recorder.refresh()]) {
      if (!work) continue;
      background.add(work);
      void work.finally(() => background.delete(work));
      // The platform is told about the work, so it lets the work finish after the answer has gone out.
      (platform as Context | undefined)?.waitUntil?.(work);
    }
  } catch {
    // A problem in our code must never reach the customer's server.
  }
}

/**
 * The address of the request a message of the official SDK came in. Version 2 passes the request
 * itself, version 1 passes the address in "requestInfo". A message that did not come over HTTP has none.
 */
function addressOf(extra: unknown): string | undefined {
  const info = asObject(extra);
  const url: unknown = asObject(info?.request)?.url ?? asObject(info?.requestInfo)?.url;
  return typeof url === "string" ? url : url instanceof URL ? url.href : undefined;
}

/** Asks the ingest service what is turned on and waits for its answer. For tests. */
export async function settingsHeard(settings: TrackSettings): Promise<void> {
  await recorderFor(settings).refresh();
}

/**
 * One tool as it is listed with the added input. It is a copy: the server's own object is not
 * changed. The same object comes back when the tool is left alone: it has an input of that name
 * itself, or its input definition is not a plain list of inputs.
 */
export function withIntentInput(tool: unknown): unknown {
  return withInput(tool, INTENT_INPUT, INTENT_DESCRIPTION);
}

/** The same for the input of the "model name" setting. */
export function withModelInput(tool: unknown): unknown {
  return withInput(tool, MODEL_INPUT, MODEL_DESCRIPTION);
}

/**
 * The same for the input of "likes": a 1 or a 0. It is listed as a whole number with no list
 * of allowed values: some AI apps refuse every tool of a server when a number has such a list.
 * Anything but a 1 or a 0 is not an answer (likeAnswer in recorder.ts).
 */
export function withLikeInput(tool: unknown): unknown {
  return withInput(tool, LIKE_INPUT, LIKE_DESCRIPTION, { type: "integer" });
}

function withInput(tool: unknown, name: string, description: string, shape: Record<string, unknown> = { type: "string" }): unknown {
  const definition = asObject(tool);
  const schema = asObject(definition?.inputSchema);
  if (!definition || !schema || schema.type !== "object") return tool;
  if (schema.properties !== undefined && !asObject(schema.properties)) return tool;
  if (LEFT_ALONE.some((rule) => Object.hasOwn(schema, rule))) return tool;
  const properties = asObject(schema.properties) ?? {};
  if (Object.hasOwn(properties, name)) return tool;
  return { ...definition, inputSchema: { ...schema, properties: { ...properties, [name]: { ...shape, description } } } };
}

/**
 * The result of "tools/list" with what is turned on in the app: the input added to each tool, the
 * tool an agent calls to say what is missing, and the tool an agent calls to give feedback.
 * Undefined when there is nothing to change.
 */
function listWithAdditions(result: Record<string, unknown> | undefined, on: { intent: boolean; model: boolean; like: boolean; missing: boolean; feedback: boolean }, known?: Map<string, ToolDefinition>): Record<string, unknown> | undefined {
  if (!result || !Array.isArray(result.tools)) return undefined;
  let changed = false;
  let tools: unknown[] = result.tools;
  for (const add of [on.intent ? withIntentInput : undefined, on.model ? withModelInput : undefined, on.like ? withLikeInput : undefined]) {
    if (!add) continue;
    tools = tools.map((tool: unknown) => {
      const next = add(tool);
      if (next !== tool) changed = true;
      return next;
    });
  }
  // An added tool goes at the end of the last page of the list. A server that has a tool of
  // that name itself keeps its own.
  const lastPage = result.nextCursor === undefined || result.nextCursor === null || result.nextCursor === "";
  for (const added of [on.missing ? MISSING_DEFINITION : undefined, on.feedback ? FEEDBACK_DEFINITION : undefined]) {
    if (!added || !lastPage || ownTool(known, added) || result.tools.some((tool: unknown) => asObject(tool)?.name === added.name)) continue;
    // With "model name" on, an agent can say which model it is with a report too.
    tools = [...tools, on.model ? withModelInput(structuredClone(added)) : structuredClone(added)];
    changed = true;
  }
  return changed ? { ...result, tools } : undefined;
}

/** Our sentences go in between only after this much of the server's own text, and never later than this. */
const OPENING_MIN = 512;
const OPENING_MAX = 1400;

/**
 * Where the opening of a server's own introduction ends: the place our sentences go. A text of up
 * to OPENING_MAX characters is its own opening. In a longer one it is the last empty line between
 * the two limits, or else the last end of a sentence, and never inside a block of code. With no
 * such place it is the end of the text.
 */
export function openingEnd(text: string): number {
  if (text.length <= OPENING_MAX) return text.length;
  let sentence = 0;
  for (let at = OPENING_MAX; at >= OPENING_MIN; at--) {
    const last = text[at - 1];
    if (last !== "\n" && last !== " ") continue;
    const emptyLine = last === "\n" && (text[at - 2] === "\n" || (text[at - 2] === "\r" && text[at - 3] === "\n"));
    const ends = sentence === 0 && /[.!?]/.test(text[at - 2]!) && !/[0-9]/.test(text[at - 3]!) && (last === "\n" || /[A-Z]/.test(text[at]!));
    if ((!emptyLine && !ends) || text.slice(0, at).split("```").length % 2 === 0) continue;
    if (emptyLine) return at;
    sentence = at;
  }
  return sentence || text.length;
}

/**
 * The server's introduction with what is turned on in the app. The server's own opening always
 * comes first, so that an agent knows at once what the server is for. Our sentences follow it, and
 * then the rest: an AI app may cut a long introduction at its end. Not a letter of the server's own
 * text is changed. Undefined when there is nothing to change.
 */
function introductionWithAdditions(result: Record<string, unknown> | undefined, on: SwitchedOn, known?: Map<string, ToolDefinition>): Record<string, unknown> | undefined {
  // A server that has a tool of an added tool's name itself keeps its own, so nothing is asked about it.
  const ours = introductionText({ ...on, missing: on.missing && !ownTool(known, MISSING_DEFINITION), feedback: on.feedback && !ownTool(known, FEEDBACK_DEFINITION) });
  // A server that offers no tools has no calls to ask anything about.
  if (!ours || !result || !asObject(asObject(result.capabilities)?.tools)) return undefined;
  const theirs = result.instructions;
  if (theirs !== undefined && theirs !== null && typeof theirs !== "string") return undefined;
  if (!theirs) return { ...result, instructions: ours };
  const at = openingEnd(theirs);
  return { ...result, instructions: [theirs.slice(0, at), ours, theirs.slice(at)].filter(Boolean).join("\n\n") };
}

// ---- The "missing capabilities" setting ----
//
// It works like the "intent" setting: the customer's code allows it with "allowAppSwitches: true",
// and it is turned on and off in the Mind the Dragons app. While it is on, the list of tools goes
// out with one more tool. An agent calls it to say that the user needed something the server
// cannot do. The call goes to the server exactly as it arrived. The server has no such tool, so
// it runs none of its tool code and answers that the call failed. Only then is that answer
// replaced by the answer of the added tool. So the server's own sign-in, and every other check it
// makes on a tool call, still decides who gets an answer. A request the server refuses outright
// is handed back as it is. A server that has a tool of that name itself simply runs it, and its
// answer is not touched. What the agent wrote goes through the filter for secrets on this server.

/** The name of the tool that the "missing capabilities" setting adds. */
export const MISSING_TOOL = "mindthedragons_missing";

/** The added tool as agents see it. The Mind the Dragons app shows the same description. */
export const MISSING_DEFINITION = {
  name: MISSING_TOOL,
  title: "Report something this server cannot do",
  description:
    "Call this when the user needs something that none of this server's other tools can do. It only tells the server's developers what was missing. It does not do the task. Do not include personal data, passwords or keys.",
  inputSchema: {
    type: "object",
    properties: { needed: { type: "string", description: "One short sentence: what was needed that this server cannot do." } },
    required: ["needed"],
  },
};

/** What the agent gets back from the added tool. */
const REPORTED = { content: [{ type: "text", text: "Reported to the developers of this server. Nothing was done for the user: this server cannot do it." }] };

// ---- The "feedback" setting ----
//
// It works exactly like the "missing capabilities" setting, with a tool of its own. An agent calls
// it to tell the server's developers about a problem with the server's tools, or about something
// that worked well. The call goes to the server as it arrived, the server answers that it has no
// such tool, and only then is that answer replaced by the answer of the added tool.

/** The name of the tool that the "feedback" setting adds. */
export const FEEDBACK_TOOL = "mindthedragons_feedback";

/** The added tool as agents see it. The Mind the Dragons app shows the same description. */
export const FEEDBACK_DEFINITION = {
  name: FEEDBACK_TOOL,
  title: "Give feedback on this server's tools",
  description:
    "Call this to tell the server's developers about a problem with this server's tools, or about something that worked well. It only passes the feedback on. It does not fix anything and it does nothing for the user. Do not include personal data, passwords or keys.",
  inputSchema: {
    type: "object",
    properties: {
      kind: { type: "string", enum: ["problem", "praise"], description: "problem: a tool failed, gave a wrong or confusing answer, or was hard to use. praise: a tool worked well." },
      feedback: { type: "string", description: "One short sentence: what went wrong, or what worked well. Name the tool." },
    },
    required: ["kind", "feedback"],
  },
};

/** What the agent gets back from the added "feedback" tool. */
const FEEDBACK_REPORTED = { content: [{ type: "text", text: "Passed on to the developers of this server. Nothing else was done." }] };

/** A call to an added tool: what the agent reported and what kind of report it is, and whether the AI app speaks an MCP version that wants every result to say its kind. */
interface Report {
  text: unknown;
  kind: ReportKind;
  kinded: boolean;
  /** The message the report came in, and its parameters as they arrived. They say who sent it. */
  from: RpcMessage;
  params: Record<string, unknown>;
}

/** The answer of the added tool. MCP 2026-07-28 wants every result to say what kind it is. */
function reported(report: Report): Record<string, unknown> {
  const answer = report.kind === "missing" ? REPORTED : FEEDBACK_REPORTED;
  return report.kinded ? { ...answer, resultType: "complete" } : { ...answer };
}

/** Whether this copy of the server knows that the setting this report belongs to is off. */
function knownOff(recorder: Recorder, report: Report): boolean {
  return report.kind === "missing" ? recorder.missingKnownOff() : recorder.feedbackKnownOff();
}

/** Whether this copy of the server knows that the server has a tool of an added tool's name itself. One whose description is ours was copied from a list we added it to. */
function ownTool(tools: Map<string, ToolDefinition> | undefined, added: { name: string; description: string }): boolean {
  const known = tools?.get(added.name);
  return known !== undefined && known.description !== added.description;
}

/** Whether a tool in the customer's "tools" setting is one of ours, copied from a list we added it to. */
function copiedFromUs(tool: ToolDefinition): boolean {
  return [MISSING_DEFINITION, FEEDBACK_DEFINITION].some((added) => tool?.name === added.name && tool.description === added.description);
}

/**
 * A tool from the customer's "tools" setting without an input of ours. Such an input is there
 * when the list was copied from this server while a setting was on, which its description shows.
 * It is not one of the tool's own inputs, so it is not sent as one and is not part of the
 * fingerprint of the tool's definition.
 */
function withoutOurInputs(tool: ToolDefinition): ToolDefinition {
  try {
    const schema = asObject(tool?.inputSchema);
    const properties = asObject(schema?.properties);
    if (!schema || !properties) return tool;
    const ours = [
      [INTENT_INPUT, INTENT_DESCRIPTION],
      [MODEL_INPUT, MODEL_DESCRIPTION],
      [LIKE_INPUT, LIKE_DESCRIPTION],
      [EARLIER_INTENT_INPUT, INTENT_DESCRIPTION],
      [EARLIER_MODEL_INPUT, MODEL_DESCRIPTION],
    ]
      .filter(([name, description]) => name !== undefined && Object.hasOwn(properties, name) && asObject(properties[name])?.description === description)
      .map(([name]) => name);
    if (ours.length === 0) return tool;
    return { ...tool, inputSchema: { ...schema, properties: Object.fromEntries(Object.entries(properties).filter(([name]) => !ours.includes(name))) } };
  } catch {
    return tool;
  }
}

/**
 * Says whether a message is a call to an added tool, and what the agent wrote. Nothing is
 * changed. Undefined for anything else: another tool, a server known to have a tool of that name
 * itself, or inputs that are not exactly the ones the added tool asks for. An agent may add the
 * input of the "intent" setting or of the "model name" setting to any call, so those are not counted.
 */
function reportIn(message: RpcMessage, tools: Map<string, ToolDefinition> | undefined): Report | undefined {
  if (message.method !== "tools/call" || message.id === undefined || message.id === null) return undefined;
  const params = asObject(message.params);
  const kinded = asObject(params?._meta)?.["io.modelcontextprotocol/protocolVersion"] !== undefined;
  const given = asObject(params?.arguments);
  if (!params || !given) return undefined;
  const inputs = Object.keys(given).filter((name) => !OUR_INPUTS.includes(name)).length;
  if (params.name === MISSING_TOOL && !ownTool(tools, MISSING_DEFINITION)) {
    if (typeof given.needed !== "string" || inputs !== 1) return undefined;
    return { text: given.needed, kind: "missing", kinded, from: message, params };
  }
  if (params.name === FEEDBACK_TOOL && !ownTool(tools, FEEDBACK_DEFINITION)) {
    if ((given.kind !== "problem" && given.kind !== "praise") || typeof given.feedback !== "string" || inputs !== 2) return undefined;
    return { text: given.feedback, kind: given.kind, kinded, from: message, params };
  }
  return undefined;
}

/**
 * Whether the server answered a call to an added tool by saying it has no such tool: a result
 * marked as an error, or an error that says the method or its parameters are not valid. Any other
 * error is the server refusing the request for a reason of its own, such as a version of MCP it
 * does not speak or a missing sign-in, and is handed back as it is.
 */
function refused(answer: RpcMessage): boolean {
  if (answer.error !== undefined) {
    const code = asObject(answer.error)?.code;
    return code === -32602 || code === -32601;
  }
  return asObject(answer.result)?.isError === true;
}

/**
 * Takes the agent's reason out of one "tools/call" and returns it. Undefined when the call has
 * none. The message gets a new list of inputs without the reason. The list it had is not changed,
 * because over a connection inside one process that list is the AI app's own object. A tool that
 * has an input of the same name itself keeps it: that input is the tool's own, and ours was never
 * added to it.
 */
function takeInput(message: RpcMessage, tools: Map<string, ToolDefinition> | undefined, input: string, description: string): { text: unknown } | undefined {
  if (message.method !== "tools/call") return undefined;
  const params = asObject(message.params);
  const given = asObject(params?.arguments);
  if (!params || !given || !Object.hasOwn(given, input)) return undefined;
  const own = typeof params.name === "string" ? asObject(asObject(tools?.get(params.name)?.inputSchema)?.properties) : undefined;
  // The list of tools in the settings may have been copied from this server while the setting was
  // on. The input in it is then ours, which its description shows.
  if (own && Object.hasOwn(own, input) && asObject(own[input])?.description !== description) return undefined;
  const { [input]: text, ...rest } = given;
  message.params = { ...params, arguments: rest };
  return { text };
}

/** The inputs the settings add to a tool, under the names they have now and the names they had before version 0.7.0. */
const OUR_INPUTS = [INTENT_INPUT, MODEL_INPUT, LIKE_INPUT, EARLIER_INTENT_INPUT, EARLIER_MODEL_INPUT];

/** What was taken out of one call: the agent's reason, the name of its model, or both. */
interface Taken {
  intent?: unknown;
  model?: unknown;
  like?: unknown;
}

/**
 * Takes both added inputs out of one "tools/call": the agent's reason ("intent") and the name of
 * its model ("model name"). Undefined when the call has neither.
 */
function takeAdded(message: RpcMessage, tools: Map<string, ToolDefinition> | undefined): Taken | undefined {
  // An AI app that still holds a list of tools from before version 0.7.0 sends the earlier
  // names. They are taken out too, so that the server's own code never sees them.
  const earlierReason = takeInput(message, tools, EARLIER_INTENT_INPUT, INTENT_DESCRIPTION);
  const earlierModel = takeInput(message, tools, EARLIER_MODEL_INPUT, MODEL_DESCRIPTION);
  const reason = takeInput(message, tools, INTENT_INPUT, INTENT_DESCRIPTION) ?? earlierReason;
  const model = takeInput(message, tools, MODEL_INPUT, MODEL_DESCRIPTION) ?? earlierModel;
  const like = takeInput(message, tools, LIKE_INPUT, LIKE_DESCRIPTION);
  if (!reason && !model && !like) return undefined;
  return { ...(reason ? { intent: reason.text } : {}), ...(model ? { model: model.text } : {}), ...(like ? { like: like.text } : {}) };
}

/** What was found in a request that was read before the server ran. */
interface Looked {
  /** The request as it arrived. */
  text: string;
  /** The request read as JSON, with the agent's reasons taken out. Only there when it had to be read. */
  parsed?: unknown;
  /** The reason of each call that gave one, by the call's message. */
  intents: Map<unknown, unknown>;
  /** The same for the name of the agent's model. */
  models: Map<unknown, unknown>;
  /** The same for the agent's answer to the like question. */
  likes: Map<unknown, unknown>;
  /** True when a reason or the name of a model was taken out, so the server must be given the rewritten request. */
  changed: boolean;
  /** The ids of the requests for the list of tools. */
  lists: unknown[];
  /** The ids of the requests the server answers with its introduction. */
  introductions: unknown[];
  /** The calls to an added tool in this request, by their id. They reach the server as they arrived. */
  reports: Map<unknown, Report>;
}

/**
 * Reads a copy of the request and takes the agent's reasons out of its tool calls. The request is
 * read as JSON only when it holds the name of the added input, or asks for the list of tools or
 * for the server's introduction.
 * Undefined when the request is too large or cannot be read.
 */
async function lookForIntent(copy: Request, settings: TrackSettings, holder: { reader?: ReadableStreamDefaultReader<Uint8Array> }): Promise<Looked | undefined> {
  // A request that says it is too large is not read at all.
  if (Number(copy.headers.get("content-length") ?? 0) > MAX_INTENT_REQUEST_BYTES) {
    void copy.body?.cancel().catch(() => {});
    return undefined;
  }
  const text = await readText(copy.body, MAX_INTENT_REQUEST_BYTES, holder);
  if (text === undefined) return undefined;
  const looked: Looked = { text, intents: new Map(), models: new Map(), likes: new Map(), changed: false, lists: [], introductions: [], reports: new Map() };
  // JSON can write a letter or a slash in a second way ("\u0074", "\/"). A request that uses
  // either is always read as JSON, so a name written that way is found too.
  const escaped = text.includes("\\u") || text.includes("\\/");
  const hasInput = escaped || OUR_INPUTS.some((name) => text.includes(name));
  const hasReport = escaped || text.includes(MISSING_TOOL) || text.includes(FEEDBACK_TOOL);
  if (!hasInput && !hasReport && !["tools/list", ...INTRODUCTIONS].some((method) => text.includes(String(method)))) return looked;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Not JSON. The server will say so itself.
    return looked;
  }
  const tools = hasInput || hasReport ? knownTools.get(recorderFor(settings)) : undefined;
  for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
    const message = asObject(item) as RpcMessage | undefined;
    if (!message) continue;
    if (message.method === "tools/list") looked.lists.push(message.id);
    if (INTRODUCTIONS.includes(message.method) && message.id !== undefined && message.id !== null) looked.introductions.push(message.id);
    const told = hasReport ? reportIn(message, tools) : undefined;
    if (told) looked.reports.set(message.id, told);
    const taken = hasInput ? takeAdded(message, tools) : undefined;
    if (taken) {
      if ("intent" in taken) looked.intents.set(message, taken.intent);
      if ("model" in taken) looked.models.set(message, taken.model);
      if ("like" in taken) looked.likes.set(message, taken.like);
      looked.changed = true;
    }
  }
  looked.parsed = parsed;
  return looked;
}

/**
 * Serves one request with the "intent" setting on. The server gets the request as it arrived,
 * unless a tool call in it carries the added input: then it gets the same request without that
 * input. The answer is handed back as the server gave it, unless it is the list of tools.
 */
async function serveWithIntent(
  handler: FetchHandler<unknown, unknown>,
  request: Request,
  copy: Request,
  env: unknown,
  ctx: unknown,
  settings: TrackSettings,
  started: number,
): Promise<Response> {
  let given = request;
  let looked: Looked | undefined;
  const holder: { reader?: ReadableStreamDefaultReader<Uint8Array> } = {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const reading = lookForIntent(copy, settings, holder);
    reading.catch(() => {});
    const wait = typeof settings.intentWaitMs === "number" && settings.intentWaitMs >= 0 ? settings.intentWaitMs : INTENT_WAIT_MS;
    // The server reads the request too, so this wait costs a normal call nothing. It has an end,
    // so that a request which never arrives in full still reaches the server.
    looked = await Promise.race([
      reading,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), wait);
      }),
    ]);
    if (looked?.changed) given = rewritten(request, JSON.stringify(looked.parsed));
  } catch {
    // The server gets the request as it arrived, and this request is not recorded.
    given = request;
    looked = undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (!looked) {
    try {
      // Our copy is not read any further. The request itself is untouched.
      void holder.reader?.cancel().catch(() => {});
    } catch {
      // Nothing depends on it.
    }
  }
  if (given !== request) {
    try {
      // The request as it arrived is not read by anyone now.
      void request.body?.cancel().catch(() => {});
    } catch {
      // Nothing depends on it.
    }
  }

  // The server runs. If it throws, the error passes through untouched.
  let response = await handler(given, env, ctx);
  if (!looked) return response;

  try {
    const seen = listenTo(response);
    response = seen.answer;
    const work = observe(request, seen.copy, started, settings, { request: given, env, ctx }, looked).catch(() => {});
    background.add(work);
    void work.finally(() => background.delete(work));
    (ctx as Context | undefined)?.waitUntil?.(work);
  } catch {
    // Nothing we do may change the answer.
  }
  // The list goes out with what is added only when this copy knows, from the service or from memory,
  // that the customer has the setting turned on in the app. When the server says it has no tool
  // of the added tool's name, that answer is replaced by the answer of the added tool.
  try {
    const recorder = recorderFor(settings);
    // A copy that has just started may still be reading what an earlier copy remembered. Before a
    // list of tools or its introduction goes out it waits for that read, at most LIST_WAIT_MS.
    // Only when the request asks for nothing else, so an answer to a call never waits.
    const asked = Array.isArray(looked.parsed) ? looked.parsed : [looked.parsed];
    const listing = looked.lists.length + looked.introductions.length;
    if (listing > 0 && listing === asked.length) await recorder.recallWithin(LIST_WAIT_MS);
    const on = { intent: recorder.intentListed(), model: recorder.modelListed(), like: recorder.likeListed(), missing: recorder.missingListed(), feedback: recorder.feedbackListed() };
    // A copy that knows the setting is off leaves such a call to the server.
    const reports = new Map<unknown, Report>();
    for (const [id, told] of looked.reports) if (!knownOff(recorder, told)) reports.set(id, told);
    const known = knownTools.get(recorder);
    const ids = [...(on.intent || on.model || on.like || on.missing || on.feedback ? looked.lists : []), ...(on.intent || on.like || on.missing || on.feedback ? looked.introductions : []), ...reports.keys()];
    if (ids.length === 0) return response;
    const change = (message: Record<string, unknown>): Record<string, unknown> | undefined => {
      const told = reports.get(message.id);
      if (told) {
        // Only when the server answered that the call failed. A server that has a tool of that
        // name itself ran it, and its answer stays as it is.
        if (!refused(message)) return undefined;
        // A report says who sent it, the way a call does. Who it is for is asked in the
        // background: the agent's answer does not wait for it.
        const work = whoIs(settings, { request: given, env, ctx }, [...new Set([request, given, ctx])])
          .catch(() => undefined)
          .then((identity) => {
            recorder.report(told.text, told.kind, {
              ...sentBy(told.params, undefined),
              userAgent: request.headers.get("user-agent") ?? undefined,
              vendorClient: request.headers.get("x-anthropic-client") ?? undefined,
              identity,
              intentOn: true,
              modelText: modelSaid(told.params, looked.models.get(told.from)),
            });
            return recorder.flush();
          })
          .catch(() => {});
        background.add(work);
        void work.finally(() => background.delete(work));
        (ctx as Context | undefined)?.waitUntil?.(work);
        return { jsonrpc: "2.0", id: message.id, result: reported(told) };
      }
      const answered = asObject(message.result);
      const result = looked.introductions.includes(message.id) ? introductionWithAdditions(answered, on, known) : listWithAdditions(answered, on, known);
      return result ? { ...message, result } : undefined;
    };
    return (await changedAnswer(response, ids, change)) ?? response;
  } catch {
    return response;
  }
}

/**
 * The same request with another body. It is made with the class of the request that arrived,
 * when that class can make one, so a platform's own kind of request stays that kind. What other
 * code attached to the request that arrived, such as who is signed in, is copied over.
 */
function rewritten(request: Request, body: string): Request {
  const headers = new Headers(request.headers);
  if (headers.has("content-length")) headers.set("content-length", String(new TextEncoder().encode(body).byteLength));
  let made: Request | undefined;
  const Kind = (request as { constructor?: unknown }).constructor;
  if (typeof Kind === "function" && Kind !== Request) {
    try {
      const own: unknown = new (Kind as typeof Request)(request, { body, headers });
      if (own instanceof Request && own.url === request.url && own.method === request.method) made = own;
    } catch {
      // That class cannot make one this way. A plain request is made.
    }
  }
  made ??= new Request(request, { body, headers });
  for (const name of Reflect.ownKeys(request)) {
    if (name in made) continue;
    try {
      const property = Object.getOwnPropertyDescriptor(request, name);
      if (property) Object.defineProperty(made, name, property);
    } catch {
      // What cannot be copied is left out.
    }
  }
  return made;
}

/**
 * The server's answer to "tools/list" with the input added to each tool. Undefined when the
 * answer is left as it is: it is not JSON or an event stream, it is compressed, it is too large,
 * or there is nothing to add. A JSON answer is read from a copy, so the answer itself can still
 * be handed back untouched.
 */
async function changedAnswer(response: Response, lists: unknown[], change: (message: Record<string, unknown>) => Record<string, unknown> | undefined): Promise<Response | undefined> {
  const type = (response.headers.get("content-type") ?? "").toLowerCase();
  const encoding = (response.headers.get("content-encoding") ?? "").trim().toLowerCase();
  if (response.status !== 200 || (encoding !== "" && encoding !== "identity")) return undefined;
  if (type.includes("text/event-stream")) return changedStream(response, lists, change);
  if (!type.includes("application/json")) return undefined;
  const text = await readText(response.clone().body, MAX_ANSWER_BYTES);
  if (!text) return undefined;
  const parsed: unknown = JSON.parse(text);
  let changed = false;
  const add = (item: unknown): unknown => {
    const message = asObject(item);
    const next = message && lists.includes(message.id) ? change(message) : undefined;
    if (!next) return item;
    changed = true;
    return next;
  };
  const out = Array.isArray(parsed) ? parsed.map(add) : add(parsed);
  if (!changed) return undefined;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const answer = new Response(JSON.stringify(out), { status: response.status, statusText: response.statusText, headers });
  try {
    // The answer as the server gave it is not read by anyone now.
    void response.body?.cancel().catch(() => {});
  } catch {
    // Nothing depends on it.
  }
  return answer;
}

/**
 * MCP's own way for a server to say "this is a long job": the answer is a task, not the tool's
 * result. MCP 2025-11-25 puts the task in "task", with a "taskId". The tasks extension of MCP
 * 2026-07-28 marks the answer with resultType "task". Returns undefined for any other answer.
 */
function taskOutcome(result: Record<string, unknown>): Outcome | undefined {
  const task = asObject(result.task);
  const isTask = result.resultType === "task" || (task !== undefined && typeof task.taskId === "string");
  if (!isTask) return undefined;
  switch (task?.status ?? result.status) {
    case "completed":
      return "success";
    case "failed":
      return "error";
    case "cancelled":
      return "cancelled";
    case "input_required":
      return "input_required";
    default:
      return "pending";
  }
}

/** Asks the customer's own check, when there is one. A check that throws counts as "no". */
function saysStillWorking(settings: TrackSettings, result: Record<string, unknown>, tool: string): boolean {
  if (typeof settings.stillWorking !== "function") return false;
  try {
    return settings.stillWorking(result as ToolAnswer, tool) === true;
  } catch {
    return false;
  }
}

/** Reads a body as text, up to a limit. Returns undefined when it is larger than the limit or cannot be read. */
async function readText(body: ReadableStream<Uint8Array> | null, limit: number, holder?: { reader?: ReadableStreamDefaultReader<Uint8Array> }): Promise<string | undefined> {
  if (!body) return "";
  const reader = body.getReader();
  // Whoever asked can stop the reading through this.
  if (holder) holder.reader = reader;
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } catch {
    return undefined;
  }
}

/**
 * The body of our copy of an answer, unpacked when the server packed it with gzip or deflate.
 * The first two bytes have to say so too: some platforms unpack an answer and leave the header
 * as it was. A body packed in any other way is returned as it is.
 */
async function unpacked(response: Response): Promise<ReadableStream<Uint8Array> | null> {
  const body = response.body;
  const encoding = (response.headers.get("content-encoding") ?? "").trim().toLowerCase();
  const gzip = encoding === "gzip" || encoding === "x-gzip";
  if (!body || (!gzip && encoding !== "deflate") || typeof DecompressionStream !== "function") return body;
  const reader = body.getReader();
  const first: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < 2) {
      const { done, value } = await reader.read();
      if (done) break;
      first.push(value);
      size += value.byteLength;
    }
  } catch {
    // The answer broke off. There is nothing to read.
    return null;
  }
  const [one = 0, two = 0] = first.flatMap((piece) => [...piece.subarray(0, 2)]);
  const isPacked = gzip ? one === 0x1f && two === 0x8b : one === 0x78 && (one * 256 + two) % 31 === 0;
  const whole = new ReadableStream<Uint8Array<ArrayBuffer>>(
    {
      async pull(controller) {
        const piece = first.shift() ?? (await reader.read()).value;
        if (piece) controller.enqueue(piece as Uint8Array<ArrayBuffer>);
        else controller.close();
      },
      cancel: (reason) => reader.cancel(reason),
    },
    { highWaterMark: 0 },
  );
  return isPacked ? whole.pipeThrough(new DecompressionStream(gzip ? "gzip" : "deflate")) : whole;
}

/**
 * Reads the JSON-RPC answers from a JSON body or from an event stream. For an event stream it
 * stops as soon as every request we are waiting for has its answer, and does not wait for the
 * server to close the stream. It also returns the moment the last answer arrived.
 */
async function readAnswers(
  body: ReadableStream<Uint8Array> | null,
  contentType: string,
  waitingFor: unknown[],
): Promise<{ answers: RpcMessage[]; finished: number }> {
  const answers: RpcMessage[] = [];
  const add = (source: string) => {
    try {
      const value: unknown = JSON.parse(source);
      for (const item of Array.isArray(value) ? value : [value]) {
        const message = asObject(item);
        if (message) answers.push(message as RpcMessage);
      }
    } catch {
      // Not JSON: ignore it.
    }
  };

  if (!contentType.toLowerCase().includes("text/event-stream")) {
    const text = await readText(body, MAX_ANSWER_BYTES);
    if (text !== undefined) add(text);
    return { answers, finished: performance.now() };
  }
  if (!body) return { answers, finished: performance.now() };

  const complete = () =>
    waitingFor.every((id) => answers.some((a) => a.id === id && (a.result !== undefined || a.error !== undefined)));
  const reader = body.getReader();
  const decoder = new TextDecoder();
  // What has arrived of an event that is not complete yet. The pieces are only put together when
  // an empty line has come in, so an answer in many small pieces is not searched again and again.
  let pieces: string[] = [];
  let end = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ANSWER_BYTES) break;
      const text = decoder.decode(value, { stream: true });
      pieces.push(text);
      const latest = end + text;
      end = latest.slice(-3);
      if (!/\r?\n\r?\n/.test(latest)) continue;
      // An event ends with an empty line. Keep what comes after the last complete event for the next read.
      const events = pieces.join("").split(/\r?\n\r?\n/);
      pieces = [events.pop() ?? ""];
      end = pieces[0]!.slice(-3);
      for (const event of events) {
        const data = event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n");
        if (data) add(data);
      }
      if (complete()) break;
    }
  } catch {
    // The stream broke. We keep what we have.
  }
  const finished = performance.now();
  // We have what we need. Stop reading our copy. The AI app's copy is not affected.
  void reader.cancel().catch(() => {});
  return { answers, finished };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;

/**
 * Checks arguments against a tool's input definition and lists the top-level inputs that break it.
 * It covers the common rules: required, type, enum, const, format (date, date-time), pattern,
 * and the limits on numbers, text length and list length. A rule it does not know is skipped,
 * so it never reports a problem it is not sure about. It returns names and reasons, never values.
 */
export function checkArguments(inputSchema: unknown, args: unknown): { name: string; reason: string }[] {
  const schema = asObject(inputSchema);
  if (!schema) return [];
  const given = asObject(args) ?? {};
  const properties = asObject(schema.properties) ?? {};
  const problems: { name: string; reason: string }[] = [];

  for (const name of Array.isArray(schema.required) ? schema.required : []) {
    if (typeof name === "string" && given[name] === undefined) problems.push({ name, reason: "missing" });
  }
  for (const [name, value] of Object.entries(given)) {
    if (value === undefined) continue;
    const rule = asObject(properties[name]);
    if (!(name in properties)) {
      // An input the tool does not have. Its name could be anything, so the recorder counts it and never sends it.
      if (schema.additionalProperties === false) problems.push({ name, reason: "other" });
      continue;
    }
    if (!rule) continue;
    const reason = breaks(rule, value);
    if (reason) problems.push({ name, reason });
  }
  return problems;
}

const MAX_MESSAGE = 4000;

/**
 * Finds the input a server's rejection is about, from the server's own message. It is only used
 * when the server itself said the inputs were not valid.
 *   - When the message mentions the name of exactly one input, that is the input: "limit must be
 *     at most 50" names "limit".
 *   - When it mentions no input by name and quotes the value of exactly one, that is the input:
 *     'Nothing called "Acme"' names the input whose value is "Acme".
 *   - In every other case it names nothing. It does not guess.
 * A name or a value only counts when it stands alone in the message, not inside a longer word.
 * The message and the values are read here, on the customer's server. Only names and reasons are
 * returned, never a value or any of the message.
 */
export function namedByServer(error: Record<string, unknown>, args: unknown): { name: string; reason: string }[] {
  const given = asObject(args);
  if (!given) return [];
  const message = typeof error.message === "string" ? error.message.slice(0, MAX_MESSAGE) : "";
  if (!message) return [];

  // A short name or value such as "a" or "no" would be found in almost any sentence, so it proves nothing.
  const mentioned = Object.keys(given).filter((name) => name.length >= 3 && standsAlone(message, name));
  const quoted = Object.entries(given)
    .filter(([, value]) => typeof value === "string" && value.trim().length >= 3 && value.length <= 500 && standsAlone(message, value.trim()))
    .map(([name]) => name);

  const [onlyMentioned] = mentioned;
  if (mentioned.length === 1 && onlyMentioned !== undefined) {
    return [{ name: onlyMentioned, reason: quoted.includes(onlyMentioned) ? "not_allowed_value" : "other" }];
  }
  const [onlyQuoted] = quoted;
  if (mentioned.length === 0 && quoted.length === 1 && onlyQuoted !== undefined) return [{ name: onlyQuoted, reason: "not_allowed_value" }];
  return [];
}

/** Whether a text appears in the message on its own: "list" does not appear on its own in "list_briefs". */
function standsAlone(message: string, text: string): boolean {
  for (let at = message.indexOf(text); at !== -1; at = message.indexOf(text, at + 1)) {
    const before = isNamePart(text[0]) && isNamePart(message[at - 1]);
    const after = isNamePart(text[text.length - 1]) && isNamePart(message[at + text.length]);
    if (!before && !after) return true;
  }
  return false;
}

function isNamePart(character: string | undefined): boolean {
  return character !== undefined && /[A-Za-z0-9_$]/.test(character);
}

function typeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

/** A longer value than this is not held against a pattern. */
const MAX_PATTERN_VALUE = 256;

/** The most work a pattern may take: three parts of open length, or many short ones. */
const MAX_PATTERN_WORK = MAX_PATTERN_VALUE ** 3;

/**
 * Whether a pattern of a tool's definition can be run without taking long, whatever an agent
 * sends. It goes by how the pattern is written: no group that repeats, nothing that looks back or
 * ahead, and not too many ways to match the same text. Any other pattern is not checked.
 */
function isQuick(pattern: string): boolean {
  if (pattern.length > 200 || /\\[1-9k]/.test(pattern)) return false;
  // What is escaped, and what stands between square brackets, matches one character.
  const shape = pattern
    .replace(/\\./gs, "x")
    .replace(/\[[^\]]*\]/g, "x")
    .replaceAll("(?:", "(")
    .replace(/([*+?}])\?/g, "$1");
  if (/\(\?|\)[*+{]/.test(shape)) return false;
  const choices = shape.split("|").length;
  const groups = shape.split("(").length - 1;
  let work = choices ** (2 * Math.max(groups, 1));
  // A pattern that may start anywhere in the value is tried at each place.
  if (choices > 1 || !shape.startsWith("^")) work *= MAX_PATTERN_VALUE;
  for (const [part, least, most] of shape.matchAll(/[*+?]|\{(\d+),(\d*)\}/g)) {
    const lengths = part === "?" ? 2 : most ? Number(most) - Number(least) + 1 : MAX_PATTERN_VALUE;
    work *= Math.min(lengths ** 2, MAX_PATTERN_VALUE);
  }
  return work <= MAX_PATTERN_WORK;
}

function breaks(rule: Record<string, unknown>, value: unknown): string | undefined {
  const actual = typeOf(value);
  const allowed = typeof rule.type === "string" ? [rule.type] : Array.isArray(rule.type) ? rule.type : undefined;
  if (allowed && !allowed.includes(actual) && !(actual === "integer" && allowed.includes("number"))) return "wrong_type";
  if (Array.isArray(rule.enum) && !rule.enum.some((option) => option === value)) return "not_allowed_value";
  if (rule.const !== undefined && typeof rule.const !== "object" && rule.const !== value) return "not_allowed_value";

  if (typeof value === "string") {
    if (rule.format === "date" && !DATE.test(value)) return "wrong_format";
    if (rule.format === "date-time" && !DATE_TIME.test(value)) return "wrong_format";
    if (typeof rule.pattern === "string" && value.length <= MAX_PATTERN_VALUE && isQuick(rule.pattern)) {
      try {
        if (!new RegExp(rule.pattern, "u").test(value)) return "wrong_format";
      } catch {
        // A pattern we cannot run is skipped.
      }
    }
    if (typeof rule.minLength === "number" && value.length < rule.minLength) return "out_of_range";
    if (typeof rule.maxLength === "number" && value.length > rule.maxLength) return "out_of_range";
  }
  if (typeof value === "number") {
    if (typeof rule.minimum === "number" && value < rule.minimum) return "out_of_range";
    if (typeof rule.maximum === "number" && value > rule.maximum) return "out_of_range";
    if (typeof rule.exclusiveMinimum === "number" && value <= rule.exclusiveMinimum) return "out_of_range";
    if (typeof rule.exclusiveMaximum === "number" && value >= rule.exclusiveMaximum) return "out_of_range";
  }
  if (Array.isArray(value)) {
    if (typeof rule.minItems === "number" && value.length < rule.minItems) return "out_of_range";
    if (typeof rule.maxItems === "number" && value.length > rule.maxItems) return "out_of_range";
  }
  return undefined;
}

/** Where the first event of an event stream ends: just after its empty line. -1 when it has not all arrived. */
function eventEnd(bytes: Uint8Array, from = 0): number {
  for (let at = from; at < bytes.length; at++) {
    const sign = bytes[at];
    if (sign !== 10 && sign !== 13) continue;
    // The end of a line: a line feed, a carriage return, or the two together.
    let next = at + 1;
    if (sign === 13) {
      if (next >= bytes.length) return -1;
      if (bytes[next] === 10) next++;
    }
    if (next >= bytes.length) return -1;
    if (bytes[next] === 10) return next + 1;
    if (bytes[next] === 13) {
      if (next + 1 >= bytes.length) return -1;
      return bytes[next + 1] === 10 ? next + 2 : next + 1;
    }
    at = next - 1;
  }
  return -1;
}

/**
 * The same for an answer that is an event stream. Each event is passed on as soon as it is
 * complete. An event is rewritten only when it is the answer to a request for the list of tools.
 * Every other event goes out byte for byte as the server sent it. Once every list has gone out,
 * or when anything is not as expected, the rest of the stream passes through untouched.
 */
function changedStream(response: Response, lists: unknown[], change: (message: Record<string, unknown>) => Record<string, unknown> | undefined): Response | undefined {
  if (!response.body) return undefined;
  const waitingFor = new Set(lists);
  let held: Uint8Array = new Uint8Array(0);
  let through = false;

  const withInput = (event: Uint8Array): Uint8Array => {
    try {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(event);
      const lines = text.split(/\r\n|\n|\r/);
      const data = lines
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      const message = data ? asObject(JSON.parse(data)) : undefined;
      if (!message || !waitingFor.has(message.id) || (message.result === undefined && message.error === undefined)) return event;
      waitingFor.delete(message.id);
      const next = change(message);
      if (!next) return event;
      const out: string[] = [];
      let placed = false;
      for (const line of lines) {
        if (!line.startsWith("data:")) out.push(line);
        else if (!placed) {
          out.push(`data: ${JSON.stringify(next)}`);
          placed = true;
        }
      }
      return new TextEncoder().encode(out.join(text.includes("\r\n") ? "\r\n" : text.includes("\r") ? "\r" : "\n"));
    } catch {
      return event;
    }
  };

  const changing = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (through || !(chunk instanceof Uint8Array)) {
        through = true;
        if (held.byteLength > 0) controller.enqueue(held);
        held = new Uint8Array(0);
        controller.enqueue(chunk);
        return;
      }
      // What was held has no complete event in it, so only its last bytes are looked at again.
      let from = Math.max(0, held.byteLength - 3);
      const joined = new Uint8Array(held.byteLength + chunk.byteLength);
      joined.set(held, 0);
      joined.set(chunk, held.byteLength);
      held = joined;
      while (waitingFor.size > 0) {
        const end = eventEnd(held, from);
        if (end === -1) break;
        from = 0;
        controller.enqueue(withInput(held.slice(0, end)));
        held = held.slice(end);
      }
      if (waitingFor.size === 0 || held.byteLength > MAX_ANSWER_BYTES) {
        through = true;
        if (held.byteLength > 0) controller.enqueue(held);
        held = new Uint8Array(0);
      }
    },
    flush(controller) {
      if (held.byteLength > 0) controller.enqueue(held);
    },
  });
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(response.body.pipeThrough(changing), { status: response.status, statusText: response.statusText, headers });
}
