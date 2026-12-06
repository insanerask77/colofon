## 1. Keeping the body

- [x] 1.1 Add the option to `send` that streams a binary body to a file in a given directory, counting it, with the cap (`binary` variant gains `file`); verify `packages/api/tests/lib/http/send.test.ts` covers kept, over the cap (file removed, "more than"), cut by the budget (file removed) and not asked (`request`: only described)
- [x] 1.2 Add `responses.ts` (the store of stored responses: add with the per-response, per-user and global limits, take, discard, expiry timer, the folder emptied on first use); verify its unit tests cover each limit, dropping the oldest, expiry and discarding a file once
- [x] 1.3 Add the `response` ticket kind to the tickets and a way to issue it; verify the tickets' tests show it can't serve calls, saves or document downloads, and is spent once

## 2. The call and the download

- [x] 2.1 Make the executor's `call` pass the option to `send`, store the file and issue the ticket (`api_call` only; an upload's response stays described); verify its tests cover a stored response, one that can't be stored and an upload
- [x] 2.2 Change `bodyLines` and the `api_call` text to show the command (`curl -fsS … -o '/path/to/file'`), the size, the type and the reason when there is no ticket; verify `packages/api/tests/v1/mcp/tools/secrets.test.ts` and the `api_call` tool's tests
- [x] 2.3 Add `serveResponse` to `GET /mcp/upload`: re-resolve the API, stream with the headers of the design, discard on end or cancel; verify `packages/api/tests/v1/mcp/endpoints` cover `200` with the bytes unchanged, `401` used twice, `403` after the share is removed, `405` with another method and another kind's ticket

## 3. What agents read

- [x] 3.1 Update the MCP instructions (`packages/api/src/v1/mcp/server/instructions.ts`) and the `colofon` skill (`packages/api/skills/colofon/SKILL.md`) so a binary response is downloaded with the returned command and never fetched with the API's key; verify their tests and `bun run check-types`
- [x] 3.2 Run `bun run check-types`, Biome and `bun run test`; verify all pass
