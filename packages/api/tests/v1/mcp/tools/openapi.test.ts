import { describe, expect, test } from "bun:test"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { noticesAbout } from "#tests/v1/mcp/tools/helpers"
import {
  apiCallTool,
  apiDeleteTool,
  apiDocumentTool,
  apiOperationsTool,
  apiOperationTool,
  apiSaveTool,
  apisTool,
  apiUploadTool,
  MAX_OPERATION_TEXT,
  type OpenApiAccess,
} from "#v1/mcp/tools/openapi"
import type { Operation } from "#v1/openapi/document/operations"
import type { ApiCallResponse } from "#v1/openapi/mcp/executor"

const origin = "https://docs.example.org"

function text(result: CallToolResult): string {
  const [first] = result.content
  if (first?.type !== "text") throw new Error("no text content")
  return first.text
}

function operation(index: number): Operation & { callable: boolean } {
  return {
    callable: true,
    id: `op${index}`,
    method: "GET",
    path: `/items/${index}`,
    summary: null,
    description: null,
    tags: [],
    deprecated: false,
    parameters: [],
    requestBody: null,
    responses: {},
  }
}

const unused = async () => ({ ok: false as const, message: "not used" })

function access(overrides: Partial<OpenApiAccess["executor"]> = {}) {
  const executor: OpenApiAccess["executor"] = {
    operations: unused,
    operation: unused,
    call: unused,
    upload: unused,
    save: unused,
    saveByUpload: unused,
    document: unused,
    remove: unused,
  }
  Object.assign(executor, overrides)
  const value: OpenApiAccess = {
    list: async () => ({
      enabled: true,
      apis: [],
      shared: [
        {
          id: "api-1",
          name: "metricas",
          description: "Paneles de producción",
          effectiveBaseUrl: "https://grafana.acme.lan/api",
          title: "Grafana",
          version: "11",
          operationCount: 2,
          fetchedAt: "2026-01-01T00:00:00.000Z",
          hasCredential: true,
          allowWrite: false,
          allowSelfSigned: true,
          readTags: ["read"],
          status: "credential-unreadable",
          lastUsedAt: null,
          organization: { id: "org-1", name: "Infra", slug: "infra" },
          ownerName: "Ana",
          address: "infra/metricas",
        },
      ],
    }),
    executor,
  }
  return value
}

describe("apis", () => {
  test("shows a shared API with its address, owner, reading-only methods and why it can't be used", async () => {
    const result = await apisTool({ openapi: access(), origin })

    const shown = text(result)
    expect(shown).toContain("## infra/metricas")
    expect(shown).toContain("Shared with you by Ana")
    expect(shown).toContain("reading methods only")
    expect(shown).toContain("plus any operation tagged read")
    expect(shown).toContain("Unusable:")
    expect(shown).toContain("TLS certificate: not verified")
    expect(result.structuredContent).toMatchObject({
      apis: [{ address: "infra/metricas", ownerName: "Ana" }],
    })
  })
})

describe("api_operations", () => {
  test("shows at most 100 and says how many matched", async () => {
    const operations = Array.from({ length: 150 }, (_, index) =>
      operation(index)
    )
    const result = await apiOperationsTool({
      openapi: access({
        operations: async () => ({
          ok: true,
          value: { operations, total: 150 },
        }),
      }),
      origin,
      input: { address: "grafana" },
    })

    const shown = text(result)
    expect(shown).toContain("150 operations match; showing the first 100")
    expect(shown).toContain("`op99`")
    expect(shown).not.toContain("`op100`")
    expect(shown).toContain("third party")
  })

  test("marks the operations a read-only API can't call", async () => {
    const result = await apiOperationsTool({
      openapi: access({
        operations: async () => ({
          ok: true,
          value: {
            operations: [
              { ...operation(1), method: "POST", callable: false },
              { ...operation(2), method: "POST" },
            ],
            total: 2,
          },
        }),
      }),
      origin,
      input: { address: "komodo" },
    })

    const shown = text(result)
    expect(shown).toContain("`op1` POST /items/1: (not callable")
    expect(shown).toContain("- `op2` POST /items/2\n")
  })

  test("an unknown API is a tool error", async () => {
    const result = await apiOperationsTool({
      openapi: access(),
      origin,
      input: { address: "nada" },
    })

    expect(result.isError).toBe(true)
  })
})

describe("api_operation", () => {
  test("cuts a description longer than 100 KB with a notice", async () => {
    const result = await apiOperationTool({
      openapi: access({
        operation: async () => ({
          ok: true,
          value: {
            id: "big",
            method: "GET",
            path: "/big",
            summary: null,
            description: "x".repeat(200 * 1024),
            deprecated: false,
            tags: [],
            parameters: [],
            requestBody: null,
            responses: {},
          },
        }),
      }),
      origin,
      input: { address: "grafana", operation: "big" },
    })

    const shown = text(result)
    expect(Buffer.byteLength(shown)).toBeLessThan(MAX_OPERATION_TEXT + 1024)
    expect(shown).toContain("[Cut at 100 KB")
  })
})

