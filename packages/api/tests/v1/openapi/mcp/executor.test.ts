import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  type OpenApiRow,
  openApiCredentialRow,
  openApiRow,
} from "@nonete/db/testing"
import type { SendOptions } from "#lib/http/send"
import { fakeDb } from "#tests/fixtures/db"
import { resetEnv, testEnv } from "#tests/fixtures/env"
import { clearTokenCache } from "#v1/openapi/credential/oauth2"
import {
  type ApiCredentialSecret,
  columnsOf,
  encryptApiCredential,
} from "#v1/openapi/credential/secret"
import {
  type ApiCallInput,
  executeApiCall,
  requestUpload,
} from "#v1/openapi/mcp/executor"
import {
  addResponse,
  clearResponses,
  MAX_STORED_BYTES,
  responsesDirectory,
  takeResponse,
  useResponsesDirectory,
} from "#v1/openapi/mcp/responses"
import { clearTickets, takeTicket } from "#v1/openapi/mcp/tickets"

const KEY = Buffer.alloc(32, 7).toString("base64")
const USER_ID = "user-id"
const CREDENTIAL_ID = "00000000-0000-4000-8000-0000000000a1"
const API_ID = "00000000-0000-4000-8000-0000000000b1"
const TOKEN = "token-de-grafana"

const DOCUMENT = {
  openapi: "3.1.0",
  info: { title: "Grafana", version: "11" },
  paths: {
    "/search": {
      get: {
        operationId: "search",
        parameters: [{ name: "type", in: "query", required: true }],
      },
    },
    "/dashboards/uid/{uid}": {
      get: { operationId: "getDashboardByUid" },
      delete: { operationId: "deleteDashboardByUid" },
    },
    "/read/ListServers": {
      post: { operationId: "listServers", tags: ["read"] },
    },
    "/dashboards/db": {
      post: {
        operationId: "postDashboard",
        requestBody: {
          required: true,
          content: { "application/json": { schema: { type: "object" } } },
        },
      },
    },
  },
}

function credentialRow(
  secret: ApiCredentialSecret = { kind: "bearer", token: TOKEN },
  userId = USER_ID
) {
  return openApiCredentialRow({
    apiId: API_ID,
    userId,
    ...columnsOf(secret),
    ciphertext: encryptApiCredential(secret, { id: CREDENTIAL_ID, userId }),
  })
}

function apiRow(overrides: Partial<OpenApiRow> = {}): OpenApiRow {
  return openApiRow({
    name: "grafana",
    document: DOCUMENT,
    baseUrl: "https://grafana.acme.lan/api/",
    ...overrides,
  })
}

type Sent = { url: string; method: string; headers: Headers; body: unknown }

/** Send options whose fetch answers `response` and records what went out. */
function sender(response: () => Response = () => new Response("[]")) {
  const sent: Sent[] = []
  const options: SendOptions = {
    fetch: async (url, init) => {
      sent.push({
        url,
        method: init.method ?? "",
        headers: new Headers(init.headers),
        body: init.body,
      })
      return response()
    },
    timeoutMs: 1000,
    maxBodyBytes: 1024 * 1024,
  }
  return { options, sent }
}

/** The caller's own API `api`, with `credentials` its credential rows. */
function queueOwn(api: OpenApiRow, credentials = [credentialRow()]) {
  fakeDb.queue("query.openApi.findFirst", api)
  fakeDb.queue("select", credentials)
  fakeDb.queue("update", [])
}

const search: ApiCallInput = {
  address: "grafana",
  operation: "search",
  query: { type: "dash-db" },
}

let responsesRoot = ""

beforeAll(async () => {
  responsesRoot = await mkdtemp(join(tmpdir(), "colofon-executor-test-"))
  useResponsesDirectory(join(responsesRoot, "responses"))
})

afterAll(async () => {
  await clearResponses()
  useResponsesDirectory(undefined)
  await rm(responsesRoot, { recursive: true, force: true })
})

beforeEach(async () => {
  fakeDb.reset()
  resetEnv()
  testEnv.SECRETS_ENCRYPTION_KEY = KEY
  clearTokenCache()
  clearTickets()
  await clearResponses()
})

