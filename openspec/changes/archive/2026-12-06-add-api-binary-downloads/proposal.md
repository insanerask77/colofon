## Why

`api_call` returns only text: an image, a zip or any other binary response comes back as `[Binary body not shown: …]`, so an agent can't get a file a registered API serves, such as a chart, a screenshot or a backup. Uploads already have a way around the model's context (`api_upload` and a one-time `curl`); downloads have none.

## What Changes

- When an `api_call` response is binary and at most 100 MB, the platform keeps its bytes in a temporary file and `api_call` returns a single-use ticket with a `curl` command that saves them (`curl -o`), instead of only describing the body.
- `GET /mcp/upload` with that ticket streams the stored bytes with their `content-type` and removes the file. It uses the route and the header of the tickets that exist, so the gateway doesn't change.
- A stored body has limits: 100 MB each, 5 pending per user (a new one drops the oldest) and 1 GB in all. A file is removed when it is downloaded, when its ticket expires (5 minutes), when it is dropped and when the backend starts.
- Past a limit the body is described as it is today, saying why.
- The `colofon` skill and the MCP instructions tell agents that a binary response can be downloaded.

Not included: the `request` tool (secrets) keeps describing binary bodies; masking credentials inside binary bodies (it only works on text); a way to download from a call without sending it first.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `openapi-calls`: a binary response of `api_call` can be downloaded with a ticket and `curl`, and the tickets, the route and the response's description change to say so.

## Impact

- `packages/api`: `src/lib/http/send.ts` (an option to keep a binary body in a file), `src/v1/openapi/mcp/` (executor, tickets), `src/v1/mcp/tools/openapi.ts`, `src/v1/mcp/endpoints/upload.ts`, the instructions and the `colofon` skill; tests for each.
- `apps/backend`, `apps/gateway`: no change.
- No schema change, no migration, no new env var.
