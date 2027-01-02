# Mind the Dragons Hatchling for JavaScript and TypeScript

[Mind the Dragons](https://mindthedragons.com) shows the owner of an MCP server how AI apps use its tools: which tools are called, how often a call is rejected or fails, which input was not valid, and which AI apps the calls come from.

The Hatchling is the part that runs on your server. It is one line in your code and one package with no dependencies.

- **It never slows or breaks a tool call.** It looks at each call after the answer has gone out.
- **It sends no input values and nothing a tool sent back**, unless you turn that on yourself.
- **With no key it does nothing.**

## Install

**With a coding agent.** Give your agent this prompt. It reads the setup page, shows you what it will change and waits for your yes:

```text
Read https://mindthedragons.com/setup.md and set up Mind the Dragons on this MCP server.
```

**By hand.** Add the package to your server. The types for TypeScript come with it.

```sh
npm install mindthedragons
```

Your server's key comes from Mind the Dragons when you add your server. That is all the Hatchling needs: it knows the address to send to. Keep the key in a secret named `MINDTHEDRAGONS_KEY`. Never write it into your code.

## The one line

`track` is one function with the same settings for every kind of server. Your server's own code does not change.

**A server made with the official MCP SDK** (`@modelcontextprotocol/sdk` version 1, or `@modelcontextprotocol/server` version 2). Add the line right after the server is made, before it is connected. If your code makes a new server for each request, the line goes inside the function that makes it.

```js
import { track } from "mindthedragons";

const server = new McpServer({ name: "my-server", version: "1.0.0" });
track(server, { key: process.env.MINDTHEDRAGONS_KEY });
```

**A Cloudflare Worker.** Wrap what the Worker exports. The key is only known when a request arrives, so the settings are a function of `env`.

```js
import { track } from "mindthedragons";

export default track(myWorker, (env) => ({ key: env.MINDTHEDRAGONS_KEY }));
```

**Another handler that takes a `Request` and returns a `Response`**, such as Hono. The handler can be a function or an object with a `fetch` method.

```js
import { track } from "mindthedragons";

export default track(myHandler, { key: process.env.MINDTHEDRAGONS_KEY });
```

**A Worker that is pasted into Cloudflare's dashboard** cannot install packages. Add the file `dist/mindthedragons.js` from the package next to your Worker's own file, and import from `"./mindthedragons.js"` instead.

Use one form for a server, never two. Wrapping the request handler and also giving the same server to `track` records every call twice.

**Anything else**, such as Node `(req, res)` handlers written without the official SDK: see [The plain function](#the-plain-function).

## What it works out by itself

From each request and answer as they pass through:

1. Which tool was called, how long it took and how it ended.
2. The tool definitions, from your server's own answer to `tools/list`. On a platform that starts a fresh copy of the server for each request, pass them in with the `tools` setting.
3. For a rejected call, which input was not valid and why. Only the name of the input is sent, never its value or the server's message.
4. Whether a call started a long job and answered "still working". See [Long jobs](#long-jobs).
5. Which AI app made the call, when the app says so.

## How it adds no waiting

1. Before your server runs, it only makes a copy of the request.
2. After your server answers, it only makes a copy of the answer and hands the original straight back.
3. Everything else happens afterwards, in the background. On Cloudflare Workers the work is given to `ctx.waitUntil`. A server of the official SDK on such a platform passes the platform's `waitUntil` in the settings, or wraps its request handler.
4. Sending is tried twice, with 10 seconds for each try, and then given up. A batch that cannot be sent is dropped. Nothing in the Hatchling ever throws into your server.

There is one exception, and your own code has to allow it: see [Switches in the app](#switches-in-the-app).

## What it sends

1. **Tool call:** the time, the tool's name, a fingerprint of the tool's definition, how long the call took and how it ended. For a rejected call, the names of the inputs that were not valid with a reason for each. The reason comes from a fixed list: missing, wrong type, not an allowed value, wrong format, out of range, other.
2. **Sizes, not contents:** the size in bytes of what the agent sent and of what the tool sent back, whether the answer was empty, and how many items it held when that can be told.
3. **Which AI app:** the app's name when it says one, and two request headers, `User-Agent` and `X-Anthropic-Client`. No other header is ever sent.
4. **The chat a call belongs to**, when the AI app sends an ID for it. The ID is scrambled on your server first.
5. **Tool definition:** the tool's name, the fingerprint, and the names of its inputs and which are required. No descriptions.
6. **Your server's public name**, such as `https://mcp.acme.com/`, so that the server is known in the app. Never the path. `neverSendAddress: true` rules it out.
7. **Who a call is for**, only when your code says it, scrambled. See below.

The name of an input is sent only when your tool's own definition contains that name.

## Who a call is for

Optional, and recommended. With it you can see the numbers for one user, one account, or an ID of your own naming, such as a project. MCP has no user ID and every server keeps it somewhere else, so one setting says where yours is:

```js
track(server, {
  key: process.env.MINDTHEDRAGONS_KEY,
  identify: ({ authInfo }) => ({ user: authInfo?.extra?.userId, account: authInfo?.extra?.accountId }),
});
```

1. `identify` runs after the answer has gone out. If it throws, or takes longer than two seconds, the call is recorded without IDs.
2. What it is given depends on how the server is built. A wrapped request handler gets `request`, `env` and `ctx`. A server of the official MCP SDK gets `authInfo` (what the server's own sign-in check produced) and `extra`.
3. `user` and `account` are the two names every screen knows. Up to three more names are your own, for example `project`. Use your own ID for a user, not an email address. Never give a key, a token or a session ID as an ID.
4. **Every ID is scrambled on your server before it is sent** (HMAC-SHA-256, cut to 32 hex characters). The secret is your server's key, or `idSecret` if you set one. Mind the Dragons cannot turn a scrambled ID back.
5. Real IDs are off by default. You can turn them on in the app for one name, such as "user". Only a plain ID is then sent as it is, never an email address. `neverSendRealIds: true` rules it out, whatever is turned on in the app.
6. To tell new users from existing ones, add when the user's account was created: `{ user: user.id, userCreated: user.createdAt }`. The date never leaves your server. Only "new: yes or no" does.
7. Your own code can also say it at the moment it knows, for a wrapped request handler: `identify(request, { project: project.id })`.

## Long jobs

Some tools start a job that takes minutes and answer "still working". That answer is not a success and not a failure.

1. A server that uses MCP's own tasks needs no setting.
2. A server with its own "still working" answer adds one setting:

```js
track(server, {
  key: process.env.MINDTHEDRAGONS_KEY,
  stillWorking: (answer) => answer.structuredContent?.status === "running",
});
```

It runs after the answer has gone out. Only the yes or no is used. Nothing from the answer is sent.

## Switches in the app

Some things are turned on in the Mind the Dragons app, with no change to your code. Each is off until you turn it on.

**Values agents send.** On the page of a tool you choose, input by input: don't collect values (the default), collect values of rejected calls, or collect values of every call. A value goes through a filter for secrets on your server before it leaves: an input whose name says it is private is never sent, a value that looks like a key, a token or a sign-in is not sent, email addresses and long numbers inside a text are replaced by a marker, and the text is cut to 200 characters. A filter cannot recognise every secret. `neverSendValues: true` rules all of this out.

**What agents see.** These add an optional input or a tool to your server, so your code has to allow them first, once, with `allowAppSwitches: true`:

```js
track(server, { key: process.env.MINDTHEDRAGONS_KEY, allowAppSwitches: true });
```

Without that word nothing in the Hatchling ever touches a request or an answer. With it, the Hatchling reads a request before your server runs so that it can take its own input out again, and it reads a list of tools and your server's introduction before they go out. It never waits on the network. Everything it adds has a name that starts with `mindthedragons_`. While "Likes", "Reasons for calls", "What is missing" or "Feedback" is on, your server's introduction (`instructions`) also has a short text that asks agents for it, after your own opening lines. Your own text is not changed.

A call to an added tool goes to your server first, so your own sign-in still decides who gets an answer. Your server has no such tool and says so, and only then does the agent get the added tool's answer. An answer in which your server refuses the request for another reason goes out as it is.

So that a server that has just started knows which switches are on, the Hatchling remembers it: in the platform's own cache on Cloudflare Workers, and on Node.js in a small file in the cache folder of the computer it runs on (`mindthedragons/switches-….json`). It holds six yes-or-no values and a time, and nothing else.

## The plain function

For a server the one line does not cover, your code tells a recorder about each tool call:

```js
import { createRecorder } from "mindthedragons";

const recorder = createRecorder({ key: process.env.MINDTHEDRAGONS_KEY, tools });

// after a tool call has answered:
recorder.record({ tool: "list_sightings", outcome: "invalid_arguments", invalidInputs: [{ name: "start_date", reason: "wrong_format" }] });

// after the response has gone out:
await recorder.flush();
```

`record()` only adds to a list in memory. Neither one ever throws. Who the call is for goes in `identity`: `recorder.record({ tool, outcome, identity: { user, account } })`.

## Settings

| Setting | What it does |
|---|---|
| `key` | The key for this server. With no key the Hatchling does nothing. |
| `endpoint` | Optional. The address records are sent to. Without it that is `https://ingest.mindthedragons.com`. Records always go out over `https://`, also when the address is given without it or with `http://`. Only a stand-in on the same computer (`localhost`) is reached over `http://`. An address that cannot be used is mentioned once in the server's log, and nothing is sent. |
| `tools` | Your server's tool definitions, as it lists them. Optional: without it they are read from the server's own answers to `tools/list`. |
| `path` | Only requests to this path are looked at. Default: paths that end in `/mcp`, and requests that carry MCP headers. |
| `identify` | Says who a call is for. |
| `idSecret` | A secret of your own that IDs are scrambled with. Without it the server's key is used, and scrambled IDs start over when the key is replaced. |
| `stillWorking` | For a server with long jobs that has its own way of answering "still working". |
| `allowAppSwitches` | `true` allows the switches in the app that add an input or a tool. |
| `neverSendValues` | `true` makes sure no value an agent sends ever leaves your server. |
| `neverSendRealIds` | `true` makes sure no ID ever leaves your server unscrambled. |
| `neverSendAddress` | `true` makes sure nothing about where your server is reached is sent. |
| `waitUntil` | For a server of the official MCP SDK on a platform that stops all work once the answer is out: the platform's own `waitUntil`. |
| `timeoutMs` | How long one try at sending may take, in milliseconds. Default 10000. |

## What it runs on

Node.js 20 or later, Cloudflare Workers, and other runtimes that have `fetch`, `Request`, `Response` and Web Crypto. It is tested with `@modelcontextprotocol/sdk` 1.32.2 and `@modelcontextprotocol/server` 2.4.0, with AI apps that speak MCP 2025-11-25 and MCP 2026-07-28.

## Known limits

1. A call to a tool name your server does not have is not recorded.
2. A failed call is recorded only once your server's tools are known, from its answer to `tools/list` or from the `tools` setting.
3. The AI app's name is not seen when the app speaks MCP 2025-11-25 and your server is made fresh for each request, because the call then arrives without the name. The `User-Agent` header is still recorded.
4. It does not promise that every record arrives.

## Working on the Hatchling

The tests need Node.js 24 or later.

```sh
npm install
npm run typecheck
npm test
npm run build
```

`npm run build` writes the one file to `dist/mindthedragons.js`.

Security reports: security@mindthedragons.com.

## Licence

Apache-2.0. See `LICENSE`.