describe("executeApiCall", () => {
  test("builds the URL on the base URL's path, fills the path, repeats arrays and adds the credential", async () => {
    queueOwn(apiRow())
    const { options, sent } = sender()

    const result = await executeApiCall(
      USER_ID,
      {
        address: "grafana",
        operation: "getDashboardByUid",
        path: { uid: "a b/c" },
        query: { tag: ["a", "b"] },
      },
      options
    )

    expect(result.ok).toBe(true)
    expect(sent[0]?.method).toBe("GET")
    expect(sent[0]?.url).toBe(
      "https://grafana.acme.lan/api/dashboards/uid/a%20b%2Fc?tag=a&tag=b"
    )
    expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
  })

  test("a key without personal resources can't call the caller's own API", async () => {
    const { options, sent } = sender()

    const result = await executeApiCall(
      { userId: USER_ID, organizations: [], personal: false },
      search,
      options
    )

    expect(result.ok).toBe(false)
    expect(sent).toEqual([])
    expect(fakeDb.calls()).toEqual([])
  })

  test("records the API's last use", async () => {
    queueOwn(apiRow())
    const { options } = sender()

    await executeApiCall(USER_ID, search, options)

    expect(fakeDb.calls("update")).toHaveLength(1)
  })

  test("a query credential goes in the URL and is masked in what comes back", async () => {
    queueOwn(apiRow(), [
      credentialRow({
        kind: "query",
        paramName: "api_key",
        value: "valor-secreto",
      }),
    ])
    const { options, sent } = sender(
      () => new Response('{"echo":"valor-secreto"}')
    )

    const result = await executeApiCall(USER_ID, search, options)

    expect(sent[0]?.url).toContain("api_key=valor-secreto")
    if (!result.ok) throw new Error(result.message)
    expect(result.value.url).not.toContain("valor-secreto")
    expect(JSON.stringify(result.value.body)).toContain("[credential:grafana]")
    expect(JSON.stringify(result.value.body)).not.toContain("valor-secreto")
  })

  test("an echoed token is masked and an error status is a result", async () => {
    queueOwn(apiRow())
    const { options } = sender(
      () => new Response(`{"token":"${TOKEN}"}`, { status: 404 })
    )

    const result = await executeApiCall(USER_ID, search, options)

    if (!result.ok) throw new Error(result.message)
    expect(result.value.status).toBe(404)
    expect(JSON.stringify(result.value.body)).not.toContain(TOKEN)
  })

  test("a redirect is returned, not followed", async () => {
    queueOwn(apiRow())
    const { options, sent } = sender(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://otro.example/" },
        })
    )

    const result = await executeApiCall(USER_ID, search, options)

    expect(sent).toHaveLength(1)
    if (!result.ok) throw new Error(result.message)
    expect(result.value.status).toBe(302)
  })

  test("sends a JSON body with its content type", async () => {
    queueOwn(apiRow({ allowWrite: true }))
    const { options, sent } = sender()

    await executeApiCall(
      USER_ID,
      {
        address: "grafana",
        operation: "postDashboard",
        body: { dashboard: { title: "Nuevo" } },
      },
      options
    )

    expect(sent[0]?.method).toBe("POST")
    expect(sent[0]?.headers.get("content-type")).toBe("application/json")
    expect(sent[0]?.body).toBe('{"dashboard":{"title":"Nuevo"}}')
  })

  test("form-encodes a flat body when asked", async () => {
    queueOwn(apiRow({ allowWrite: true }))
    const { options, sent } = sender()

    await executeApiCall(
      USER_ID,
      {
        address: "grafana",
        operation: "postDashboard",
        body: { a: "1", b: 2 },
        contentType: "application/x-www-form-urlencoded",
      },
      options
    )

    expect(sent[0]?.body).toBe("a=1&b=2")
  })
  test("an API without a credential sends no Authorization", async () => {
    queueOwn(apiRow(), [])
    const { options, sent } = sender()

    const result = await executeApiCall(USER_ID, search, options)

    expect(result.ok).toBe(true)
    expect(sent[0]?.headers.get("authorization")).toBeNull()
  })
})

const KOMODO_KEY: ApiCredentialSecret = {
  kind: "custom",
  parts: [
    { location: "header", name: "X-Api-Key", value: "clave-de-komodo" },
    { location: "header", name: "X-Api-Secret", value: "secreto-de-komodo" },
    { location: "query", name: "org", value: "acme-org" },
  ],
}

