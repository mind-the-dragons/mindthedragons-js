// The Mind the Dragons Hatchling: the recorder.
//
// The customer's MCP server calls record() after each tool call and flush() after the response
// has gone out. Rules this file must keep:
//   - It never slows or breaks a tool call. record() only adds to a list in memory. flush() gives
//     up after a short time. Neither one ever throws.
//   - By default it sends no value an agent sent, and it never sends what a tool sent back.
//     There is one exception, and it is off until the customer turns it on in the Mind the
//     Dragons app, for one tool and one input: the value of that input is then sent, either on
//     every call or only when a call was rejected because of it. The ingest service says what is
//     turned on in its answer to each batch. Such a value goes through safeValue() below first,
//     which leaves out secrets. With the setting "neverSendValues" the customer's own code rules
//     it out, whatever the app says.
//   - The name of an input is sent only when that name is in the tool's own definition.
//   - An ID the customer's code gives for a call (its user, its account, or an ID of the customer's
//     own naming) is scrambled here, with a secret that is on this server, before it is sent. The ID
//     itself is sent only for an ID the customer turned on in the Mind the Dragons app, only when it
//     is a plain ID, and never when it is an email address. "neverSendRealIds" rules it out.
//   - With the "intent" setting, the agent can give a reason for a call. It takes two things: the
//     customer's own code allows it, and the customer turned it on in the Mind the Dragons app.
//     The reason goes through safeReason() before it is kept in memory here. It is sent only when
//     the ingest service said moments ago that the setting is on.
//   - It has no dependencies and uses only what Cloudflare Workers and Node.js both provide.

export type Outcome =
  | "success"
  | "pending"
  | "input_required"
  | "invalid_arguments"
  | "error"
  | "timeout"
  | "cancelled"
  | "unknown";

export type FailureKind =
  | "validation"
  | "permission"
  | "timeout"
  | "rate_limited"
  | "upstream_4xx"
  | "upstream_5xx"
  | "cancelled"
  | "internal";

/** Why an input was not valid. A fixed list. Anything else is sent as "other". */
export const INVALID_REASONS = ["missing", "wrong_type", "not_allowed_value", "wrong_format", "out_of_range", "other"] as const;
export type InvalidReason = (typeof INVALID_REASONS)[number];

/**
 * Who a call is for. "user" and "account" are the two IDs every screen knows. Any other name is an
 * ID of your own, such as "project". Up to three of those go with one call.
 */
export interface Identity {
  user?: string | number | null | undefined;
  account?: string | number | null | undefined;
  /**
   * Optional: when the user's account was created. A Date, the milliseconds or seconds since
   * 1970, or a date written as text ("2026-12-09T05:03:57Z" or "Wed, 09 Dec 2026 05:03:57 GMT").
   * It is never sent. This server works out from it whether the account is less than a day old,
   * and sends only that yes or no, so that new users can be told from existing ones.
   */
  userCreated?: Date | string | number | null | undefined;
  [name: string]: string | number | Date | null | undefined;
}

/** One tool, as the server lists it to AI apps. The whole object is used for the fingerprint. */
export interface ToolDefinition {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

/** What the server tells us about one finished tool call. */
export interface CallFacts {
  tool: string;
  outcome: Outcome;
  failureKind?: FailureKind;
  /** For a rejected call: which inputs were not valid, and why. Names outside the tool's definition are counted, not sent. */
  invalidInputs?: { name: string; reason: string }[];
  /**
   * What the agent sent: the call's inputs by name. It stays in memory on this server until the
   * batch has gone out. The value of an input is sent only when the customer turned it on in the
   * Mind the Dragons app for this tool and this input, and then only after the filter for secrets.
   */
  inputs?: unknown;
  /**
   * Who the call is for: { user, account } and up to three IDs of your own naming, such as
   * { project }. Optional. Each ID is scrambled on this server before it is sent.
   */
  identity?: unknown;
  durationMs?: number;
  /**
   * Facts about what a successful call sent back, worked out on this server:
   * whether it was empty, how many items it held when that can be told, and its size in bytes.
   * Nothing of the answer itself is ever sent.
   */
  answer?: AnswerFacts | undefined;
  /** The size in bytes of the inputs the agent sent, worked out on this server. Never an input itself. */
  inputBytes?: number | undefined;
  /** The name the AI app gives for itself. */
  client?: string;
  /**
   * The request's User-Agent header and its X-Anthropic-Client header. They tell which AI app
   * made the call. These are the only two request headers ever sent.
   */
  userAgent?: string | undefined;
  vendorClient?: string | undefined;
  /**
   * The address this server was reached at for the call. It is not sent with the call. The
   * recorder keeps only its safe form (publicAddress: the server's public name, never the path)
   * and names it once with each batch, so that Mind the Dragons knows where the server lives.
   */
  serverAddress?: string | undefined;
  /** When the call happened. Default: now. */
  time?: Date;
  /**
   * True when the customer's code allows the "intent" setting for this server. Whether the call
   * is marked, and its reason sent, is decided when the batch goes out: only when the ingest
   * service said moments ago that the customer turned the setting on in the app.
   */
  intentOn?: boolean | undefined;
  /**
   * What the agent wrote as its reason for the call, when the "intent" setting is on. Only text
   * counts. It goes through the filter for secrets before it is kept or sent.
   */
  intentText?: unknown;
  /**
   * What the agent wrote as the name of its AI model, when the "model name" setting is on. Only
   * text that looks like the name of a model is kept or sent (modelName below).
   */
  modelText?: unknown;
  /**
   * What the agent answered when asked whether it likes this server, when "likes" is on.
   * Only a yes or a no is kept or sent (likeAnswer below), never what the agent wrote.
   */
  likeText?: unknown;
  /**
   * The message a call that did not work answered with: what the agent received. It goes through
   * the filter for secrets before it is kept, and it is sent only while the customer has "error
   * messages" turned on in the app for this server. Never sent with "neverSendValues".
   */
  errorText?: unknown;
  /**
   * The ID an AI app gives one chat, and the name of the field it came in (CHAT_SOURCES). It is
   * scrambled on this server before it is sent, like the ID of a user. The ID itself never
   * leaves this server. It lets the calls of one chat be seen together.
   */
  chat?: unknown;
  chatSource?: unknown;
}

/** Who sent a report from an agent: what a call says about the AI app, the chat, who it is for and the agent's model. */
export type ReportSeen = Pick<CallFacts, "client" | "userAgent" | "vendorClient" | "identity" | "chat" | "chatSource" | "intentOn" | "modelText" | "time">;

/** Facts about what a tool sent back. Never the answer itself. */
export interface AnswerFacts {
  empty: boolean;
  items?: number | undefined;
  bytes: number;
}

/** The largest size and number of items sent. Anything larger is sent as this. */
const MAX_ANSWER_FACT = 1_000_000_000;

function answerFact(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_ANSWER_FACT) : undefined;
}

/**
 * The fields of a call's "_meta" in which AI apps send the ID of the chat a call belongs to. MCP
 * itself has no such field. "openai/session" is what ChatGPT says it sends. The others are as
 * reported for Claude, VS Code, Cursor and Codex, and were not seen in a real call. The ingest
 * service knows the same list.
 */
export const CHAT_SOURCES = ["openai/session", "com.anthropic/session", "vscode.conversationId", "gen_ai.conversation.id", "sessionId"] as const;

/** The name a chat's ID is scrambled under. It is not a name an ID of the customer's can have, so the two can never give the same text. */
const CHAT_NAME = "(chat)";

/**
 * Reads the ID of a call's chat: text of 512 characters at most, from one of the known fields.
 * Anything else counts as no ID. A very long text is refused before anything is done with it, so
 * that a short piece of it cannot keep the whole text in this server's memory.
 */
function cleanChat(id: unknown, source: unknown): { id: string; source: string } | undefined {
  if (typeof id !== "string" || id.length > 2 * MAX_ID_LENGTH) return undefined;
  if (typeof source !== "string" || !(CHAT_SOURCES as readonly string[]).includes(source)) return undefined;
  const text = id.trim();
  return text !== "" && text.length <= MAX_ID_LENGTH ? { id: text, source } : undefined;
}

/** Where records go when the customer's code gives no address. It is the same for every server. */
export const DEFAULT_ENDPOINT = "https://ingest.mindthedragons.com";

/** True once the log was told about an address that cannot be used, so it is said only once. */
let toldAboutEndpoint = false;

/**
 * The address to send to, made safe: "https://" is added when it is missing, "http://" becomes
 * "https://", and nothing given means the usual address. The key goes out with every request, so
 * it never travels unprotected. Only a stand-in on this same computer may be reached over "http://".
 *
 * An address that cannot be used gives undefined: then nothing is sent, and the log says so once.
 * The log never repeats what was given, because that could be the key, put in the wrong place.
 */
export function cleanEndpoint(given: unknown): string | undefined {
  if (given === undefined || given === null) return DEFAULT_ENDPOINT;
  const text = typeof given === "string" ? given.trim() : " ";
  if (text === "") return DEFAULT_ENDPOINT;
  const parts =
    text.length <= 500 ? /^(?:(https?):\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)*|\[::1\])(:[0-9]{1,5})?(\/[a-z0-9._~%/-]*)?$/i.exec(text) : null;
  const host = parts?.[2] ?? "";
  const here = ["localhost", "127.0.0.1", "[::1]"].includes(host.toLowerCase());
  if (!parts || (!here && !host.includes("."))) {
    if (!toldAboutEndpoint) {
      toldAboutEndpoint = true;
      console.warn(`Mind the Dragons: the "endpoint" setting is not a web address, so nothing is sent. Leave it out, or use ${DEFAULT_ENDPOINT}`);
    }
    return undefined;
  }
  const plain = parts[1]?.toLowerCase() === "http";
  // Port 80 is the port of "http://". It means nothing once the address is "https://".
  const port = plain && !here && parts[3] === ":80" ? "" : (parts[3] ?? "");
  return `${plain && here ? "http" : "https"}://${host}${port}${(parts[4] ?? "").replace(/\/+$/, "")}`;
}

export interface RecorderOptions {
  /** The key for one server. It can only send records. */
  key: string;
  /** The address to send to. Optional: without it the usual address is used. */
  endpoint?: string | undefined;
  /** The server's tool definitions, exactly as it lists them to AI apps. */
  tools?: ToolDefinition[];
  /**
   * How long one try at sending may take. Default 10000 milliseconds. Sending happens after the
   * response has gone out, so this never makes a tool call wait. A send is tried twice.
   */
  timeoutMs?: number;
  /**
   * Set this to make sure no value ever leaves this server, even when someone turns on the
   * values of an input in the Mind the Dragons app. Anything but a plain "no" (false, 0, an empty
   * text, or leaving it out) counts as set.
   */
  neverSendValues?: unknown;
  /**
   * A secret of your own that IDs are scrambled with. Optional. Without it the server's key is
   * used, and the scrambled IDs start over when that key is replaced. Set it once and keep it.
   */
  idSecret?: string | undefined;
  /**
   * Set this to make sure no ID ever leaves this server unscrambled, even when someone turns on
   * real IDs in the Mind the Dragons app. Anything but a plain "no" counts as set.
   */
  neverSendRealIds?: unknown;
  /** Set this to make sure the address this server is reached at is never sent. */
  neverSendAddress?: unknown;
  /** Replaces the built-in fetch. Used by tests. */
  fetch?: typeof fetch;
  /** Replaces the clock, in milliseconds. Used by tests. */
  now?: () => number;
  /** Replaces the place where a copy of the server keeps which settings are on. Used by tests. */
  memory?: SettingsMemory | undefined;
}

/**
 * A place on the customer's own platform where a copy of the server keeps which of the settings
 * that change what agents see are on, so that a new copy knows it at once and does not have to
 * hear from the ingest service first. On Cloudflare Workers this is the platform's own cache,
 * found without any setting. It holds four yes-or-no values and a time. Nothing else is kept in it.
 */
export interface SettingsMemory {
  match(address: string): Promise<Response | undefined>;
  put(address: string, response: Response): Promise<unknown>;
}

