# Changes

## 0.17.1

The first version in this repository.

- The one line, `track`, for servers made with the official MCP SDK (version 1 and version 2), Cloudflare Workers, and other handlers that take a `Request` and return a `Response`.
- The plain function, `createRecorder`, for every other server.
- `identify`, to say who a call is for. IDs are scrambled on the server before they are sent.
- By default no input value and nothing a tool sent back leaves the server.