describe("api_save and api_delete", () => {
  test("a saved API shows where its key goes, never the key", async () => {
    const result = await apiSaveTool({
      openapi: access({
        save: async () => ({
          ok: true,
          value: {
            created: true,
            api: {
              id: "api-1",
              name: "playbook",
              description: null,
              effectiveBaseUrl: "https://playbook.example/api",
              title: "Playbook Runner API",
              version: "v1",
              operationCount: 81,
              fetchedAt: "2026-01-01T00:00:00.000Z",
              hasCredential: true,
              allowWrite: false,
              allowSelfSigned: false,
              readTags: [],
              status: "usable",
              lastUsedAt: null,
              specUrl: "https://playbook.example/api/openapi.json",
              baseUrl: null,
              fetchError: null,
              fetchErrorAt: null,
              credential: {
                kind: "header",
                headerName: "X-Api-Key",
                paramName: null,
                username: null,
                parts: null,
                clientId: null,
                tokenUrl: null,
                scope: null,
                clientAuth: null,
              },
              organizations: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          },
        }),
      }),
      origin,
      input: {
        name: "playbook",
        specUrl: "https://playbook.example/api/openapi.json",
        credential: { kind: "header", headerName: "X-Api-Key", value: "k" },
      },
    })

    const shown = text(result)
    expect(shown).toContain("Created the API playbook.")
    expect(shown).toContain("- Key: header X-Api-Key")
    expect(shown).toContain("- Operations: 81")
    expect(shown).toContain("reading methods only")
  })

  test("a custom key shows every header and query parameter, never a value", async () => {
    const result = await apiSaveTool({
      openapi: access({
        save: async () => ({
          ok: true,
          value: {
            created: false,
            api: {
              id: "api-2",
              name: "komodo",
              description: null,
              effectiveBaseUrl: "https://komodo.acme.lan",
              title: "komodo_client",
              version: "2.3.3",
              operationCount: 363,
              fetchedAt: "2026-01-01T00:00:00.000Z",
              hasCredential: true,
              allowWrite: false,
              allowSelfSigned: false,
              readTags: ["read"],
              status: "usable",
              lastUsedAt: null,
              specUrl: "https://komodo.acme.lan/docs",
              baseUrl: null,
              fetchError: null,
              fetchErrorAt: null,
              credential: {
                kind: "custom",
                headerName: null,
                paramName: null,
                username: null,
                parts: [
                  { location: "header", name: "X-Api-Key" },
                  { location: "header", name: "X-Api-Secret" },
                  { location: "query", name: "org" },
                ],
                clientId: null,
                tokenUrl: null,
                scope: null,
                clientAuth: null,
              },
              organizations: [],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          },
        }),
      }),
      origin,
      input: { name: "komodo", readTags: ["read"] },
    })

    const shown = text(result)
    expect(shown).toContain(
      "- Key: headers X-Api-Key, X-Api-Secret; query parameters org"
    )
    expect(shown).toContain("plus any operation tagged read")
  })

  test("a refusal is a tool error with its reason", async () => {
    const result = await apiDeleteTool({
      openapi: access({
        remove: async () => ({
          ok: false,
          message: "No tienes ninguna API llamada nada",
        }),
      }),
      origin,
      input: { name: "nada" },
    })

    expect(result.isError).toBe(true)
    expect(text(result)).toBe("No tienes ninguna API llamada nada")
  })
})

describe("apiUploadTool", () => {
  type Grant = Extract<
    Awaited<ReturnType<OpenApiAccess["executor"]["upload"]>>,
    { ok: true }
  >["value"]

  async function uploadText(grant: Partial<Grant>): Promise<string> {
    const openapi = access({
      upload: async () => ({
        ok: true,
        value: {
          ticket: "the-ticket",
          expiresInSeconds: 300,
          method: "POST",
          mediaTypes: [],
          fields: [],
          ...grant,
        },
      }),
    })
    const result = await apiUploadTool({
      openapi,
      origin,
      input: { address: "archivo", operation: "uploadDocument" },
    })
    return text(result)
  }

  test("a multipart operation: -F for its files, --form-string for what it requires", async () => {
    const shown = await uploadText({
      mediaTypes: ["multipart/form-data"],
      fields: [
        { name: "file", file: true, required: true },
        { name: "title", file: false, required: true },
        { name: "notes", file: false, required: false },
      ],
    })

    expect(shown).toContain(
      "curl -sS -H 'x-upload-ticket: the-ticket' -F 'file=@/path/to/file' --form-string 'title=VALUE' 'https://docs.example.org/mcp/upload'"
    )
    expect(shown).toContain("within 5 minutes")
    expect(shown).toContain("Optional fields, with --form-string: notes.")
  })

  test("a multipart body that names no field gets a generic one", async () => {
    const shown = await uploadText({ mediaTypes: ["multipart/form-data"] })

    expect(shown).toContain("-F 'FIELD=@/path/to/file'")
  })

  test("a raw body: its media type and the file as it is", async () => {
    const shown = await uploadText({ mediaTypes: ["application/pdf"] })

    expect(shown).toContain(
      "-H 'content-type: application/pdf' -T '/path/to/file'"
    )
  })

  test("names and media types from the document can't reach the shell", async () => {
    const hostile = "x'; rm -rf ~; '"
    const multipart = await uploadText({
      mediaTypes: ["multipart/form-data", hostile],
      fields: [
        { name: hostile, file: true, required: true },
        { name: `$(id)`, file: false, required: false },
      ],
    })
    const raw = await uploadText({ mediaTypes: [hostile] })

    expect(multipart).not.toContain("rm -rf")
    expect(multipart).not.toContain("$(id)")
    expect(multipart).toContain("-F 'FIELD=@/path/to/file'")
    expect(raw).not.toContain("rm -rf")
    expect(raw).toContain("content-type: MEDIA/TYPE")
  })

  test("a refusal is a tool error", async () => {
    const result = await apiUploadTool({
      openapi: access(),
      origin,
      input: { address: "archivo", operation: "uploadDocument" },
    })

    expect(result.isError).toBe(true)
    expect(text(result)).toBe("not used")
  })
})

describe("api_save with a file", () => {
  test("saves nothing and gives the command that sends the document", async () => {
    const asked: unknown[] = []
    const result = await apiSaveTool({
      openapi: access({
        saveByUpload: async (input) => {
          asked.push(input)
          return {
            ok: true,
            value: { ticket: "TICKET", expiresInSeconds: 300 },
          }
        },
      }),
      origin,
      input: { name: "nas", uploadDocument: true },
    })

    expect(asked).toEqual([{ name: "nas" }])
    expect(text(result)).toContain(
      "curl -sS -H 'x-upload-ticket: TICKET' -T '/path/to/openapi.json' 'https://docs.example.org/mcp/upload'"
    )
  })

  test("doesn't take a URL or a text as well", async () => {
    const result = await apiSaveTool({
      openapi: access(),
      origin,
      input: { name: "nas", uploadDocument: true, document: "openapi: 3.1.0" },
    })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain("don't give specUrl or document")
  })
})

describe("api_document", () => {
  test("shows a small document", async () => {
    const result = await apiDocumentTool({
      openapi: access({
        document: async () => ({
          ok: true,
          value: { kind: "text", text: "openapi: 3.1.0" },
        }),
      }),
      origin,
      input: { name: "otf" },
    })

    expect(text(result)).toBe("openapi: 3.1.0")
  })

  test("gives the download command of a large one", async () => {
    const result = await apiDocumentTool({
      openapi: access({
        document: async () => ({
          ok: true,
          value: {
            kind: "download",
            ticket: "TICKET",
            expiresInSeconds: 300,
          },
        }),
      }),
      origin,
      input: { name: "nas" },
    })

    expect(text(result)).toContain(
      "curl -sS -H 'x-upload-ticket: TICKET' -o 'openapi.json' 'https://docs.example.org/mcp/upload'"
    )
  })
})

describe("apiCallTool", () => {
  const imageResponse: ApiCallResponse = {
    method: "GET",
    url: "https://grafana.acme.lan/api/render",
    status: 200,
    statusText: "OK",
    headers: [["content-type", "image/png"]],
    body: {
      kind: "binary",
      contentType: "image/png",
      size: 204800,
      complete: true,
      kept: { state: "not-kept" },
    },
    download: null,
  }

  function call(response: ApiCallResponse) {
    return apiCallTool({
      openapi: access({ call: async () => ({ ok: true, value: response }) }),
      ...noticesAbout(),
      origin,
      input: { address: "metricas", operation: "render" },
    })
  }

  test("a binary body is offered as a download with its command", async () => {
    const result = await call({
      ...imageResponse,
      download: { state: "ready", ticket: "ticket-1", expiresInSeconds: 300 },
    })

    const shown = text(result)
    expect(shown).toContain("[Binary body not shown: image/png, 200 KB]")
    expect(shown).toContain(
      "curl -fsS -H 'x-upload-ticket: ticket-1' -o '/path/to/file' 'https://docs.example.org/mcp/upload'"
    )
    expect(shown).toContain("within 5 minutes")
    expect(shown).toContain("the API is not called again")
  })

  test.each([
    ["too-large", "over 100 MB"],
    ["incomplete", "didn't arrive whole"],
    ["store-full", "no room"],
  ] as const)(
    "a body that can't be kept says why: %s",
    async (reason, said) => {
      const result = await call({
        ...imageResponse,
        download: { state: "unavailable", reason },
      })

      const shown = text(result)
      expect(shown).toContain(said)
      expect(shown).not.toContain("x-upload-ticket")
    }
  )

  test("a text response shows no download", async () => {
    const result = await call({
      ...imageResponse,
      headers: [],
      body: {
        kind: "text",
        text: "[]",
        size: 2,
        truncated: false,
        complete: true,
      },
    })

    expect(text(result)).not.toContain("curl")
  })
})