describe("custom keys and read tags", () => {
  test("a custom key sends every header and query parameter and masks every value", async () => {
    queueOwn(apiRow(), [credentialRow(KOMODO_KEY)])
    const { options, sent } = sender(
      () => new Response("secreto-de-komodo acme-org")
    )

    const result = await executeApiCall(USER_ID, search, options)

    expect(sent[0]?.headers.get("x-api-key")).toBe("clave-de-komodo")
    expect(sent[0]?.headers.get("x-api-secret")).toBe("secreto-de-komodo")
    expect(new URL(sent[0]?.url ?? "").searchParams.get("org")).toBe("acme-org")
    if (!result.ok) throw new Error(result.message)
    expect(result.value.body).toMatchObject({
      kind: "text",
      text: "[credential:grafana] [credential:grafana]",
    })
    expect(result.value.url).not.toContain("acme-org")
  })

  test("a POST with a read tag is sent on a read-only API", async () => {
    queueOwn(apiRow({ readTags: ["read"] }))
    const { options, sent } = sender()

    const result = await executeApiCall(
      USER_ID,
      { address: "grafana", operation: "listServers", body: {} },
      options
    )

    expect(result.ok).toBe(true)
    expect(sent[0]?.method).toBe("POST")
  })
})

describe("executeApiCall refusals send nothing", () => {
  async function refusal(
    input: ApiCallInput,
    api: OpenApiRow = apiRow(),
    credentials = [credentialRow()]
  ) {
    fakeDb.queue("query.openApi.findFirst", api)
    fakeDb.queue("select", credentials)
    const { options, sent } = sender()
    const result = await executeApiCall(USER_ID, input, options)
    expect(sent).toEqual([])
    expect(fakeDb.calls("update")).toEqual([])
    if (result.ok) throw new Error("the call went through")
    return result.message
  }

  test("an unknown own API", async () => {
    fakeDb.queue("query.openApi.findFirst", undefined)
    const { options, sent } = sender()

    const result = await executeApiCall(USER_ID, search, options)

    expect(result).toEqual({
      ok: false,
      message:
        "No API named grafana is available to you; call apis to list them",
    })
    expect(sent).toEqual([])
  })

  test("a shared address outside the caller's organizations", async () => {
    fakeDb.queue("select", [])
    const { options, sent } = sender()

    const result = await executeApiCall(
      USER_ID,
      { ...search, address: "infra/metricas" },
      options
    )

    expect(result.ok).toBe(false)
    expect(sent).toEqual([])
  })

  test("an unknown operation", async () => {
    expect(await refusal({ ...search, operation: "nada" })).toContain(
      "has no operation nada"
    )
  })

  test("a write without allowWrite", async () => {
    expect(
      await refusal({
        address: "grafana",
        operation: "deleteDashboardByUid",
        path: { uid: "abc" },
      })
    ).toBe("grafana only allows reading methods (GET, HEAD, OPTIONS)")
  })

  test("an untagged write on a read-only API with read tags", async () => {
    expect(
      await refusal(
        {
          address: "grafana",
          operation: "deleteDashboardByUid",
          path: { uid: "abc" },
        },
        apiRow({ readTags: ["read"] })
      )
    ).toBe(
      "grafana only allows reading methods (GET, HEAD, OPTIONS) and operations tagged read"
    )
  })

  test("a header or query parameter a custom key sets", async () => {
    const custom = [credentialRow(KOMODO_KEY)]

    expect(
      await refusal(
        { ...search, headers: { "x-api-secret": "otro" } },
        apiRow(),
        custom
      )
    ).toContain("credential sets the header x-api-secret")
    expect(
      await refusal(
        { ...search, query: { type: "dash-db", org: "otra" } },
        apiRow(),
        custom
      )
    ).toContain("credential sets the query parameter org")
  })

  test("a missing or unknown path parameter", async () => {
    expect(
      await refusal({ address: "grafana", operation: "getDashboardByUid" })
    ).toContain("path parameter uid")
    expect(
      await refusal({
        address: "grafana",
        operation: "getDashboardByUid",
        path: { uid: "a", otro: "b" },
      })
    ).toContain("no path parameter otro")
  })

  test("a missing required query parameter or body, or a body on a GET", async () => {
    expect(
      await refusal({ address: "grafana", operation: "search" })
    ).toContain("query parameter type")
    expect(
      await refusal(
        { address: "grafana", operation: "postDashboard" },
        apiRow({ allowWrite: true })
      )
    ).toContain("needs a request body")
    expect(await refusal({ ...search, body: { a: 1 } })).toBe(
      "A GET takes no body"
    )
  })

  test("a header that steers the request or that the credential sets", async () => {
    expect(await refusal({ ...search, headers: { Host: "x" } })).toContain(
      "host"
    )
    expect(
      await refusal({ ...search, headers: { Authorization: "Bearer otro" } })
    ).toContain("credential sets the header authorization")
  })

  test("an API whose credential can't be decrypted", async () => {
    const credential = credentialRow()
    testEnv.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64")

    expect(await refusal(search, apiRow(), [credential])).toContain(
      "can't be decrypted"
    )
  })
})

