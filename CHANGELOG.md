# Changes

## 0.19.1

- Agents answer more reliably, in more AI apps.

## 0.19.0

- The Hatchling knows the address to send to, so `endpoint` can be left out.
- Records always go out over `https://`: it is added when the address you give has none, and `http://` becomes `https://`. Only a stand-in on the same computer (`localhost`) is still reached over `http://`.
- An address that cannot be used is mentioned once in the server's log. What you gave is never repeated there.
- With `allowAppSwitches`, while "Likes", "Reasons for calls", "What is missing" or "Feedback" is on in the app, your server's introduction (`instructions`) also has a short text that asks agents for it, after your own opening lines. Many AI apps load a tool only when they need it, and their agents then left these inputs empty. Your own text is not changed.
- The question whether an agent likes your server has new words: a first impression is enough, and the last answer counts.
- The key is never sent along to another address, also when a redirect asks for it.

## 0.18.1

- When an AI app hangs up on a streamed answer, your server now hears it at once.
- While our service does not answer, one batch at most is on its way and the rest waits in the list, so open requests never pile up.
- The outcome of a call is now also recorded when your server packs its answers with gzip or deflate itself.
- A streamed answer that arrives in many small pieces is read without extra work.
- A pattern in a tool's definition that could take long to check is no longer run.
- An email address, a phone number or a card number is now also recognised when it is written with full-width letters, Arabic digits, other kinds of dashes or characters nobody sees. Bank account numbers are left out too.
- Two servers in one program that use the same key follow the strictest settings of the two: what one of them never sends (`neverSendValues`, `neverSendRealIds`, `neverSendAddress`) is not sent for the other either.

## 0.18.0

- On Node.js, a server that has just started lists what a switch adds at once: which switches are on is kept in a small file in the computer's cache folder. This matters most for a server over standard input and output, which starts for each chat.
- A call to an added tool is answered only after the server said it has no such tool. An answer in which the server refuses the request for another reason goes out as it is.

## 0.17.1

The first version in this repository.

- The one line, `track`, for servers made with the official MCP SDK (version 1 and version 2), Cloudflare Workers, and other handlers that take a `Request` and return a `Response`.
- The plain function, `createRecorder`, for every other server.
- `identify`, to say who a call is for. IDs are scrambled on the server before they are sent.
- By default no input value and nothing a tool sent back leaves the server.