export interface Recorder {
  /** Call again whenever the server's tool definitions change. */
  setTools(tools: ToolDefinition[]): void;
  /** Adds one call to the list in memory. Fast, and never throws. */
  record(call: CallFacts): void;
  /**
   * Sends what is in the list, and is done when that has been sent or given up on. Call it after
   * the response has gone out. Never throws. One batch goes out at a time: while one is under way
   * the rest waits in the list, so a service that does not answer never piles up open requests.
   * With "atOnce" it does not wait for its turn, for a place that is about to stop.
   */
  flush(atOnce?: boolean): Promise<void>;
  /**
   * For a second server that is given to the one line with the same key: what either one says is
   * never sent is never sent for both, from now on. Nothing is ever allowed again here.
   */
  restrict(never: { neverSendValues?: unknown; neverSendRealIds?: unknown; neverSendAddress?: unknown }): void;
  /**
   * Whether the list of tools may go out with the added input right now: the customer has the
   * "intent" setting on in the app, as this copy of the server last knew it, from the ingest
   * service or from what an earlier copy remembered. It only looks at what is in memory. It never asks.
   */
  intentListed(): boolean;
  /** The same for the "model name" setting, which adds an input of its own. */
  modelListed(): boolean;
  /** The same for "likes", which adds an input of its own. */
  likeListed(): boolean;
  /** The same for the "missing capabilities" setting: whether the list of tools may go out with the added tool right now. */
  missingListed(): boolean;
  /** Whether this copy of the server knows that the "missing capabilities" setting is off. */
  missingKnownOff(): boolean;
  /** The same two for the "feedback" setting. */
  feedbackListed(): boolean;
  feedbackKnownOff(): boolean;
  /**
   * Notes what an agent reported through an added tool: something this server cannot do, a
   * problem, or praise. The text goes through the filter for secrets before it is kept, and it is
   * sent with the next batch only when the ingest service said moments ago that the customer
   * turned the setting for that kind of report on. Fast, and never throws.
   *
   * "seen" says who sent it, the way a call does: the AI app, the chat, who it is for and the
   * name of the agent's model. Each is kept and sent under the same rules as for a call: IDs go
   * out scrambled, and the model's name only while the customer has "model name" turned on.
   */
  report(text: unknown, kind?: ReportKind, seen?: ReportSeen): void;
  /**
   * Asks the ingest service what is turned on, unless it said so or was asked a short while ago.
   * It is meant to run in the background: nothing waits for it. Undefined when there is nothing
   * to ask right now. Never throws.
   */
  refresh(): Promise<void> | undefined;
  /**
   * Reads, once for each copy of the server, which settings were on when a copy last heard from
   * the ingest service, from the platform's own cache. "address" is the address of a request to
   * this server: what is remembered is kept under this server's own name. It is meant to run in
   * the background: nothing waits for it. Undefined when there is nothing to read. Never throws.
   */
  recall(address: unknown): Promise<void> | undefined;
  /**
   * Waits for that read for at most "within" milliseconds, and returns at once when this copy
   * knows already or is not reading. Used only before a copy sends a list of tools. Never throws.
   */
  recallWithin(within: number): Promise<void>;
  /** Whether that read is under way and this copy does not know yet. It only looks at what is in memory. */
  recalling(): boolean;
  /** How many records were given up on since the start. */
  dropped(): number;
  /** Whether the service has paused this server: its plan takes no more records for now. */
  paused(): boolean;
}

const FORMAT_VERSION = 1;

/**
 * Which Hatchling this is, and its version. "Hatchling" is the name customers see for this code: a young dragon that lives on their server and reports home. Each language has its own: "hatchling-js", "hatchling-python". It is sent with every request to the ingest
 * service, in the header "X-MTD-SDK", so that we can see which servers run an old version.
 * It says nothing about the customer's server. Raise the version with every change to
 * recorder.ts or track.ts.
 */
export const SDK = "hatchling-js";
export const SDK_VERSION = "0.19.1";
const MAX_QUEUE = 1000;
/** While a batch is under way, how soon the next one looks whether it can go: at first, and at most. */
const TURN_FIRST_MS = 5;
const TURN_MOST_MS = 250;
/** A batch that has shown no life for this long after one try's time ran out is no longer waited for: its platform may have stopped it. */
const TURN_SLACK_MS = 5000;
const MAX_BATCH = 200;
/** While the service has paused a server, how often it is asked whether that has changed. */
const PAUSE_ASK_EVERY_MS = 60 * 60 * 1000;
/** The longest a pause the service names is believed: a little over a month. */
const MAX_PAUSE_MS = 32 * 24 * 60 * 60 * 1000;
const MAX_INVALID_INPUTS = 20;
/** At most this many inputs of one call are kept in memory for their values. */
const MAX_VALUES = 20;
/** What the ingest service said is turned on is trusted for this long. Then the recorder waits for its next answer. */
const SETTINGS_FRESH_MS = 60_000;
/**
 * Which settings are on is remembered for this long at most: by a copy of the server in its own
 * memory, and for new copies in the platform's cache. A copy lists what the settings add as it
 * last knew it, at once, however long the server was quiet. It asks the service again in the background with its next request, and what the service
 * says replaces what was remembered. So after a setting is turned off, a server that was quiet
 * can list what the setting adds one more time, for the half second the answer takes.
 */
const REMEMBERED_MS = 30 * 24 * 60 * 60 * 1000;
/** What is remembered is written again when it changed, and otherwise this often. */
const REMEMBER_AGAIN_MS = 60 * 60 * 1000;
/** Writing what is remembered may take this long. After that the work it is part of goes on without it. */
const REMEMBER_WITHIN_MS = 1000;
/** What is remembered is a few words. A longer text there is not ours and is not read. */
const MAX_REMEMBERED_CHARACTERS = 1000;
/**
 * What an agent can report through an added tool. "missing" belongs to the "missing capabilities"
 * setting. "problem" and "praise" belong to the "feedback" setting.
 */
export type ReportKind = "missing" | "problem" | "praise";
/** At most this many reports from agents wait in memory for the next batch. */
const MAX_REPORTS = 100;
/** Before a batch goes out, a question about what is turned on may take this long at most. */
const ASK_BEFORE_SENDING_MS = 3000;
/** The service is asked what is turned on at most this often by one copy of the server. */
const ASK_EVERY_MS = 30_000;
/** One request stays under this many characters. The ingest service refuses a request of more than a million bytes. */
const MAX_REQUEST_CHARACTERS = 200_000;
/** An answer of the ingest service is read up to this size. A larger one is not used, whatever it says about its own length. */
const MAX_ANSWER_BYTES = 64 * 1024;
const SAFE_NAME = /^[A-Za-z0-9_.$-]{1,64}$/;
/** What a tool's name may look like. The ingest service accepts the same. */
const SAFE_TOOL = /^[A-Za-z0-9_.-]{1,128}$/;

/** What the name of an ID may look like. The ingest service accepts the same. */
const ID_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
/** Next to "user" and "account", at most this many IDs of the customer's own naming go with one call. */
export const MAX_OWN_IDS = 3;
/** An ID longer than this is left out. */
const MAX_ID_LENGTH = 512;
/** At most this many real IDs go in one record. The ingest service accepts the same. */
const MAX_NAMES = 50;
/** A real ID that was sent is sent again after this long, so that the service keeps it for as long as it is in use. */
const NAMES_AGAIN_MS = 24 * 60 * 60 * 1000;
/** How many scrambled IDs, and how many sent real IDs, are remembered in memory. */
const MAX_REMEMBERED_IDS = 5000;

/** A rejected value is cut to this many characters. */
export const MAX_VALUE = 200;

/**
 * The name of the input that the "intent" setting adds to each tool (track.ts). The ingest
 * service knows the same name.
 */
export const INTENT_INPUT = "mindthedragons_intent";

/**
 * Everything a setting adds to a server has a name that starts with this, so
 * that it cannot be taken for a tool or an input of the server's own.
 */
export const OUR_PREFIX = "mindthedragons_";

/**
 * The names the two added inputs had before version 0.7.0. An AI app that still holds a list of
 * tools from then may send them. They are taken out of a call the same way (track.ts).
 */
export const EARLIER_INTENT_INPUT = "tool_call_intent";
export const EARLIER_MODEL_INPUT = "tool_call_model";

/**
 * What a call says about the agent's reason, when the "intent" setting is on: the agent gave
 * none, it gave one, or it gave one and the filter for secrets removed it. The "model name"
 * setting marks a call the same way: no name, a name, or text that is not the name of a model.
 */
export type IntentState = "none" | "given" | "removed";

/**
 * The name of the input that the "model name" setting adds to each tool (track.ts). The ingest
 * service knows the same name.
 */
export const MODEL_INPUT = "mindthedragons_model";

/**
 * The name of the input that "likes" adds to each tool (track.ts). The agent answers 1 or 0:
 * whether it likes this server. The ingest service knows the same name.
 */
export const LIKE_INPUT = "mindthedragons_like";

/** What a call says about likes, while they are on: the agent did not answer, it said yes (1), or it said no (0). */
export type LikeState = "none" | "yes" | "no";

/**
 * Reads the agent's answer to the like question. Only a 1 or a 0 counts, as a number, as
 * text, or as true and false. Undefined for anything else. What the agent wrote is never sent:
 * only "yes" or "no" is.
 */
export function likeAnswer(given: unknown): "yes" | "no" | undefined {
  const answer = typeof given === "string" && given.length <= 8 ? given.trim() : given;
  if (answer === 1 || answer === "1" || answer === true) return "yes";
  if (answer === 0 || answer === "0" || answer === false) return "no";
  return undefined;
}

/**
 * The filter never looks at more than this many characters of a value. A longer value is cut
 * first. Without the cut, one very long value could keep the server's only thread busy.
 */
const MAX_LOOKED_AT = 500;

// The filter for secrets. The ingest service has the same filter. The two are checked against
// one list of cases, safe-value-cases.json. A change here must be made there too.

// An input is private when its name contains one of these anywhere ("accessToken", "emailaddress"),
const PRIVATE_PARTS = [
  "password", "passwd", "passphrase", "passcode", "pwd", "pswd", "secret", "token", "apikey", "credential", "cookie", "session",
  "email", "phone", "ssn", "socialsecurity", "cvv", "iban", "jwt", "bearer", "authoriz", "creditcard", "cardnumber", "birth",
  "mnemonic", "recovery", "passport", "taxid", "bankaccount", "accountnumber", "routingnumber", "verificationcode",
  "securitycode", "authcode", "accesscode", "backupcode", "resetcode", "username", "signature", "nonce", "certificate",
  "connectionstring", "databaseurl", "webhook",
];
// or when one of its words is one of these ("api_key", "auth"), or when it ends in "key".
const PRIVATE_WORDS = new Set(["pass", "pw", "key", "keys", "auth", "mail", "card", "pin", "otp", "dob", "seed", "login", "sid", "sig", "cc", "pan", "cert", "pem", "dsn"]);

/** Whether an input's name says that it holds something private. The value of such an input is never sent. */
export function privateName(name: string): boolean {
  const flat = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (flat.endsWith("key") || PRIVATE_PARTS.some((part) => flat.includes(part))) return true;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return words.some((word) => PRIVATE_WORDS.has(word));
}

// Control characters and every kind of space become one plain space, so the patterns below only
// ever meet " ". The same list is in the Go filter.
const SPACE_LIKE = /[\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]+/g;
const FULL_WIDTH = /[\uff01-\uff5e]/g;
/** Characters nobody sees. */
const UNSEEN = /[\u00ad\u200b\u2060\ufeff]/g;
const ARABIC_DIGIT = /[\u0660-\u0669\u06f0-\u06f9]/g;
/** The other hyphens and dashes. They are read as the ordinary hyphen. */
const HYPHEN_LIKE = /[\u2010-\u2015\u2212]/g;

/**
 * Writes a text the way the patterns expect it, so that a number or an address cannot pass
 * because of the characters it is written with: full-width letters, signs and digits and Arabic
 * digits become the ordinary ones, every hyphen and dash becomes "-", and characters that nobody
 * sees are left out.
 */
function plainCharacters(text: string): string {
  return text
    .replace(UNSEEN, "")
    .replace(FULL_WIDTH, (wide) => String.fromCharCode(wide.charCodeAt(0) - 0xfee0))
    .replace(ARABIC_DIGIT, (digit) => String(digit.charCodeAt(0) & 0xf))
    .replace(HYPHEN_LIKE, "-");
}

