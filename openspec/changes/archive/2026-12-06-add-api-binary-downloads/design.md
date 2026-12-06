## Context

`api_call` and `request` share `send` (`packages/api/src/lib/http/send.ts`), which keeps a text body up to a cap and, for any other type, only counts its bytes. The MCP speaks JSON-RPC, so a file in a tool result would go through the model's context as base64; for that reason uploads already travel outside it: `api_upload` issues a single-use ticket and `curl` sends the bytes to `/mcp/upload` (`add-api-file-uploads`). That route already answers `GET` for the `download` ticket of `api_document`. See proposal.md for why.

## Goals / Non-Goals

**Goals:**

- A binary response of `api_call` reaches the agent's disk byte for byte, with the call sent once and without the bytes or the API's key passing through the model.
- Whatever is kept on the server is bounded in size and time.

**Non-Goals:**

- Showing the bytes in the tool result (MCP `image` content): clients differ in what they accept, and a large image costs the context of every later turn. An agent that wants to look at the file reads it from disk once saved.
- Downloads for `request`, uploads' responses, or an API's document (`api_document` has its own ticket).

## Decisions

- **The response is stored when `api_call` receives it, not fetched again later.** The call is sent once, so a `POST` that renders a chart or starts a backup is not repeated. A separate `api_download` tool that sends the call on `GET` would need no storage, but would send it twice (once to find out it is binary, once to download) and would change what the agent has to know before calling. Rejected for the first reason.
- **`send` streams a binary body to a file when given a directory to do it in.** A new option of `send` (`binaryDirectory` plus the cap) makes `bodyOf` write the stream to a file while counting it; `request` doesn't pass it and keeps describing. The body's `binary` variant gains `file: string | null`, null when nothing was stored. Past 100 MB the file is deleted and reading stops, so the body is described as "more than 100 MB"; a body the 30 s budget cuts is deleted and described as incomplete (a truncated file would be taken for the whole one).
- **A new store for stored responses, apart from the tickets.** `packages/api/src/v1/openapi/mcp/responses.ts` holds an id → `{ file, size, contentType, userId, expiresAt }` map in memory (on `globalThis`, like the tickets, for `bun --hot`) and owns the files: it adds one, checks the limits, and discards by download, by a `setTimeout` at its expiry (`unref`'d, so it never keeps the process alive), and when dropped. The ticket (`kind: "response"`, with the user, the API's id and the response's id) lives in the existing ticket store. A ticket dropped for the 20-ticket limit leaves its file until its own timer fires, at most 5 minutes, which keeps the two stores from needing to know each other.
- **Limits are constants, not env vars:** 100 MB per response, 5 pending per user (a new one drops the oldest), 1 GB in all (over it, the body is described, not stored). They follow the upload's 100 MB and bound the disk to 1 GB however many users or calls.
- **Files live in `<tmpdir>/colofon-responses/`, emptied the first time the store is used after a start.** Tickets and the map are in memory, so a restart orphans files; clearing the folder on first use (instead of at boot) needs no change in `apps/backend`, and a stale file waits at most until the first binary response. It's never read by path from a request: the ticket maps to an id and the id to the path, which the platform generated.
- **`GET /mcp/upload` serves it.** `serveUpload` already routes the `download` ticket on `GET`; a `response` ticket does the same through a new `serveResponse`. It checks again that the user still has the API (the same re-resolution `serveCall` does, since a share may have been removed in between), streams the file with the API's `content-type`, `cache-control: no-store`, `content-disposition: attachment` and `x-content-type-options: nosniff`, and discards it when the stream ends or is cancelled. The ticket travels in a header, so a browser can't be made to follow a link to it, and the headers keep it from being rendered if one does fetch it. The gateway already routes this path, so it doesn't change.
- **The command is `curl -fsS -H 'x-upload-ticket: …' -o '/path/to/file' '<origin>/mcp/upload'`.** `-f` keeps a `401` or `403` from being written into the file as if it were the data. It names no path of the platform's.
- **The result keeps the status and the headers and says what happened:** the body line becomes `[Binary body not shown: image/png, 200 KB. Download it with the command below]`, or the reason it can't be downloaded (over the limit, incomplete, the platform's store is full). The ticket is issued by the executor's `call`, next to the stored file, so the tool only formats it; an upload's response, which uses the same text, stays described only.

## Risks / Trade-offs

- [Disk filled by large responses] → 100 MB, 5 per user, 1 GB in all, and files that expire in 5 minutes and when the ticket is spent.
- [A credential echoed inside a binary body is not masked, unlike in text] → Masking works on text; a binary body that holds the API's key is not something the platform can look for reliably. The bytes only go to the user who made the call and who can already use that key through the API; they are never shown to the model.
- [A restart loses the pending downloads] → Asking again costs one more call of the API, the same as uploads' tickets.
- [A body that is binary by its type but the agent would rather read as text] → Out of scope; the type decides, as before.
- [The same API called many times with large answers] → The 5-per-user limit drops the oldest, so a call's download can disappear before it is used. The result says tickets last 5 minutes and that a newer binary response may replace it.

## Open Questions

None.