describe("shared APIs", () => {
  test("a member calls the owner's API with the owner's credential", async () => {
    const ana = "ana-id"
    fakeDb.queue("select", [
      {
        api: apiRow({ userId: ana, name: "metricas" }),
        organization: { id: "org-infra", name: "Infra", slug: "infra" },
        ownerName: "Ana",
      },
    ])
    fakeDb.queue("select", [credentialRow(undefined, ana)])
    fakeDb.queue("update", [])
    const { options, sent } = sender()

    const result = await executeApiCall(
      USER_ID,
      { ...search, address: "infra/metricas" },
      options
    )

    expect(result.ok).toBe(true)
    expect(sent[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`)
  })
})

describe("requestUpload", () => {
  const upload = { address: "grafana", operation: "postDashboard" }

  beforeEach(clearTickets)

  function queue(api: OpenApiRow) {
    fakeDb.queue("query.openApi.findFirst", api)
    fakeDb.queue("select", [credentialRow()])
  }

  test("issues a ticket bound to the caller, the API and the call, and sends nothing", async () => {
    queue(apiRow({ allowWrite: true }))

    const result = await requestUpload(USER_ID, upload)

    if (!result.ok) throw new Error(result.message)
    expect(result.value).toMatchObject({
      method: "POST",
      expiresInSeconds: 300,
      mediaTypes: ["application/json"],
      fields: [],
    })
    expect(takeTicket(result.value.ticket)).toMatchObject({
      userId: USER_ID,
      apiId: apiRow().id,
      input: upload,
    })
    expect(fakeDb.calls("update")).toEqual([])
  })

  test("a content-type the operation requires comes with the upload", async () => {
    const document = {
      ...DOCUMENT,
      paths: {
        "/files": {
          put: {
            operationId: "putFile",
            parameters: [
              { name: "Content-Type", in: "header", required: true },
            ],
          },
        },
      },
    }
    queue(apiRow({ allowWrite: true, document }))

    const result = await requestUpload(USER_ID, {
      address: "grafana",
      operation: "putFile",
    })

    expect(result.ok).toBe(true)
  })

  test.each([
    ["a read-only API", upload, false, "only allows reading methods"],
    [
      "a reading operation",
      { address: "grafana", operation: "search", query: { type: "a" } },
      true,
      "A GET takes no body",
    ],
    [
      "a content-type header",
      { ...upload, headers: { "Content-Type": "application/pdf" } },
      true,
      "comes with the upload",
    ],
    [
      "the credential's header",
      { ...upload, headers: { Authorization: "Bearer other" } },
      true,
      "credential sets the header",
    ],
    [
      "a missing path parameter",
      { address: "grafana", operation: "deleteDashboardByUid" },
      true,
      "needs the path parameter uid",
    ],
  ])("refuses %s", async (_name, input, allowWrite, message) => {
    queue(apiRow({ allowWrite }))

    const result = await requestUpload(USER_ID, input)

    if (result.ok) throw new Error("a ticket was issued")
    expect(result.message).toContain(message)
  })
})

describe("a call's certificate", () => {
  test.each([
    [true, { rejectUnauthorized: false }, false],
    [false, undefined, undefined],
  ])("with allowSelfSigned %p", async (allowSelfSigned, tls, keepalive) => {
    queueOwn(apiRow({ allowSelfSigned }))
    const seen: unknown[] = []
    const options: SendOptions = {
      fetch: async (_url, init) => {
        seen.push([init.tls, init.keepalive])
        return new Response("[]")
      },
      timeoutMs: 1000,
      maxBodyBytes: 1024,
    }

    await executeApiCall(USER_ID, search, options)

    expect(seen).toEqual([[tls, keepalive]])
  })
})

describe("an oauth2 credential", () => {
  const TOKEN_URL =
    "https://sso.acme.lan/realms/master/protocol/openid-connect/token"
  const CLIENT_SECRET = "secreto-del-client"
  const oauth2: ApiCredentialSecret = {
    kind: "oauth2",
    tokenUrl: TOKEN_URL,
    clientId: "colofon",
    clientSecret: CLIENT_SECRET,
    scope: null,
    clientAuth: "body",
  }

  /**
   * Send options where the token URL grants `token-1`, `token-2`... in turn
   * and the API answers with the next of `api` (the last one repeated).
   */
  function server(...api: ((authorization: string | null) => Response)[]) {
    const sent: Sent[] = []
    let granted = 0
    const options: SendOptions = {
      fetch: async (url, init) => {
        const headers = new Headers(init.headers)
        sent.push({ url, method: init.method ?? "", headers, body: init.body })
        if (url === TOKEN_URL) {
          granted += 1
          return Response.json({
            access_token: `token-${granted}`,
            token_type: "Bearer",
            expires_in: 60,
          })
        }
        const calls = sent.filter((each) => each.url !== TOKEN_URL).length
        const answer = api[Math.min(calls, api.length) - 1]
        if (answer === undefined) throw new Error("no answer")
        return answer(headers.get("authorization"))
      },
      timeoutMs: 1000,
      maxBodyBytes: 1024 * 1024,
    }
    return { options, sent }
  }

  test("asks for the token, calls with it and masks it and the secret in what comes back", async () => {
    queueOwn(apiRow(), [credentialRow(oauth2)])
    const { options, sent } = server(
      (authorization) => new Response(`${authorization} ${CLIENT_SECRET}`)
    )

    const result = await executeApiCall(USER_ID, search, options)

    expect(sent.map((each) => each.url)).toEqual([
      TOKEN_URL,
      "https://grafana.acme.lan/api/search?type=dash-db",
    ])
    expect(sent[1]?.headers.get("authorization")).toBe("Bearer token-1")
    if (!result.ok) throw new Error(result.message)
    expect(result.value.body).toMatchObject({
      text: "Bearer [credential:grafana] [credential:grafana]",
    })
  })

  test("keeps the token for the next call", async () => {
    const { options, sent } = server(() => new Response("[]"))
    queueOwn(apiRow(), [credentialRow(oauth2)])
    await executeApiCall(USER_ID, search, options)
    queueOwn(apiRow(), [credentialRow(oauth2)])
    await executeApiCall(USER_ID, search, options)

    expect(sent.filter((each) => each.url === TOKEN_URL)).toHaveLength(1)
    expect(sent[2]?.headers.get("authorization")).toBe("Bearer token-1")
  })

  test("a 401 asks for a new token and sends the call once more", async () => {
    queueOwn(apiRow(), [credentialRow(oauth2)])
    const { options, sent } = server(
      () => new Response("expired", { status: 401 }),
      () => new Response("[]")
    )

    const result = await executeApiCall(USER_ID, search, options)

    expect(sent.map((each) => each.headers.get("authorization"))).toEqual([
      null,
      "Bearer token-1",
      null,
      "Bearer token-2",
    ])
    if (!result.ok) throw new Error(result.message)
    expect(result.value.status).toBe(200)
  })

  test("a second 401 is the result, with no third try", async () => {
    queueOwn(apiRow(), [credentialRow(oauth2)])
    const { options, sent } = server(() => new Response("no", { status: 401 }))

    const result = await executeApiCall(USER_ID, search, options)

    expect(sent).toHaveLength(4)
    if (!result.ok) throw new Error(result.message)
    expect(result.value.status).toBe(401)
  })

  test("a token refused sends no call and says why without the secret", async () => {
    queueOwn(apiRow(), [credentialRow(oauth2)])
    const sent: string[] = []
    const options: SendOptions = {
      fetch: async (url) => {
        sent.push(url)
        return Response.json(
          { error: "unauthorized_client", error_description: CLIENT_SECRET },
          { status: 401 }
        )
      },
      timeoutMs: 1000,
      maxBodyBytes: 1024,
    }

    const result = await executeApiCall(USER_ID, search, options)

    expect(sent).toEqual([TOKEN_URL])
    expect(result).toEqual({
      ok: false,
      message:
        "grafana's token URL refused the client credentials (401: unauthorized_client - [credential])",
    })
  })

  test("the caller can't send its own Authorization", async () => {
    queueOwn(apiRow(), [credentialRow(oauth2)])
    const { options, sent } = server(() => new Response("[]"))

    const result = await executeApiCall(
      USER_ID,
      { ...search, headers: { Authorization: "Bearer mio" } },
      options
    )

    expect(result).toEqual({
      ok: false,
      message:
        "The API's credential sets the header authorization; don't send it",
    })
    expect(sent).toHaveLength(0)
  })

  test("an upload ticket asks for no token yet", async () => {
    queueOwn(apiRow({ allowWrite: true }), [credentialRow(oauth2)])
    const { sent } = server(() => new Response("[]"))

    const grant = await requestUpload(USER_ID, {
      address: "grafana",
      operation: "postDashboard",
    })

    expect(grant.ok).toBe(true)
    expect(sent).toHaveLength(0)
  })
})

describe("a binary response", () => {
  const PNG = new Uint8Array([137, 80, 78, 71, 0, 255, 254, 10])

  function imageSender(bytes = PNG) {
    return sender(
      () => new Response(bytes, { headers: { "content-type": "image/png" } })
    )
  }

  async function stored(): Promise<string[]> {
    return await readdir(await responsesDirectory())
  }

  test("is kept and offered with a ticket, its path never shown", async () => {
    queueOwn(apiRow())
    const { options, sent } = imageSender()

    const result = await executeApiCall(USER_ID, search, options)

    if (!result.ok) throw new Error(result.message)
    const { body, download } = result.value
    expect(body).toMatchObject({
      kind: "binary",
      contentType: "image/png",
      size: 8,
      kept: { state: "not-kept" },
    })
    if (download?.state !== "ready") throw new Error("no ticket")
    expect(sent).toHaveLength(1)
    expect(download.expiresInSeconds).toBe(300)
    const ticket = takeTicket(download.ticket)
    if (ticket?.kind !== "response") throw new Error("not a response ticket")
    expect(ticket).toMatchObject({ userId: USER_ID, apiId: API_ID })
    const kept = takeResponse(ticket.responseId, USER_ID)
    if (kept === null) throw new Error("not kept")
    expect(kept).toMatchObject({ size: 8, contentType: "image/png" })
    expect(new Uint8Array(await Bun.file(kept.file).arrayBuffer())).toEqual(PNG)
    // A taken response's file is its taker's to remove.
    await rm(kept.file)
  })

  test("a text response has nothing to download", async () => {
    queueOwn(apiRow())
    const { options } = sender()

    const result = await executeApiCall(USER_ID, search, options)

    if (!result.ok) throw new Error(result.message)
    expect(result.value.download).toBeNull()
    expect(await stored()).toEqual([])
  })

  test("one over the limit is described, with no ticket and no file", async () => {
    queueOwn(apiRow())
    const { options } = imageSender()
    const directory = await responsesDirectory()

    const result = await executeApiCall(USER_ID, search, {
      ...options,
      keepBinary: { directory, maxBytes: 4 },
    })

    if (!result.ok) throw new Error(result.message)
    expect(result.value.download).toEqual({
      state: "unavailable",
      reason: "too-large",
    })
    expect(await stored()).toEqual([])
  })

  test("with the store full it is described and its file removed", async () => {
    const directory = await responsesDirectory()
    const file = join(directory, "other")
    await Bun.write(file, "x")
    await addResponse({
      userId: "other-user",
      file,
      size: MAX_STORED_BYTES,
      contentType: "application/zip",
    })
    queueOwn(apiRow())
    const { options } = imageSender()

    const result = await executeApiCall(USER_ID, search, options)

    if (!result.ok) throw new Error(result.message)
    expect(result.value.download).toEqual({
      state: "unavailable",
      reason: "store-full",
    })
    expect(await stored()).toEqual(["other"])
  })

  test("a refused call keeps nothing", async () => {
    queueOwn(apiRow())
    const { options, sent } = imageSender()

    const result = await executeApiCall(
      USER_ID,
      { address: "grafana", operation: "nothing" },
      options
    )

    expect(result.ok).toBe(false)
    expect(sent).toEqual([])
    expect(await stored()).toEqual([])
  })
})