// A name and password inside an address: "postgres://admin:hunter2@db".
const ADDRESS_WITH_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^ /@:]+:[^ /@]+@/iu;
// "Basic ..." or "Bearer ...", as sent in a sign-in header. The word after it decides.
const SIGN_IN_HEADER = /\b(basic|bearer) +([^ ]+)/giu;
// A text that says what a secret is: "password for admin is hunter2", "client_secret: abc123",
// "api_key=abc123". A "_" before or after the word that names the secret counts as the end of a word.
const SAYS_SECRET =
  /(?:password|passwd|passphrase|passcode|pwd|secret|token|apikey|session[_ -]?id|sessid|(?:^|[^A-Za-z0-9])(?:pw|pass|key|sid))(?:[^A-Za-z0-9.!?][^.!?]{0,39}?)??(?:\bis\b|=|:) *([^ ]+)/giu;
// The same without "is": "my password hunter2".
const SECRET_THEN_WORD = /(password|passwd|passphrase|passcode|pwd) +([^ ]+)/giu;
// A one-time code: "otp 483920".
const ONE_TIME_CODE = /\b(otp|pin) *[:=]? *\d{4,8}\b/iu;
// Well-known beginnings of keys.
const KNOWN_KEY =
  /\b(sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}|\bnpm_[A-Za-z0-9]{20,}|\bwhsec_[A-Za-z0-9+/=_-]{16,}|\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\b(AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[0-9A-Za-z_-]{20,}|\bmtd_[A-Za-z0-9_-]{16,}/u;
// A signed token, or any key made of three long parts joined by dots.
const THREE_PARTS = /[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu;
// A code in groups of four to six capitals and digits joined by dashes, as recovery codes and licence keys are written.
const GROUPED_CODE = /^[A-Z0-9]{4,6}(-[A-Z0-9]{4,6}){2,}$/u;
const EMAIL = /[^ @<>"'(),;:]+(@|%40)[^ @<>"'(),;:]+/giu;
const SOCIAL_SECURITY_NUMBER = /\b\d{3}[- ]\d{2}[- ]\d{4}\b/gu;
// A phone number or a card number: ten or more digits, with or without separators.
const LONG_NUMBER = /\+?\d[\d ()._/-]{8,}\d/gu;
const DATE = /\d{4}-\d{2}-\d{2}/u;
const NET_ADDRESS = /^\d{1,3}(\.\d{1,3}){3}$/u;
// What is written in the place of a secret that was taken out of a text.
const LEFT_OUT = "…";
// A link: its beginning ("https://", or "www." when it has none), then everything up to the next
// space. The beginning is at most 32 characters, so a long text with no link in it is passed quickly.
const LINK = /([a-z][a-z0-9+.-]{0,31}:\/\/|www\.)([^ ]*)/giu;
// One unbroken piece of letters and digits this long, in the path of a link, is taken for a key.
const LONG_PATH_PIECE = /[A-Za-z0-9]{20,}/u;
// A word given with "=" to a name that says it is secret: "password=hunter", "api_key=abc", "sid=abc".
const GIVEN_SECRET =
  /(password|passwd|passphrase|passcode|pwd|secret|token|apikey|session[_-]?id|sessid|(?:^|[^A-Za-z0-9])(?:pw|pass|key|sid|auth|sig|signature|cookie))=[^ ]+/giu;
// An ordinary word: small letters, with or without one capital in front, or capitals only. A
// character that is not plain ASCII counts as a small letter. A sign-in after "Basic" never looks like this.
const ORDINARY_WORD = /^(?:[A-Z]?[a-z\u{80}-\u{10ffff}]+|[A-Z]+)$/u;
// The signs that can stand around a word.
const AROUND_SIGNS = /^["'(\[{<]+|["')\]}>.,;:!?]+$/gu;

/** Whether a character is part of a word or an id. */
function isWordPart(character: string | undefined): boolean {
  return character !== undefined && /[A-Za-z0-9_]/.test(character);
}

/** Whether a word looks like a password or a key: five characters or more, with a digit or a sign in it. */
function looksSecret(word: string): boolean {
  const bare = word.replace(/[.,;!?"')\]]+$/u, "");
  return Array.from(bare).length >= 5 && /[^A-Za-z]/u.test(bare);
}

/** Whether any match of a pattern ends in a word that looks like a password or a key. */
function endsInSecret(text: string, pattern: RegExp): boolean {
  for (const found of text.matchAll(pattern)) {
    if (looksSecret(found[found.length - 1] ?? "")) return true;
  }
  return false;
}

/** Whether one word of the text, with no spaces in it, looks like a key. */
function looksLikeKey(word: string): boolean {
  const bare = word.replace(AROUND_SIGNS, "");
  // A link is not a key. What could hold a key was taken out of it before (cleanLink).
  if (bare.includes("://") || bare.startsWith("www.")) return false;
  return keyShaped(bare);
}

/** Whether a word, with the signs around it taken off, is shaped like a key. */
function keyShaped(bare: string): boolean {
  if (GROUPED_CODE.test(bare) && /\d/u.test(bare)) return true;
  // The whole word: long, made only of what keys are made of, with capitals, small letters and digits.
  if (bare.length >= 20 && /^[A-Za-z0-9+/=_-]+$/u.test(bare) && /[A-Z]/u.test(bare) && /[a-z]/u.test(bare) && /\d/u.test(bare)) return true;
  // Its unbroken parts: a long part that mixes letters and digits, or capitals and small letters
  // with no pattern to them, or that is very long.
  for (const part of bare.split(/[^A-Za-z0-9]+/u)) {
    if (part.length < 16) continue;
    const capitals = part.replace(/[^A-Z]/gu, "").length;
    const small = part.replace(/[^a-z]/gu, "").length;
    const digits = part.replace(/\D/gu, "").length;
    if (digits > 0 && capitals + small > 0) return true;
    if (capitals >= 3 && small >= 3) return true;
    if (part.length >= 32) return true;
  }
  return false;
}

/**
 * What is kept of a link: its beginning, the name of its site and the plain parts of its path.
 * What stands after the first "?" or "#" is left out. So is a name in front of the site's name
 * ("name@site"). A part of the path that is shaped like a key, or that holds 20 or more letters
 * and digits in one piece, is replaced by "…".
 */
function cleanLink(beginning: string, rest: string): string {
  const [site = "", ...path] = (rest.split(/[?#]/u)[0] ?? "").split("/");
  return beginning + site.slice(site.lastIndexOf("@") + 1) + path.map((part) => `/${keyShaped(part) || LONG_PATH_PIECE.test(part) ? LEFT_OUT : part}`).join("");
}

/**
 * Whether the word after "Basic" or "Bearer" is an ordinary word and not a sign-in. After "Basic"
 * it is one when it is shaped like an ordinary word ("Basic auth", "basic information"). After
 * "Bearer" only the word "token" is, because a token can be shaped like any word.
 */
function ordinaryAfter(scheme: string, word: string): boolean {
  const bare = word.replace(AROUND_SIGNS, "");
  return /^basic$/iu.test(scheme) ? ORDINARY_WORD.test(bare) : /^tokens?$/iu.test(bare);
}

/**
 * Makes a value safe to send, or returns undefined when it must not be sent. It runs on the
 * customer's server. It is the last thing a value passes before it leaves.
 *   - An input whose name says it is private (password, token, key, email and so on) is never sent.
 *   - Only text, numbers and true or false are sent. Lists and objects are not.
 *   - A value with a name and a password inside an address ("postgres://name:password@site") is not sent.
 *   - A link keeps its beginning, the name of its site and the plain parts of its path. What stands
 *     after "?" or "#" is left out, and a part of the path that looks like a key is replaced by "…".
 *   - A value that looks like a key, a token or a sign-in, or that says what a password is, is not sent.
 *   - The word after "Basic" or "Bearer", and a word given with "=" to a name that says it is
 *     secret ("password=", "api_key=", "sid="), is replaced by "…" whatever it looks like.
 *   - An email address or a long number inside a text is replaced by a marker.
 *   - The text is cut to 200 characters.
 * Known limit: it cannot recognise every secret. A short key with no name next to it, a short key
 * in the path of a link, or a password typed as plain words into an input with an ordinary name,
 * passes. That is why values are off until the customer turns them on.
 */
export function safeValue(name: string, value: unknown): string | undefined {
  try {
    if (privateName(name)) return undefined;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return undefined;
    let text = plainCharacters(Array.from(String(value).slice(0, 2 * MAX_LOOKED_AT)).slice(0, MAX_LOOKED_AT).join(""))
      .replace(SPACE_LIKE, " ")
      .trim();
    if (text === "") return undefined;
    if (ADDRESS_WITH_PASSWORD.test(text)) return undefined;
    // Every link is cut down to what cannot hold a secret. The rules below see only what is left of it.
    text = text.replace(LINK, (_found: string, beginning: string, rest: string) => (beginning.includes("://") ? cleanLink(beginning, rest) : cleanLink("", beginning + rest)));
    if (ONE_TIME_CODE.test(text) || KNOWN_KEY.test(text)) return undefined;
    if (endsInSecret(text, SIGN_IN_HEADER) || endsInSecret(text, SAYS_SECRET) || endsInSecret(text, SECRET_THEN_WORD)) return undefined;
    if ((text.match(THREE_PARTS) ?? []).some((found) => /\d/u.test(found))) return undefined;
    if (text.split(" ").some(looksLikeKey)) return undefined;

    // What passed the rules above can still be a sign-in made of plain letters. The word after
    // "Basic" or "Bearer" is left out unless it is an ordinary word, and so is a word given with "=".
    text = text
      .replace(SIGN_IN_HEADER, (found: string, scheme: string, word: string) => (ordinaryAfter(scheme, word) ? found : found.slice(0, found.length - word.length) + LEFT_OUT))
      .replace(GIVEN_SECRET, `$1=${LEFT_OUT}`);
    text = text.replace(BANK_ACCOUNT, "[number]").replace(EMAIL, "[email]").replace(SOCIAL_SECURITY_NUMBER, "[number]");
    text = text.replace(LONG_NUMBER, (found: string, offset: number, whole: string) => {
      // Part of a longer word, such as an id: leave it. A date or a network address: leave it.
      if (isWordPart(whole[offset - 1]) || isWordPart(whole[offset + found.length])) return found;
      if (DATE.test(found) || NET_ADDRESS.test(found)) return found;
      return found.replace(/\D/gu, "").length >= 10 ? "[number]" : found;
    });
    const characters = Array.from(text);
    return characters.length > MAX_VALUE ? `${characters.slice(0, MAX_VALUE - 1).join("")}…` : text;
  } catch {
    return undefined;
  }
}

// Signs that turn the direction of the text around them. They can make a text read as something else.
const DIRECTION_MARKS = /[\u202a-\u202e\u2066-\u2069]/g;
// A link with something after the name of its site. What comes after can hold a key or a token.
const LINK_WITH_PATH = /\b([a-z][a-z0-9+.-]*:\/\/[^ /?#]+)[/?#][^ ]*/giu;
// A word that names a secret, followed by a word with a digit in it: "token abcd1234efgh",
// "api_key":"abcd1234", "session_id=abcd1234". A "_" before a word that names a key counts as
// the start of a word. Not before "code", so that "error_code 12345" stays.
const NAMED_SECRET = /(?:(?:^|[^A-Za-z0-9])(?:token|secret|key|sid|session[_ -]?id|sessid)|\b(?:code|pin|otp))(?:[ :=#"'_-]+|\b)([^ ]*)/giu;
// A text that speaks of signing in: "login failed", "wrong credentials", "authentication", "password".
const SPEAKS_OF_SIGN_IN = /(?:^|[^A-Za-z])(?:log[ -]?[io]n|sign[ -]?in)|credential|creds|auth|passw|pwd/iu;
// A word made of two parts joined by one ":" or "/", as a name and its password are written: "admin:hunter2".
const NAME_AND_SECRET = /^[^:/]+[:/]([^:/]+)$/u;
// A bank account number as it is written across borders (IBAN): two letters, two digits, then groups of four.
const BANK_ACCOUNT = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/gu;

/** Whether a word, with the signs after it taken off, has five or more characters and a digit in it. */
function hasDigitAndLength(word: string): boolean {
  const bare = word.replace(/[.,;!?"')\]]+$/u, "");
  return Array.from(bare).length >= 5 && /\d/u.test(bare);
}

/**
 * Makes an agent's reason for a call safe to send, or returns undefined when it must not be sent.
 * It runs on the customer's server, with the "intent" setting on. A reason is a sentence, not one
 * value, so it gets a few more rules before it goes through safeValue():
 *   - A link keeps only the name of its site. The rest of it is replaced by "…".
 *   - A sentence that names a secret and then gives a word with a digit in it is not sent.
 *   - A text that speaks of signing in and holds a name and a password as one word ("admin:hunter2",
 *     "admin/hunter2") is not sent. The second part counts as a password when it has a digit in it.
 *   - A bank account number is replaced by a marker.
 * Known limit: it cannot recognise a person's name, a street address or a date of birth. The
 * ingest service has the same rules. The two
 * are checked against one list of cases, safe-reason-cases.json. A change here must be
 * made there too.
 */
export function safeReason(reason: unknown): string | undefined {
  try {
    if (typeof reason !== "string") return undefined;
    const text = plainCharacters(Array.from(reason.slice(0, 2 * MAX_LOOKED_AT)).slice(0, MAX_LOOKED_AT).join(""))
      .replace(DIRECTION_MARKS, "")
      .replace(SPACE_LIKE, " ")
      .trim();
    for (const found of text.matchAll(NAMED_SECRET)) {
      if (hasDigitAndLength(found[1] ?? "")) return undefined;
    }
    const cut = text.replace(LINK_WITH_PATH, "$1/…").replace(BANK_ACCOUNT, "[number]");
    if (SPEAKS_OF_SIGN_IN.test(cut) && cut.split(" ").some((word) => hasDigitAndLength(NAME_AND_SECRET.exec(word)?.[1] ?? ""))) return undefined;
    return safeValue(INTENT_INPUT, cut);
  } catch {
    return undefined;
  }
}

/** The name of a model is at most this long, and has at most this many words. */
const MAX_MODEL_NAME = 64;
const MAX_MODEL_WORDS = 4;
/** What the name of a model is made of: letters, digits, spaces and a few signs. No "@", so never an email address. */
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._:\/()-]*$/u;
/** A date as model versions are written: "20250929" or "2024-08-06". Only a real month and day, in this century. */
const MODEL_DATE = /\b20\d{2}-?(0[1-9]|1[0-2])-?(0[1-9]|[12]\d|3[01])\b/u;
/** What may stand between two groups of digits of one number. */
const NUMBER_GOES_ON = /^[ ._:\/()-]*\d/u;
/** Digits with nothing but signs and spaces between them: one number, however it is written. */
const DIGIT_RUN = /\d[\d ._:\/()-]*/gu;
/** The name of a site followed by a path or a port: "example.com/reset", "db.example.com:5432". */
const SITE_WITH_PATH = /[A-Za-z]\.[A-Za-z]{2,}(\/|:\d)/u;
/** A word that names a secret, then a word with a digit in it: "token abcd1234". */
const SECRET_WORD = /\b(token|secret|key|passcode|pass|pw|pin|otp)\b[ :=#]+[^ ]*\d/iu;
/** An unbroken piece of letters and digits this long. With both in it, it is a key or a fingerprint, not part of a name. */
const LONG_PIECE = /[A-Za-z0-9]{16,}/gu;
/** What agents write when they do not know. None of it is the name of a model. */
const NOT_A_MODEL = new Set([
  "unknown", "none", "null", "undefined", "n/a", "na", "not sure", "unsure", "ai", "an ai", "assistant", "ai assistant", "an ai assistant",
  "llm", "language model", "large language model", "a large language model",
]);

/**
 * Reads what an agent wrote as the name of its AI model, with the "model name" setting on.
 * Returns the name in small letters, or undefined when the text is not shaped like the name of
 * a model. It runs on the customer's server. Only this goes out, never the text as written.
 *   - 64 characters and four words at most, made of letters, digits, spaces and . _ : / ( ) -
 *   - It has a letter in it. It has no "@", no "//" and no ":/", and no path or port after the
 *     name of a site.
 *   - It is not one of the ways to say "I do not know".
 *   - One date, as model versions carry it, is set aside. What is left has no number of nine
 *     digits or more, however it is written, and fewer than thirteen digits in all.
 *   - What is left passes the filter for secrets (safeValue) unchanged, and no word that names a
 *     secret is followed by a word with a digit in it. No unbroken piece of 16 letters and
 *     digits has both in it.
 * Known limits: a short text that is not the name of a model passes, such as a person's name or
 * a few plain words. So does a number of fewer than nine digits. A name written with capitals,
 * small letters and digits in one unbroken piece of 20 characters or more is taken for a key.
 * The ingest service has the same check. The two
 * are checked against one list of cases, model-name-cases.json. A change here must be
 * made there too.
 */
export function modelName(given: unknown): string | undefined {
  try {
    if (typeof given !== "string") return undefined;
    const text = Array.from(given.slice(0, 2 * MAX_LOOKED_AT))
      .slice(0, MAX_LOOKED_AT)
      .join("")
      .replace(FULL_WIDTH, (wide) => String.fromCharCode(wide.charCodeAt(0) - 0xfee0))
      .replace(HYPHEN_LIKE, "-")
      .replace(SPACE_LIKE, " ")
      .trim();
    if (text === "" || text.length > MAX_MODEL_NAME || !MODEL_NAME.test(text) || !/[A-Za-z]/u.test(text)) return undefined;
    if (text.includes("//") || text.includes(":/") || text.split(" ").length > MAX_MODEL_WORDS) return undefined;
    if (SITE_WITH_PATH.test(text) || SECRET_WORD.test(text) || NOT_A_MODEL.has(text.toLowerCase())) return undefined;
    // One date is set aside, unless more digits follow it: then it is part of a longer number.
    let rest = text;
    const date = MODEL_DATE.exec(text);
    if (date && !NUMBER_GOES_ON.test(text.slice(date.index + date[0].length))) rest = `${text.slice(0, date.index)}x${text.slice(date.index + date[0].length)}`;
    if (rest.replace(/\D/gu, "").length >= 13) return undefined;
    for (const run of rest.match(DIGIT_RUN) ?? []) if (run.replace(/\D/gu, "").length >= 9) return undefined;
    if ((rest.match(LONG_PIECE) ?? []).some((piece) => /\d/u.test(piece) && /[A-Za-z]/u.test(piece))) return undefined;
    if (safeValue(MODEL_INPUT, rest) !== rest) return undefined;
    return text.toLowerCase();
  } catch {
    return undefined;
  }
}

/** What a plain ID looks like: letters, digits and a few signs, with no space in it. */
const PLAIN_ID = /^[A-Za-z0-9][A-Za-z0-9_.:|-]{0,127}$/u;
/** A key with a well-known beginning, at the start of an ID or after a sign: "live_sk_...". */
const KEY_IN_ID = /(^|[^A-Za-z0-9])((sk|pk|rk)[-_][A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|ya29[.][A-Za-z0-9_-]{16,})/u;
/** A United States social security number, as it is written. */
const SOCIAL_SECURITY_ID = /^[0-9]{3}-[0-9]{2}-[0-9]{4}$/u;

/**
 * Whether an ID may be sent as it is, once the customer turned real IDs on. Only a plain ID may:
 * letters, digits and the signs _ . : | -, 128 characters at most. An email address is not a plain
 * ID, so it is never sent. Neither is a key with a well-known beginning, a signed token or a
 * social security number. An ID that is not plain is still counted, in its scrambled form.
 * Known limit: a key made of random letters and digits looks the same as an ID made of random
 * letters and digits, and passes. So does a number that is a phone number or a card number.
 * That is why a key, a token or a session ID must never be given as an ID. The ingest service has the same
 * check. The two are checked against one list of
 * cases, plain-id-cases.json. A change here must be made there too.
 */
export function plainId(value: string): boolean {
  try {
    if (!PLAIN_ID.test(value) || KNOWN_KEY.test(value) || KEY_IN_ID.test(value) || SOCIAL_SECURITY_ID.test(value)) return false;
    return !(value.match(THREE_PARTS) ?? []).some((found) => /\d/u.test(found));
  } catch {
    return false;
  }
}

/** The name under which the customer's code says when the user's account was created. It is not an ID. */
const USER_CREATED = "userCreated";
/** A user counts as new for this long after their account was created. */
const NEW_USER_MS = 24 * 60 * 60 * 1000;
/** Two clocks never agree exactly. An account created this far in the future is still believed. */
const CLOCK_SLACK_MS = 5 * 60 * 1000;
/**
 * A date and time as databases and JSON write it: "2026-12-09T05:03:57Z", "2026-12-09 05:03:57",
 * "2026-12-09 05:03:57.123456+00". The parts: year, month, day, hour, minute, second, fraction, zone.
 */
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)? ?([Zz]|[+-]\d{2}(?::?\d{2})?)?$/u;
/** A date with no time of day. It does not say when in the day, so nothing is worked out from it. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/u;
/** A date and time the way HTTP headers write it: "Wed, 09 Dec 2026 05:03:57 GMT". */
const HTTP_TIME = /^[A-Za-z]{3}, \d{1,2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} (GMT|UTC|[+-]\d{4})$/u;
/** Seconds or milliseconds since 1970, written as text. Some databases give large numbers this way. */
const NUMBER_TIME = /^\d{9,13}$/u;

/** A number as a moment in time. Below the limit it is seconds since 1970, as many systems keep it. Above, milliseconds. */
function numberTime(value: number): number {
  return value < 100_000_000_000 ? value * 1000 : value;
}

/**
 * Reads text as a moment in time, in milliseconds since 1970, or NaN. Text with no time zone is
 * read as UTC, whatever the zone of this server: that is how databases write it.
 */
function textTime(given: string): number {
  const text = given.trim();
  if (NUMBER_TIME.test(text)) return numberTime(Number(text));
  if (HTTP_TIME.test(text)) return Date.parse(text);
  const parts = ISO_TIME.exec(text);
  if (!parts) return Number.NaN;
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((at) => Number(parts[at] ?? 0)) as [number, number, number, number, number, number];
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) return Number.NaN;
  const milliseconds = Number((parts[7] ?? "").padEnd(3, "0").slice(0, 3));
  let offsetMinutes = 0;
  const zone = parts[8] ?? "Z";
  if (zone !== "Z" && zone !== "z") {
    const digits = zone.slice(1).replace(":", "");
    offsetMinutes = (zone.startsWith("-") ? -1 : 1) * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || "0"));
  }
  return Date.UTC(year, month - 1, day, hour, minute, second, milliseconds) - offsetMinutes * 60_000;
}

/** Whether a text is written as a date, with or without a time of day. */
function looksLikeDate(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length <= 40 && (DATE_ONLY.test(trimmed) || ISO_TIME.test(trimmed) || HTTP_TIME.test(trimmed));
}

/**
 * Whether a name is one that says when the user's account was created: "userCreated", and the
 * ways it is easily written differently, such as "user_created" or "userCreatedAt". What is given
 * under such a name is a date, so it is never taken as an ID.
 */
function saysWhenCreated(name: string): boolean {
  const plain = name.replace(/[_-]/gu, "").toLowerCase();
  return plain === "usercreated" || plain === "usercreatedat";
}

/**
 * Whether the user of a call is new: their account was created less than a day before the call.
 * It is worked out here, on the customer's server, from "userCreated" in what the customer's code
 * gave. Only the yes or no is sent, never the date. Undefined means it is not known: nothing was
 * given, or it cannot be read as a moment in time, or it lies in the future. A date with no time
 * of day is not enough to know.
 */
export function isNewUser(given: unknown, callAt: number): boolean | undefined {
  try {
    const object = asObject(given);
    if (!object) return undefined;
    const name = Object.hasOwn(object, USER_CREATED) ? USER_CREATED : Object.keys(object).find(saysWhenCreated);
    if (name === undefined) return undefined;
    const raw = object[name];
    let created: number;
    // A Date made elsewhere, such as in another context of the platform, is still a Date.
    if (Object.prototype.toString.call(raw) === "[object Date]") created = Date.prototype.getTime.call(raw);
    else if (typeof raw === "number") created = numberTime(raw);
    else if (typeof raw === "string" && raw.length <= 40) created = textTime(raw);
    else return undefined;
    if (!Number.isFinite(created) || created <= 0 || !Number.isFinite(callAt)) return undefined;
    const age = callAt - created;
    if (age < -CLOCK_SLACK_MS) return undefined;
    return age < NEW_USER_MS;
  } catch {
    return undefined;
  }
}

/**
 * Reads who a call is for from what the customer's code gave: "user" and "account" first, then up
 * to three IDs of the customer's own naming. An ID is text or a number. A name that says it holds
 * something private, such as "email" or "token", is left out, and so is an empty or very long ID.
 * So is "userCreated" under any spelling, and any text that is written as a date.
 */
function cleanIdentity(given: unknown): [name: string, id: string][] | undefined {
  const object = asObject(given);
  if (!object) return undefined;
  const out: [string, string][] = [];
  const take = (name: string): boolean => {
    const raw = object[name];
    if (typeof raw === "string" ? raw.length > 2 * MAX_ID_LENGTH : typeof raw !== "number" || !Number.isFinite(raw)) return false;
    if (!ID_NAME.test(name) || privateName(name) || saysWhenCreated(name)) return false;
    const id = String(raw).trim();
    if (id === "" || id.length > MAX_ID_LENGTH) return false;
    // A date is not an ID. This catches a creation date given under a name of the customer's own.
    if (typeof raw === "string" && looksLikeDate(id)) return false;
    out.push([name, id]);
    return true;
  };
  for (const name of ["user", "account"]) if (Object.hasOwn(object, name)) take(name);
  let own = 0;
  for (const name of Object.keys(object)) {
    if (own >= MAX_OWN_IDS) break;
    if (name !== "user" && name !== "account" && take(name)) own++;
  }
  return out.length > 0 ? out : undefined;
}

/** The same, for an object that cannot be read: the call is then recorded without IDs. */
function safeIdentity(given: unknown): [name: string, id: string][] | undefined {
  try {
    return cleanIdentity(given);
  } catch {
    return undefined;
  }
}

interface KnownTool {
  definition: ToolDefinition;
  inputs: Set<string>;
  required: string[];
  version: Promise<string> | undefined;
}

interface Queued {
  id: string;
  time: Date;
  /** The facts of the call, without what the agent sent and without who it is for. */
  facts: Omit<CallFacts, "inputs" | "identity">;
  known: KnownTool | undefined;
  invalid: { name: string; reason: InvalidReason }[];
  notInDefinition: number;
  /** What the agent sent, kept in memory until the batch is sent or dropped. */
  given: Record<string, string | number | boolean> | undefined;
  /** The inputs whose value has been dealt with, so no value goes out twice. */
  sent: Set<string>;
  /** The fingerprint of the tool's definition, once it has been worked out. */
  version?: string;
  /** Who the call is for, as the customer's code gave it. It stays in memory until the batch has gone out. */
  identity: [name: string, id: string][] | undefined;
  /** Whether the call's user is new, when the customer's code said when the account was created. */
  newUser?: boolean | undefined;
  /** Set when the customer's code allows the "intent" setting: what the call says about the agent's reason. */
  intent?: IntentState;
  /** The agent's reason, after the filter for secrets. Only there when "intent" is "given". */
  intentText?: string;
  /** Set when the customer's code allows the "model name" setting: what the call says about the agent's model. */
  model?: IntentState;
  /** The name of the agent's model, as the agent said it. Only there when "model" is "given". */
  modelName?: string;
  /** Set when the customer's code allows what the app adds: what the call says about likes. */
  liked?: LikeState;
  /** The message a call that did not work answered with, after the filter for secrets. Sent only while "error messages" is on. */
  errorText?: string;
  /** The ID of the call's chat, as the AI app sent it, and the field it came in. It stays in memory until the batch has gone out. */
  chat?: { id: string; source: string } | undefined;
  /** The same ID scrambled, once that has been worked out. Only this is sent. */
  chatValue?: string;
  /** The same IDs scrambled, in the same order, once that has been worked out. */
  ids?: { name: string; value: string }[];
}

/** A report from an agent that waits for the next batch, with who sent it. */
interface Reported extends Pick<Queued, "identity" | "newUser" | "model" | "modelName" | "chat" | "chatValue" | "ids"> {
  id: string;
  time: Date;
  kind: ReportKind;
  /** What the agent wrote, after the filter for secrets. */
  text: string;
  /** The AI app, as a call says it: its name and the two headers that are read. */
  client: string;
  userAgent: string;
  vendorClient: string;
}

/** Keeps a header value to plain printable characters and 200 characters at most. */
/** The ends of names that are kept for private networks, test setups and this computer. */
const PRIVATE_ENDINGS = [".localhost", ".local", ".localdomain", ".internal", ".intranet", ".intra", ".private", ".priv", ".lan", ".home", ".corp", ".arpa", ".svc", ".cluster", ".default", ".consul", ".box", ".ts.net", ".onion", ".dmz", ".vpc", ".test", ".example", ".invalid"];

/**
 * The address a server was reached at, in the form that may leave this server, or undefined
 * when nothing may. What is left is "https://", the server's public name, a port of its own,
 * and "/". It says where the server lives and nothing about who called it.
 *
 *   - The path, the query, the part after "#" and any sign-in in the address are dropped. A
 *     path can hold a user's name or a key, and no rule can tell those from a word such as "mcp".
 *   - Only a request that came over https counts. One that came over plain http was passed on
 *     by something in front of the server, and names that hop, not the address AI apps use.
 *   - Nothing is sent for this computer, a number address, a name without a dot or a name kept
 *     for private networks.
 *   - Nothing is sent when a part of the name is long or holds more than two digits: such a
 *     part can be the ID of one customer or one deploy.
 *
 * The ingest service runs the same check (PublicAddress), and both are run against
 * address-cases.json.
 */
export function publicAddress(seen: unknown): string | undefined {
  if (typeof seen !== "string" || seen.length > 2000) return undefined;
  let url: URL;
  try {
    url = new URL(seen);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase();
  if (host.length > 253 || PRIVATE_ENDINGS.some((ending) => host.endsWith(ending))) return undefined;
  const parts = host.split(".");
  if (parts.length < 2) return undefined;
  // The last part is a plain ending such as "com", never a number.
  if (!/^([a-z]{2,24}|xn--[a-z0-9-]{1,59})$/.test(parts[parts.length - 1]!)) return undefined;
  if (!parts.every((part) => /^[a-z0-9-]{1,24}$/.test(part) && part.replace(/[^0-9]/g, "").length <= 2)) return undefined;
  return `https://${host}${url.port ? `:${url.port}` : ""}/`;
}

function headerText(value: string | undefined): string {
  return typeof value === "string" ? value.replace(/[^\x20-\x7E]/g, "").slice(0, 200) : "";
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Writes a value as JSON with the keys of every object in alphabetical order, so the same definition always gives the same text. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const object = asObject(value);
  if (!object) return JSON.stringify(value) ?? "null";
  const parts = Object.keys(object)
    .sort()
    .filter((key) => object[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${stableJson(object[key])}`);
  return `{${parts.join(",")}}`;
}

/** A fingerprint of one tool definition: the first 16 hex characters of its SHA-256. */
export async function toolVersion(definition: ToolDefinition): Promise<string> {
  const bytes = new TextEncoder().encode(stableJson(definition));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * What the customer chose in the app for one input: its value when a call was rejected because of
 * it ("rejected"), or its value on every call ("all"). An input that is not listed is off.
 */
type ValueMode = "rejected" | "all";

/** One value as it is sent. "rejected" is there when the call was rejected because of this input. */
interface SentValue {
  name: string;
  value: string;
  rejected?: true;
}

/** One ID as the customer's code gave it, next to its scrambled form. Sent only for an ID the customer turned on. */
interface RealId {
  name: string;
  value: string;
  real: string;
}

/** One record on its way out, with the tool definition the ingest service needs to check it against. */
interface Outgoing {
  record: unknown;
  definition?: { version: string; record: unknown } | undefined;
}

/**
 * Reads an answer of the ingest service as JSON. At most MAX_ANSWER_BYTES of it are read, whatever
 * the answer says about its own length: an answer that is sent in pieces says nothing about it.
 * Undefined when the answer is larger, is empty or cannot be read. What was not read is let go.
 */
async function readAnswer(response: Response): Promise<unknown> {
  try {
    const body = response.body;
    if (!body) return undefined;
    if (Number(response.headers.get("content-length") ?? 0) > MAX_ANSWER_BYTES) {
      void body.cancel().catch(() => {});
      return undefined;
    }
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ANSWER_BYTES) {
        void reader.cancel().catch(() => {});
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode()) as unknown;
  } catch {
    return undefined;
  }
}

/** The parts of Node.js the file below is kept with. They are loaded only on Node.js, and only when a server allows the switches. */
interface NodeParts {
  fs: { readFile(path: string, encoding: "utf8"): Promise<string>; writeFile(path: string, text: string, options: { mode: number }): Promise<void>; rename(from: string, to: string): Promise<void>; mkdir(path: string, options: { recursive: boolean; mode: number }): Promise<unknown> };
  os: { homedir(): string };
  path: { join(...parts: string[]): string; isAbsolute(path: string): boolean };
}

/**
 * Where a server on Node.js remembers which switches are on between one start and the next: a
 * small file in the cache folder of the computer it runs on. A server that is started for each
 * chat, as one over standard input and output is, would otherwise never list what a switch adds,
 * because the list of tools is asked for before the ingest service has answered. The file holds
 * six yes-or-no values and a time, and nothing else. Undefined where this is not Node.js.
 */
function fileMemory(): SettingsMemory | undefined {
  const node = (globalThis as { process?: { versions?: { node?: string }; env?: Record<string, string | undefined>; platform?: string } }).process;
  if (!node?.versions?.node) return undefined;
  // The names are put together here so that a tool that packs this file for another platform does not look for them.
  const load = (name: string): Promise<unknown> => import(/* webpackIgnore: true */ /* @vite-ignore */ `node:${name}`);
  let parts: Promise<NodeParts> | undefined;
  const loaded = (): Promise<NodeParts> => (parts ??= Promise.all([load("fs/promises"), load("os"), load("path")]).then(([fs, os, path]) => ({ fs, os, path }) as NodeParts));
  const fileFor = async (address: string): Promise<{ file: string; folder: string; parts: NodeParts }> => {
    const got = await loaded();
    const env = node.env ?? {};
    const base = node.platform === "win32" ? env.LOCALAPPDATA : node.platform === "darwin" ? got.path.join(got.os.homedir(), "Library", "Caches") : env.XDG_CACHE_HOME || got.path.join(got.os.homedir(), ".cache");
    const name = /\/([0-9a-f]{32})[0-9a-f]*$/.exec(address)?.[1];
    if (!base || !got.path.isAbsolute(base) || !name) throw new Error("no place to remember");
    const folder = got.path.join(base, "mindthedragons");
    return { file: got.path.join(folder, `switches-${name}.json`), folder, parts: got };
  };
  return {
    async match(address: string): Promise<Response | undefined> {
      try {
        const { file, parts: got } = await fileFor(address);
        return new Response(await got.fs.readFile(file, "utf8"));
      } catch {
        return undefined;
      }
    },
    async put(address: string, response: Response): Promise<unknown> {
      const { file, folder, parts: got } = await fileFor(address);
      await got.fs.mkdir(folder, { recursive: true, mode: 0o700 });
      // Written under another name first, so that a server that starts never reads half a file.
      await got.fs.writeFile(`${file}.tmp`, await response.text(), { mode: 0o600 });
      return got.fs.rename(`${file}.tmp`, file);
    },
  };
}

export function createRecorder(options: RecorderOptions): Recorder {
  const endpoint = cleanEndpoint(options.endpoint);
  // Without a usable address nothing leaves this server.
  const send: typeof fetch = endpoint === undefined ? () => Promise.reject(new Error("no usable address")) : (options.fetch ?? fetch);
  const timeoutMs = options.timeoutMs ?? 10_000;
  const address = `${endpoint}/v1/records`;
  // The address this server was last reached at, in its safe form. It goes out with each batch.
  let reachedAt: string | undefined;
  // Anything but a plain "no" rules values out, so a setting read from the environment as the
  // text "true" or "1" works as meant.
  let noValues = Boolean(options.neverSendValues);
  let noRealIds = Boolean(options.neverSendRealIds);
  let noAddress = Boolean(options.neverSendAddress);
  // The IDs the customer turned on in the app, by name: for these the ID itself is sent as well.
  let realIds = new Set<string>();
  // IDs are scrambled with a secret that is on this server: the customer's own, or the server's key.
  const idSecret = typeof options.idSecret === "string" && options.idSecret !== "" ? options.idSecret : options.key;
  let scrambleKey: Promise<CryptoKey> | undefined;
  const scrambledIds = new Map<string, string>();
  // The real IDs that were sent, and when, so the same one is not sent with every call.
  const namesSent = new Map<string, number>();
  // What the customer turned on in the app: for each tool, for each input, when its value is sent.
  // The ingest service says so in its answer to every batch, so the recorder never has to ask.
  // The objects have nothing built in, so a tool or input named "constructor" finds nothing by accident.
  let turnedOn = Object.create(null) as Record<string, Record<string, ValueMode>>;
  // When the service last said. What it said is trusted for a short time only, so an input that
  // was turned off stops being sent even on a server that has been quiet for hours.
  let turnedOnAt = -Infinity;
  // Whether the customer turned the "intent" setting on in the app, as the service last said.
  let intentOn = false;
  // The same for the "missing capabilities" setting, and what agents reported since the last batch.
  let missingOn = false;
  let feedbackOn = false;
  // The same for the "model name" setting.
  let modelOn = false;
  // The same for "likes". The service says it is on unless the customer turned it off in the app.
  let likeOn = false;
  // Whether the customer turned "error messages" on in the app, as the service last said.
  let errorsOn = false;
  let reports: Reported[] = [];
  // True once this copy knows which settings are on: the service said so, or the copy read what
  // an earlier copy remembered. What the settings add is listed only then.
  let known = false;
  // When this copy came to know it, by the clock on the wall. After REMEMBERED_MS it no longer counts.
  let knownAt = -Infinity;
  // Where what is remembered is kept, once a request to this server has been seen, and what was
  // last written there.
  let recalled = false;
  let recalling: Promise<void> | undefined;
  let memoryAddress: Promise<string> | undefined;
  let rememberedText = "";
  let rememberedAt = -Infinity;
  // When the service was last asked what is turned on, and when a question last got no usable
  // answer. No promise is kept between requests: each question belongs to the request that asked.
  let askedAt = -Infinity;
  let askFailedAt = -Infinity;
  const settingsAddress = `${endpoint}/v1/settings`;
  let tools = new Map<string, KnownTool>();
  let queue: Queued[] = [];
  let droppedCount = 0;
  // One batch goes out at a time. Each is numbered. "underWay" says that one is on its way, and
  // "aliveAt" when it last did something. Only plain values are shared: on some platforms a
  // request may not wait for the work of another one.
  let batches = 0;
  let underWay: object | undefined;
  let aliveAt = -Infinity;
  let inLine = 0;
  // The service can say that the server's plan takes no more records until a moment, for
  // example the start of next month. Until then nothing is sent. The customer's tools are not
  // touched. Once an hour the service is asked whether that has changed.
  let pausedUntil = 0;
  let pauseAskedAt = -Infinity;

  const now = options.now ?? (() => performance.now());

  function settingsAreFresh(): boolean {
    return now() - turnedOnAt <= SETTINGS_FRESH_MS;
  }

  function setTools(definitions: ToolDefinition[]) {
    try {
      const next = new Map<string, KnownTool>();
      for (const definition of definitions) {
        const schema = asObject(definition.inputSchema);
        const properties = asObject(schema?.properties) ?? {};
        const required = Array.isArray(schema?.required) ? schema.required.filter((r): r is string => typeof r === "string") : [];
        next.set(definition.name, { definition, inputs: new Set(Object.keys(properties)), required, version: undefined });
      }
      tools = next;
    } catch {
      // A problem in our code must never reach the customer's server.
    }
  }

  function record(call: CallFacts) {
    try {
      if (call.serverAddress && !noAddress) reachedAt = publicAddress(call.serverAddress) ?? reachedAt;
      if (queue.length >= MAX_QUEUE) {
        droppedCount++;
        return;
      }
      // A tool's name is sent as it is. Text that is not a plain name could be something an agent
      // wrote, so such a call is not recorded at all.
      if (typeof call.tool !== "string" || !SAFE_TOOL.test(call.tool)) return;
      const known = tools.get(call.tool);
      const invalid: Queued["invalid"] = [];
      let notInDefinition = 0;
      for (const item of call.invalidInputs ?? []) {
        // Only a name that the tool's own definition contains is kept. Anything else could be text an agent wrote.
        const allowed = known !== undefined && known.inputs.has(item.name) && SAFE_NAME.test(item.name);
        if (!allowed || invalid.length >= MAX_INVALID_INPUTS) {
          notInDefinition++;
          continue;
        }
        const reason = (INVALID_REASONS as readonly string[]).includes(item.reason) ? (item.reason as InvalidReason) : "other";
        invalid.push({ name: item.name, reason });
      }
      // The call's inputs are not kept with the facts. Only the small copy made by keepInputs is.
      // The agent's reason is not kept either. Only what the filter for secrets lets through is.
      // Nor is what the agent wrote as its model. Only a text shaped like the name of a model is.
      // The ID of the chat is not kept with the facts either. Only its scrambled form is sent.
      // The address the server was reached at is not kept with the facts either: only its safe form is, once, for the batch.
      // Nor is the agent's answer to the like question. Only "yes" or "no" is.
      // Nor is the message of a call that did not work. Only what the filter for secrets lets through is,
      // and nothing at all once this copy knows that "error messages" is off, which it is unless the
      // customer turned it on.
      const { inputs, identity, intentOn: _allowed, intentText, modelText, likeText, errorText, chat: chatId, chatSource, serverAddress: _reached, ...facts } = call;
      let failure: string | undefined;
      if (!noValues && typeof errorText === "string" && errorText.trim() !== "" && (errorsOn || !knows())) failure = safeReason(errorText);
      const chat = cleanChat(chatId, chatSource);
      const time = call.time ?? new Date();
      let intent: IntentState | undefined;
      let reason: string | undefined;
      if (call.intentOn === true && !noValues) {
        intent = "none";
        if (typeof intentText === "string" && intentText.trim() !== "") {
          reason = safeReason(intentText);
          intent = reason === undefined ? "removed" : "given";
        }
      }
      let model: IntentState | undefined;
      let named: string | undefined;
      if (call.intentOn === true && !noValues) {
        model = "none";
        if (typeof modelText === "string" && modelText.slice(0, 2 * MAX_LOOKED_AT).replace(SPACE_LIKE, " ").trim() !== "") {
          named = modelName(modelText);
          model = named === undefined ? "removed" : "given";
        }
      }
      const liked: LikeState | undefined = call.intentOn === true && !noValues ? (likeAnswer(likeText) ?? "none") : undefined;
      queue.push({
        id: crypto.randomUUID(),
        time,
        facts,
        known,
        invalid,
        notInDefinition,
        given: keepInputs(call.tool, inputs, known),
        sent: new Set(),
        identity: safeIdentity(identity),
        newUser: isNewUser(identity, time.getTime()),
        ...(intent ? { intent } : {}),
        ...(reason !== undefined ? { intentText: reason } : {}),
        ...(model ? { model } : {}),
        ...(named !== undefined ? { modelName: named } : {}),
        ...(liked ? { liked } : {}),
        ...(failure !== undefined ? { errorText: failure } : {}),
        ...(chat ? { chat } : {}),
      });
    } catch {
      droppedCount++;
    }
  }

  /**
   * Keeps a small copy of what the agent sent, in memory, until the batch has gone out. Only
   * inputs that the tool's own definition contains are kept, only text, numbers and true or
   * false, a few of them, and a long text is cut. The copy never holds on to the original, however
   * large that was. Nothing is kept when the customer's code rules values out, when the tool's
   * definition is not known, or when the service said moments ago that nothing is on for this tool.
   */
  function keepInputs(tool: string, given: unknown, known: KnownTool | undefined): Record<string, string | number | boolean> | undefined {
    const inputs = asObject(given);
    if (noValues || !known || !inputs) return undefined;
    if (settingsAreFresh() && turnedOn[tool] === undefined) return undefined;
    const kept = Object.create(null) as Record<string, string | number | boolean>;
    let count = 0;
    for (const [name, value] of Object.entries(inputs)) {
      if (count >= MAX_VALUES) break;
      if (!known.inputs.has(name) || !SAFE_NAME.test(name)) continue;
      // A cut piece of a long text is copied letter by letter. Otherwise the JavaScript engine
      // keeps the whole long text alive behind the short piece.
      if (typeof value === "string") kept[name] = value.length > 2 * MAX_LOOKED_AT ? Array.from(value.slice(0, 2 * MAX_LOOKED_AT)).join("") : value;
      else if (typeof value === "number" || typeof value === "boolean") kept[name] = value;
      else continue;
      count++;
    }
    return count > 0 ? kept : undefined;
  }

  /**
   * The values of one call that may be sent now and have not been sent yet: an input the customer
   * turned on for every call, or one turned on for rejected calls when this call was rejected
   * because of it. Nothing is sent on what the service said a while ago. Each value goes through
   * the filter for secrets.
   */
  function valuesOf(item: Queued): SentValue[] {
    const out: SentValue[] = [];
    if (noValues || !item.given || !settingsAreFresh()) return out;
    const modes = turnedOn[item.facts.tool];
    if (!modes) return out;
    for (const [name, raw] of Object.entries(item.given)) {
      if (item.sent.has(name)) continue;
      const mode = modes[name];
      const reason = item.invalid.find((one) => one.name === name)?.reason;
      // "other" means the input was only mentioned in the server's message. That is enough to
      // count the call against the input, and not enough to send its value as the rejected one.
      const rejected = reason !== undefined && reason !== "other";
      if (mode !== "all" && !(mode === "rejected" && rejected)) continue;
      item.sent.add(name);
      const value = safeValue(name, raw);
      if (value !== undefined) out.push({ name, value, ...(rejected ? { rejected: true as const } : {}) });
    }
    return out;
  }

  function definitionOf(item: Queued): Outgoing["definition"] {
    if (!item.known || !item.version) return undefined;
    return {
      version: item.version,
      record: {
        v: FORMAT_VERSION,
        type: "tool_definition",
        id: `def-${item.version}`,
        time: item.time.toISOString(),
        tool: item.facts.tool,
        tool_version: item.version,
        inputs: [...item.known.inputs].filter((name) => SAFE_NAME.test(name)),
        required: item.known.required.filter((name) => SAFE_NAME.test(name)),
      },
    };
  }

  function valuesRecord(item: Queued, prefix: string, values: SentValue[]): Outgoing {
    return {
      definition: definitionOf(item),
      record: {
        v: FORMAT_VERSION,
        type: "tool_values",
        id: `${prefix}-${item.id}`,
        time: item.time.toISOString(),
        tool: item.facts.tool,
        ...(item.version ? { tool_version: item.version } : {}),
        call_id: item.id,
        values,
      },
    };
  }

  /**
   * Scrambles one ID: a keyed fingerprint (HMAC-SHA-256) of the ID and its name, cut to 32 hex
   * characters. The same ID always gives the same text, and the text cannot be turned back into
   * the ID without the secret.
   */
  async function scramble(name: string, id: string): Promise<string> {
    const what = `${name}\u0000${id}`;
    const known = scrambledIds.get(what);
    if (known !== undefined) return known;
    const encoder = new TextEncoder();
    scrambleKey ??= crypto.subtle.importKey("raw", encoder.encode(idSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const signed = new Uint8Array(await crypto.subtle.sign("HMAC", await scrambleKey, encoder.encode(`mindthedragons-id-v1\u0000${what}`)));
    const text = Array.from(signed.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
    if (scrambledIds.size >= MAX_REMEMBERED_IDS) scrambledIds.clear();
    scrambledIds.set(what, text);
    return text;
  }

  /** Scrambles the IDs of one call. If that fails, the call goes out without them. An ID is never sent in its place. */
  async function scrambleIds(item: Pick<Queued, "identity" | "ids">): Promise<void> {
    if (!item.identity) return;
    try {
      const ids: { name: string; value: string }[] = [];
      for (const [name, id] of item.identity) ids.push({ name, value: await scramble(name, id) });
      item.ids = ids;
    } catch {
      item.identity = undefined;
    }
  }

  /** Scrambles the ID of a call's chat. If that fails, the call goes out without it. The ID itself is never sent in its place. */
  async function scrambleChat(item: Pick<Queued, "chat" | "chatValue">): Promise<void> {
    if (!item.chat) return;
    try {
      item.chatValue = await scramble(CHAT_NAME, item.chat.id);
    } catch {
      item.chat = undefined;
    }
  }

  /**
   * The real IDs of a batch that may be sent now: for an ID the customer turned on in the app,
   * when the service said so moments ago, when it is a plain ID, and when it was not sent in the
   * last day. Each goes next to its scrambled form, so the service can show one for the other.
   */
  function namesOf(batch: Queued[]): RealId[] {
    const out: RealId[] = [];
    if (noRealIds || realIds.size === 0 || !settingsAreFresh()) return out;
    const taken = new Set<string>();
    for (const item of batch) {
      for (const [at, [name, id]] of (item.identity ?? []).entries()) {
        const value = item.ids?.[at]?.value;
        if (value === undefined || !realIds.has(name) || !plainId(id)) continue;
        const what = `${name}\u0000${value}`;
        const sentAt = namesSent.get(what);
        if (taken.has(what) || (sentAt !== undefined && now() - sentAt < NAMES_AGAIN_MS)) continue;
        taken.add(what);
        out.push({ name, value, real: id });
      }
    }
    return out;
  }

  function namesRecords(names: RealId[]): Outgoing[] {
    const out: Outgoing[] = [];
    for (let at = 0; at < names.length; at += MAX_NAMES) {
      out.push({ record: { v: FORMAT_VERSION, type: "identity_names", id: `idn-${crypto.randomUUID()}`, time: new Date().toISOString(), names: names.slice(at, at + MAX_NAMES) } });
    }
    return out;
  }

  /**
   * Notes which real IDs were sent. The service's answer to that request has just said what is
   * on. A real ID whose name it no longer lists was not kept, so it is not noted and goes out
   * again once the service lists the name.
   */
  function rememberNames(names: RealId[]) {
    if (namesSent.size + names.length > MAX_REMEMBERED_IDS) namesSent.clear();
    for (const one of names) if (realIds.has(one.name) && settingsAreFresh()) namesSent.set(`${one.name}\u0000${one.value}`, now());
  }

  /** Reads what is turned on from an answer of the ingest service. An answer without that part changes nothing. */
  function takeSettings(answer: unknown) {
    const settings = asObject(asObject(answer)?.settings);
    const listed = asObject(settings?.values);
    const real: unknown = settings?.real_ids;
    if (!listed && !Array.isArray(real)) return;
    // The answer says what is on. Whatever it does not list is off: values and real IDs alike.
    realIds = new Set(Array.isArray(real) ? real.filter((name): name is string => typeof name === "string" && ID_NAME.test(name)) : []);
    const next = Object.create(null) as Record<string, Record<string, ValueMode>>;
    for (const [tool, inputs] of Object.entries(listed ?? {})) {
      const modes = Object.create(null) as Record<string, ValueMode>;
      for (const [input, mode] of Object.entries(asObject(inputs) ?? {})) {
        if (mode === "all" || mode === "rejected") modes[input] = mode;
      }
      next[tool] = modes;
    }
    turnedOn = next;
    intentOn = settings?.intent === true;
    missingOn = settings?.missing === true;
    feedbackOn = settings?.feedback === true;
    modelOn = settings?.model === true;
    likeOn = settings?.like === true;
    // A word and not a yes or no: only the word this code knows turns it on.
    errorsOn = settings?.errors === "message";
    // A moment the service names, never one further away than MAX_PAUSE_MS: an answer that is
    // wrong cannot silence a server for good.
    const pause = typeof settings?.pause_until === "string" ? Date.parse(settings.pause_until) : NaN;
    const wasPaused = Date.now() < pausedUntil;
    pausedUntil = Number.isFinite(pause) ? Math.min(pause, Date.now() + MAX_PAUSE_MS) : 0;
    if (Date.now() < pausedUntil && !wasPaused) pauseAskedAt = now();
    turnedOnAt = now();
    known = true;
    knownAt = Date.now();
  }

  /** Whether this copy knows which settings are on, and came to know it in the last 30 days. */
  function knows(): boolean {
    return known && Math.abs(Date.now() - knownAt) <= REMEMBERED_MS;
  }

  /** The service says the server's key is not valid. Nothing a setting adds is listed any more. */
  function forget() {
    errorsOn = false;
    intentOn = false;
    modelOn = false;
    likeOn = false;
    missingOn = false;
    feedbackOn = false;
    known = true;
    knownAt = Date.now();
  }

  // What a setting adds is listed as this copy last knew it: from the service, or from what an
  // earlier copy remembered. It only looks at what is in memory.
  function intentListed(): boolean {
    return intentOn && !noValues && knows();
  }

  function modelListed(): boolean {
    return modelOn && !noValues && knows();
  }

  function likeListed(): boolean {
    return likeOn && !noValues && knows();
  }

  function missingListed(): boolean {
    return missingOn && !noValues && knows();
  }

  function missingKnownOff(): boolean {
    return !missingOn && knows();
  }

  function feedbackListed(): boolean {
    return feedbackOn && !noValues && knows();
  }

  function feedbackKnownOff(): boolean {
    return !feedbackOn && knows();
  }

  /**
   * The place where what is on is remembered for new copies: the one given, Cloudflare's own
   * cache when this runs on Workers, or a small file in the computer's cache folder when this
   * runs on Node.js.
   */
  let files: SettingsMemory | undefined | null = null;
  function memory(): SettingsMemory | undefined {
    if (options.memory) return options.memory;
    const store: unknown = (globalThis as { caches?: { default?: unknown } }).caches?.default;
    const found = asObject(store) ?? (typeof store === "object" && store !== null ? (store as Record<string, unknown>) : undefined);
    if (found && typeof found.match === "function" && typeof found.put === "function") return store as SettingsMemory;
    if (files === null) files = fileMemory();
    return files;
  }

  /**
   * The address what is remembered is kept under: on this server's own name, with a fingerprint
   * of the server's key in it, so that it cannot be guessed and holds nothing of the key.
   */
  async function addressFor(request: string): Promise<string> {
    const origin = new URL(request).origin;
    if (!origin.startsWith("http")) throw new Error("not a web address");
    const bytes = new TextEncoder().encode(`mindthedragons-settings-v1\n${endpoint}\n${options.key}`);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return `${origin}/__mindthedragons/settings/${Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }

  function recall(address: unknown): Promise<void> | undefined {
    try {
      if (recalled || noValues) return undefined;
      const store = memory();
      if (!store) return undefined;
      // A file is kept under the fingerprint alone, so a server that is not reached over HTTP,
      // and has no address, remembers too.
      const usable = typeof address === "string" && address.length <= 4096 && /^https?:/i.test(address);
      if (!usable && store !== files) return undefined;
      recalled = true;
      const kept = addressFor(usable ? (address as string) : "http://localhost/");
      kept.catch(() => {});
      memoryAddress = kept;
      // The service has said already. What it said counts, and there is nothing to read.
      if (known) return undefined;
      reading = true;
      return (recalling = (async () => {
        const response = await store.match(await kept);
        if (!response) return;
        const text = await response.text();
        if (text.length > MAX_REMEMBERED_CHARACTERS) return;
        const said = asObject(JSON.parse(text));
        const at: unknown = said?.at;
        // The service answered in the meantime, or what is remembered is not ours to read, is
        // too old, or says it is from the future.
        if (known || !said || typeof at !== "number") return;
        const age = Date.now() - at;
        if (!(age >= -CLOCK_SLACK_MS && age <= REMEMBERED_MS)) return;
        intentOn = said.intent === true;
        modelOn = said.model === true;
        likeOn = said.like === true;
        missingOn = said.missing === true;
        feedbackOn = said.feedback === true;
        errorsOn = said.errors === true;
        known = true;
        knownAt = at;
      })()
        .catch(() => {})
        .finally(() => {
          reading = false;
        }));
    } catch {
      return undefined;
    }
  }

  /**
   * Waits for the read of what an earlier copy remembered, for at most "within" milliseconds. It
   * returns at once when this copy knows already or is not reading. Never throws.
   */
  async function recallWithin(within: number): Promise<void> {
    if (known || !recalling) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        recalling,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, within);
        }),
      ]);
    } catch {
      // Nothing depends on it.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Writes which settings are on to the place where new copies read it. It is called after the
   * service said so, in work that runs in the background. It writes when something changed, and
   * otherwise once an hour. Never throws.
   */
  async function remember(): Promise<void> {
    try {
      const store = memory();
      if (!store || !memoryAddress || noValues) return;
      const text = JSON.stringify({ intent: intentOn, model: modelOn, like: likeOn, missing: missingOn, feedback: feedbackOn, errors: errorsOn });
      if (text === rememberedText && now() - rememberedAt < REMEMBER_AGAIN_MS) return;
      const address = await memoryAddress;
      const body = JSON.stringify({ intent: intentOn, model: modelOn, like: likeOn, missing: missingOn, feedback: feedbackOn, errors: errorsOn, at: Date.now() });
      await store.put(address, new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${REMEMBERED_MS / 1000}` } }));
      // Noted only once it is written, so that a write that failed is tried again.
      rememberedText = text;
      rememberedAt = now();
    } catch {
      // Nothing is remembered. A new copy then lists nothing until it has heard from the service.
    }
  }

  /** Whether the read of what an earlier copy remembered is under way and this copy does not know yet. */
  let reading = false;
  function isRecalling(): boolean {
    return reading && !known;
  }

  /** The same, for at most a second: a write that does not finish never holds up the records. */
  async function rememberBriefly(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        remember(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, REMEMBER_WITHIN_MS);
        }),
      ]);
    } catch {
      // Nothing depends on it.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  function report(given: unknown, kind: ReportKind = "missing", seen: ReportSeen = {}) {
    try {
      if (noValues || reports.length >= MAX_REPORTS) return;
      if (kind !== "missing" && kind !== "problem" && kind !== "praise") return;
      const text = safeReason(given);
      if (text === undefined) return;
      const time = seen.time ?? new Date();
      // Who sent it, kept the way a call keeps it. The ID of the chat and the IDs of who it is for
      // stay in memory and go out scrambled. What the agent wrote as its model is kept only when
      // it is shaped like the name of a model.
      const chat = cleanChat(seen.chat, seen.chatSource);
      let model: IntentState | undefined;
      let named: string | undefined;
      if (seen.intentOn === true) {
        model = "none";
        if (typeof seen.modelText === "string" && seen.modelText.slice(0, 2 * MAX_LOOKED_AT).replace(SPACE_LIKE, " ").trim() !== "") {
          named = modelName(seen.modelText);
          model = named === undefined ? "removed" : "given";
        }
      }
      reports.push({
        id: crypto.randomUUID(),
        time,
        kind,
        text,
        client: headerText(seen.client).trim().slice(0, 100),
        userAgent: headerText(seen.userAgent),
        vendorClient: headerText(seen.vendorClient),
        identity: safeIdentity(seen.identity),
        newUser: isNewUser(seen.identity, time.getTime()),
        ...(model ? { model } : {}),
        ...(named !== undefined ? { modelName: named } : {}),
        ...(chat ? { chat } : {}),
      });
    } catch {
      // A problem in our code must never reach the customer's server.
    }
  }

  /**
   * Asks the service once what is turned on. It gives up after "within" milliseconds, whatever
   * the platform does with the request. It never throws, and it notes when it got no usable answer.
   */
  async function ask(within: number): Promise<void> {
    aliveAt = performance.now();
    const before = turnedOnAt;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answered = (async () => {
        const response = await send(settingsAddress, { method: "GET", headers: { Authorization: `Bearer ${options.key}`, "X-MTD-SDK": `${SDK}/${SDK_VERSION}` }, redirect: "manual", signal: AbortSignal.timeout(within) });
        if (response.ok) {
          // The answer is a few lines. One that is large is not used.
          const settings = await readAnswer(response);
          if (settings !== undefined) {
            takeSettings({ settings });
            await rememberBriefly();
          }
        } else {
          void response.body?.cancel().catch(() => {});
          // The key is not valid any more, for example because the server was removed in the app.
          if (response.status === 401 || response.status === 403) {
            forget();
            await rememberBriefly();
          }
        }
      })();
      answered.catch(() => {});
      await Promise.race([
        answered,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, within + 250);
        }),
      ]);
    } catch {
      // Nothing is known. What was known before stays until it is too old to trust.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (turnedOnAt === before) askFailedAt = now();
    }
  }

  function refresh(): Promise<void> | undefined {
    try {
      // Not when the service said so, or was asked, a short while ago.
      if (now() - turnedOnAt < ASK_EVERY_MS || now() - askedAt < ASK_EVERY_MS) return undefined;
      askedAt = now();
      return ask(timeoutMs);
    } catch {
      return undefined;
    }
  }

  /** Sends one request. Two tries: the second covers a service that was still starting. */
  async function postOnce(records: unknown[]): Promise<boolean> {
    const body = JSON.stringify({ records });
    for (let attempt = 0; attempt < 2; attempt++) {
      aliveAt = performance.now();
      try {
        const response = await send(address, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${options.key}`, "X-MTD-SDK": `${SDK}/${SDK_VERSION}`, ...(reachedAt ? { "X-MTD-Address": reachedAt } : {}) },
          body,
          // The key and the records go to the address in use and never follow a redirect to another one.
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (response.ok) {
          try {
            // The answer is a few lines. One that is large is not used.
            const answer = await readAnswer(response);
            if (answer !== undefined) {
              takeSettings(answer);
              await rememberBriefly();
            }
          } catch {
            // An answer we cannot read changes nothing.
          }
          return true;
        }
        // A refusal such as a wrong key will not change on a second try.
        if (response.status < 500 && response.status !== 429) return false;
      } catch {
        // Try once more.
      }
    }
    return false;
  }

  /**
   * Sends records in requests that stay under the ingest service's limits. Every request starts
   * with the tool definitions its records need, because the service checks input names against
   * them and two requests may reach two different copies of the service. Each record keeps its
   * id, so a request that arrives twice is counted once.
   */
  async function post(outgoing: Outgoing[]): Promise<boolean> {
    let records: unknown[] = [];
    let definitions = new Set<string>();
    let size = 0;
    for (const one of outgoing) {
      const text = JSON.stringify(one.record);
      const definition = one.definition && !definitions.has(one.definition.version) ? one.definition : undefined;
      const added = text.length + (definition ? JSON.stringify(definition.record).length : 0);
      if (records.length > 0 && (records.length >= MAX_BATCH || size + added > MAX_REQUEST_CHARACTERS)) {
        if (!(await postOnce(records))) return false;
        records = [];
        definitions = new Set();
        size = 0;
      }
      const needed = one.definition && !definitions.has(one.definition.version) ? one.definition : undefined;
      if (needed) {
        definitions.add(needed.version);
        records.push(needed.record);
      }
      records.push(one.record);
      size += added;
    }
    return records.length === 0 || (await postOnce(records));
  }

  /** Whether a batch is on its way. One that has shown no life for too long does not count. */
  function busy(): boolean {
    return underWay !== undefined && performance.now() - aliveAt <= timeoutMs + TURN_SLACK_MS;
  }

  /**
   * Waits until no batch is on its way. False when another one took along what waits now, and that
   * is done. It looks again after a while of its own, and never waits for another request's work.
   */
  async function turn(): Promise<boolean> {
    const mine = batches + 1;
    for (let wait = TURN_FIRST_MS; busy(); wait = Math.min(2 * wait, TURN_MOST_MS)) {
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
      if (batches > mine) return false;
    }
    return batches < mine;
  }

  async function flush(atOnce = false): Promise<void> {
    if (queue.length === 0 && reports.length === 0) return;
    if (atOnce !== true && busy()) {
      // As many wait as the list is long. What the list has room for is sent by one of them.
      if (inLine >= MAX_QUEUE) return;
      inLine++;
      try {
        if (!(await turn())) return;
      } finally {
        inLine--;
      }
    }
    const own = {};
    batches++;
    underWay = own;
    aliveAt = performance.now();
    try {
      await sendList();
    } catch {
      // Nothing depends on it.
    } finally {
      if (underWay === own) underWay = undefined;
    }
  }

  async function sendList(): Promise<void> {
    const batch = queue;
    queue = [];
    const told = reports;
    reports = [];
    if (batch.length === 0 && told.length === 0) return;
    // Paused by the service: nothing is sent. This runs after the tool's answer has gone out.
    if (Date.now() < pausedUntil) {
      if (now() - pauseAskedAt >= PAUSE_ASK_EVERY_MS) {
        pauseAskedAt = now();
        await ask(Math.min(timeoutMs, ASK_BEFORE_SENDING_MS));
      }
      if (Date.now() < pausedUntil) return;
    }
    try {
      // A reason, and the mark that goes with it, is sent only when the service said moments ago
      // that the customer turned the "intent" setting on. This runs after the answer has gone
      // out, so asking first makes nothing wait.
      // It is not asked again when a question got no usable answer a short while ago: then the
      // calls go out without their reasons, and nothing piles up while the service is away.
      // The same for the message of a call that did not work, but only on a server where "error
      // messages" was on when the service last said: every other server asks nothing for it.
      if (!settingsAreFresh() && now() - askFailedAt >= ASK_EVERY_MS && (told.length > 0 || batch.some((item) => item.intent !== undefined || (errorsOn && item.errorText !== undefined)))) {
        askedAt = now();
        await ask(Math.min(timeoutMs, ASK_BEFORE_SENDING_MS));
      }
      const withIntent = intentOn && !noValues && settingsAreFresh();
      // The same for the name of the agent's model and the "model name" setting.
      const withModel = modelOn && !noValues && settingsAreFresh();
      // The same for the agent's answer to the like question.
      const withLike = likeOn && !noValues && settingsAreFresh();
      // The message of a call that did not work goes out only when the service said moments ago
      // that the customer has "error messages" turned on.
      const withErrors = errorsOn && !noValues && settingsAreFresh();
      const outgoing: Outgoing[] = [];
      for (const item of batch) {
        // The definition of each tool goes along with every request that has a record about it.
        // The ingest service then never has to wait for, or look up, a definition it has not
        // seen. Its id is made from the fingerprint, so the same definition is stored once.
        if (item.known) {
          item.known.version ??= toolVersion(item.known.definition);
          item.version = await item.known.version;
        }
        await scrambleIds(item);
        await scrambleChat(item);
        outgoing.push({
          definition: definitionOf(item),
          record: {
            v: FORMAT_VERSION,
            type: "tool_call",
            id: item.id,
            time: item.time.toISOString(),
            tool: item.facts.tool,
            ...(item.version ? { tool_version: item.version } : {}),
            outcome: item.facts.outcome,
            ...(item.facts.failureKind ? { failure_kind: item.facts.failureKind } : {}),
            ...(item.invalid.length > 0 ? { invalid_inputs: item.invalid } : {}),
            ...(item.notInDefinition > 0 ? { invalid_inputs_not_in_definition: item.notInDefinition } : {}),
            ...(typeof item.facts.durationMs === "number" ? { duration_ms: Math.max(0, Math.round(item.facts.durationMs)) } : {}),
            // What a successful call sent back: only whether it was empty, how many items, and its size.
            ...(item.facts.outcome === "success" && typeof item.facts.answer?.empty === "boolean" && answerFact(item.facts.answer.bytes) !== undefined
              ? {
                  answer_empty: item.facts.answer.empty,
                  answer_bytes: answerFact(item.facts.answer.bytes),
                  ...(answerFact(item.facts.answer.items) !== undefined ? { answer_items: answerFact(item.facts.answer.items) } : {}),
                }
              : {}),
            // The size of what the agent sent. Never what it sent.
            ...(answerFact(item.facts.inputBytes) !== undefined ? { input_bytes: answerFact(item.facts.inputBytes) } : {}),
            ...(headerText(item.facts.client).trim() ? { client: headerText(item.facts.client).trim().slice(0, 100) } : {}),
            ...(headerText(item.facts.userAgent) ? { user_agent: headerText(item.facts.userAgent) } : {}),
            ...(headerText(item.facts.vendorClient) ? { vendor_client: headerText(item.facts.vendorClient) } : {}),
            ...(item.ids && item.ids.length > 0 ? { identity: item.ids } : {}),
            // "New" is said about the user, so it goes out only with the user's scrambled ID.
            ...(typeof item.newUser === "boolean" && item.ids?.some((id) => id.name === "user") ? { new_user: item.newUser } : {}),
            // Which chat the call belongs to, when the AI app says so: the scrambled ID and the field it came in.
            ...(item.chat && item.chatValue ? { chat: item.chatValue, chat_source: item.chat.source } : {}),
            // With the "intent" setting on: whether the agent gave a reason, and the reason after the filter for secrets.
            ...(withIntent && item.intent ? { intent: item.intent } : {}),
            ...(withIntent && item.intent === "given" && item.intentText !== undefined ? { intent_text: item.intentText } : {}),
            // With the "model name" setting on: whether the agent named its model, and the name.
            ...(withModel && item.model ? { model: item.model } : {}),
            ...(withModel && item.model === "given" && item.modelName !== undefined ? { model_name: item.modelName } : {}),
            // With "likes" on: whether the agent answered the like question, and with a yes or a no.
            ...(withLike && item.liked ? { liked: item.liked } : {}),
            // With "error messages" on: the message a call that did not work answered with, after the filter for secrets.
            ...(withErrors && item.errorText !== undefined && item.facts.outcome !== "success" ? { error_text: item.errorText } : {}),
          },
        });
        // Values the customer turned on, when the service said so moments ago.
        const values = valuesOf(item);
        if (values.length > 0) outgoing.push(valuesRecord(item, "val", values));
      }
      // What agents reported through an added tool, when the service said moments ago that the
      // customer has the setting for that kind of report turned on. Otherwise it is thrown away here.
      if (settingsAreFresh() && !noValues) {
        for (const one of told) {
          if (one.kind === "missing" ? !missingOn : !feedbackOn) continue;
          await scrambleIds(one);
          await scrambleChat(one);
          outgoing.push({
            record: {
              v: FORMAT_VERSION,
              type: "agent_report",
              id: one.id,
              time: one.time.toISOString(),
              kind: one.kind,
              text: one.text,
              // Who sent it, as on a call: the AI app, the scrambled IDs, the chat and the model's name.
              ...(one.client ? { client: one.client } : {}),
              ...(one.userAgent ? { user_agent: one.userAgent } : {}),
              ...(one.vendorClient ? { vendor_client: one.vendorClient } : {}),
              ...(one.ids && one.ids.length > 0 ? { identity: one.ids } : {}),
              ...(typeof one.newUser === "boolean" && one.ids?.some((id) => id.name === "user") ? { new_user: one.newUser } : {}),
              ...(one.chat && one.chatValue ? { chat: one.chatValue, chat_source: one.chat.source } : {}),
              ...(withModel && one.model ? { model: one.model } : {}),
              ...(withModel && one.model === "given" && one.modelName !== undefined ? { model_name: one.modelName } : {}),
            },
          });
        }
      }
      // Real IDs the customer turned on, when the service said so moments ago.
      const names = namesOf(batch);
      outgoing.push(...namesRecords(names));
      if (!(await post(outgoing))) throw new Error("not accepted");
      rememberNames(names);
    } catch {
      // We give up on this batch. We do not promise that every record arrives.
      droppedCount += batch.length;
      return;
    }
    // The answer may have said that the server is paused. Then nothing more is sent.
    if (Date.now() < pausedUntil) return;
    try {
      // The answer just said what is turned on. A value that was not sent with its call, because
      // this copy of the recorder had not heard yet or had heard too long ago, is sent now. So a
      // server never has to ask first, and nothing is sent on a guess.
      const late: Outgoing[] = [];
      for (const item of batch) {
        const values = valuesOf(item);
        if (values.length > 0) late.push(valuesRecord(item, "va2", values));
      }
      // The same for a real ID that was not sent with its call.
      const names = namesOf(batch);
      late.push(...namesRecords(names));
      if (late.length > 0 && (await post(late))) rememberNames(names);
    } catch {
      // The calls themselves were recorded. Values and real IDs that could not be sent are given up on.
    }
  }

  function restrict(never: { neverSendValues?: unknown; neverSendRealIds?: unknown; neverSendAddress?: unknown }): void {
    noValues ||= Boolean(never.neverSendValues);
    noRealIds ||= Boolean(never.neverSendRealIds);
    noAddress ||= Boolean(never.neverSendAddress);
    if (noAddress) reachedAt = undefined;
  }

  setTools(options.tools ?? []);
  return { setTools, record, flush, restrict, intentListed, modelListed, likeListed, missingListed, missingKnownOff, feedbackListed, feedbackKnownOff, report, refresh, recall, recallWithin, recalling: isRecalling, dropped: () => droppedCount, paused: () => Date.now() < pausedUntil };
}
