import { db } from "@nonete/db"
import { type OpenApi, openApi } from "@nonete/db/schema"
import { eq } from "drizzle-orm"
import { createMasker } from "#lib/http/mask"
import { isForbiddenHeader, type Json } from "#lib/http/request"
import {
  DEFAULT_SEND_OPTIONS,
  type ResponseBody,
  type SendableRequest,
  type SendOptions,
  send,
} from "#lib/http/send"
import { asViewer, type Viewer } from "#shared/api-keys/request"
import { type Outcome, outcomeOf } from "#shared/procedures/outcome"
import {
  credentialApplication,
  tokenFailureText,
} from "#v1/openapi/credential/oauth2"
import {
  type ApiCredentialSecret,
  type CredentialApplication,
  type CredentialTargets,
  decryptApiCredential,
  targetsOf,
} from "#v1/openapi/credential/secret"
import {
  countsAsReading,
  describeOperation,
  filterOperations,
  findOperation,
  type MultipartField,
  multipartFields,
  type Operation,
  type OperationFilter,
  operationsOf,
  READING_METHODS,
  requestMediaTypes,
} from "#v1/openapi/document/operations"
import { effectiveBaseUrl } from "#v1/openapi/document/read"
import {
  addResponse,
  discardFile,
  MAX_RESPONSE_BYTES,
  responsesDirectory,
} from "#v1/openapi/mcp/responses"
import {
  issueTicket,
  TICKET_TTL_MS,
  type UploadInput,
  type UploadSaveInput,
} from "#v1/openapi/mcp/tickets"
import {
  assertOpenApiEnabled,
  type ResolvedApi,
  resolveApi,
  usableApiById,
} from "#v1/openapi/store/access"
import {
  deleteApiByName,
  documentOfApi,
  ownedApiByName,
  type SaveApiInput,
  saveApiByName,
} from "#v1/openapi/store/apis"

// The MCP's API tools, bound to the caller: resolve the API the agent names
// (their own, or `<organization>/<api>` shared with them), read its
// operations from the stored document, call one, and save or delete one of
// the caller's own (`store/apis.ts`, the procedures' own code), key included: the
// procedures that write APIs need a browser session, these are where an API
// key may. A call is built on the
// API's base URL, so the agent can't send the credential anywhere else, is
// checked against the operation before anything leaves, and is sent and
// masked as `request` does. The credential exists decrypted only inside a
// call; an `oauth2` one asks for its access token only when the call is
// sent, and once more when the API answers 401. What is too big for a tool call (a file to send, a document to save
// or read back) goes in two steps: a ticket here, then `/mcp/upload`
// (`v1/mcp/endpoints/upload.ts`).

/** The largest written document `api_document` answers inline, in bytes. */
export const MAX_INLINE_DOCUMENT = 100 * 1024

type Scalar = string | number | boolean

export type ApiCallInput = {
  address: string
  operation: string
  path?: Record<string, string | number>
  query?: Record<string, Scalar | Scalar[]>
  headers?: Record<string, string>
  body?: Json
  contentType?: string
}

/** What an agent can do with a binary body it can't be shown. */
export type ResponseDownload =
  | { state: "ready"; ticket: string; expiresInSeconds: number }
  | { state: "unavailable"; reason: "too-large" | "incomplete" | "store-full" }

/** The response as the agent sees it, the credential masked. */
export type ApiCallResponse = {
  method: string
  url: string
  status: number
  statusText: string
  headers: [string, string][]
  body: ResponseBody
  /** Only for a binary body of a call that kept it, or tried to. */
  download: ResponseDownload | null
}

export type ApiOperationsResult = {
  /**
   * Every operation matching the filter, with whether the API lets it be
   * called (it allows writing, or the operation counts as reading); the
   * tool shows the first ones.
   */
  operations: (Operation & { callable: boolean })[]
  total: number
}

/** Why a read-only API refuses an operation that doesn't count as reading. */
function readOnlyRefusal(address: string, readTags: readonly string[]) {
  const methods = `${address} only allows reading methods (GET, HEAD, OPTIONS)`
  if (readTags.length === 0) return methods
  return `${methods} and operations tagged ${readTags.join(", ")}`
}

function refused<T>(message: string): Outcome<T> {
  return { ok: false, message }
}

function unknownApi(address: string): string {
  return `No API named ${address} is available to you; call apis to list them`
}

function unreadableReason(address: string): string {
  return `${address}'s credential can't be decrypted: its owner must save it again on /me/apis`
}

async function resolved(
  viewer: Viewer | string,
  address: string
): Promise<Outcome<ResolvedApi>> {
  const found = await resolveApi(viewer, address)
  if (found === null) return refused(unknownApi(address))
  return { ok: true, value: found }
}

function operationOf(api: OpenApi, address: string, id: string) {
  const operation = findOperation(operationsOf(api.document), id)
  if (operation !== undefined) return { ok: true as const, value: operation }
  return refused<Operation>(
    `${address} has no operation ${id}; look it up with api_operations`
  )
}

/** The `{name}` segments of an operation's path. */
function pathParameterNames(path: string): string[] {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1] ?? "")
}

/** Why the call's parameters don't fit the operation, or `null`. */
function parameterProblem(
  operation: Operation,
  input: ApiCallInput
): string | null {
  const names = pathParameterNames(operation.path)
  const given = input.path ?? {}
  for (const name of names) {
    if (given[name] === undefined) {
      return `${operation.id} needs the path parameter ${name}`
    }
  }
  for (const name of Object.keys(given)) {
    if (!names.includes(name)) {
      return `${operation.path} has no path parameter ${name}`
    }
  }
  const query = input.query ?? {}
  const headers = Object.keys(input.headers ?? {}).map((name) =>
    name.toLowerCase()
  )
  for (const parameter of operation.parameters) {
    if (!parameter.required) continue
    if (parameter.in === "query" && query[parameter.name] === undefined) {
      return `${operation.id} needs the query parameter ${parameter.name}`
    }
    if (
      parameter.in === "header" &&
      !headers.includes(parameter.name.toLowerCase())
    ) {
      return `${operation.id} needs the header ${parameter.name}`
    }
  }
  return null
}

function bodyProblem(operation: Operation, input: ApiCallInput): string | null {
  const hasBody = input.body !== undefined
  if (hasBody && READING_METHODS.includes(operation.method)) {
    return `A ${operation.method} takes no body`
  }
  if (!hasBody && operation.requestBody?.required === true) {
    return `${operation.id} needs a request body`
  }
  return null
}

function headerProblem(
  input: ApiCallInput,
  credential: CredentialTargets | null
): string | null {
  for (const name of Object.keys(input.headers ?? {})) {
    if (isForbiddenHeader(name)) {
      return `The header ${name.toLowerCase()} can't be sent`
    }
    const lower = name.toLowerCase()
    if (credential?.headers.includes(lower)) {
      return `The API's credential sets the header ${lower}; don't send it`
    }
  }
  for (const name of credential?.query ?? []) {
    if (input.query?.[name] !== undefined) {
      return `The API's credential sets the query parameter ${name}; don't send it`
    }
  }
  return null
}

/** The first reason the call can't be sent as written, or `null`. */
function callProblem(
  operation: Operation,
  input: ApiCallInput,
  credential: CredentialTargets | null
): string | null {
  const parameters = parameterProblem(operation, input)
  if (parameters !== null) return parameters
  const body = bodyProblem(operation, input)
  if (body !== null) return body
  return headerProblem(input, credential)
}

/** The operation as an upload satisfies it: with its content-type given. */
function withoutContentType(operation: Operation): Operation {
  const parameters = operation.parameters.filter(
    (each) => each.in !== "header" || each.name.toLowerCase() !== "content-type"
  )
  return { ...operation, parameters }
}

/** `callProblem` for a call whose body comes later, with its content type. */
export function uploadProblem(
  operation: Operation,
  input: UploadInput,
  credential: CredentialTargets | null
): string | null {
  if (READING_METHODS.includes(operation.method)) {
    return `A ${operation.method} takes no body`
  }
  const names = Object.keys(input.headers ?? {})
  if (names.some((name) => name.toLowerCase() === "content-type")) {
    return "The content-type comes with the upload; don't send it in headers"
  }
  const parameters = parameterProblem(withoutContentType(operation), input)
  if (parameters !== null) return parameters
  return headerProblem(input, credential)
}

/** The base URL's path with the operation's path after it, filled in. */
export function callUrl(
  baseUrl: string,
  operation: Operation,
  input: ApiCallInput
): URL {
  const base = new URL(baseUrl)
  const given = input.path ?? {}
  const path = operation.path.replace(/\{([^}]+)\}/g, (_whole, name: string) =>
    encodeURIComponent(String(given[name]))
  )
  base.pathname = `${base.pathname.replace(/\/+$/, "")}${path}`
  for (const [name, value] of Object.entries(input.query ?? {})) {
    const values = Array.isArray(value) ? value : [value]
    for (const each of values) base.searchParams.append(name, String(each))
  }
  return base
}

function isFlatForm(value: Json): value is Record<string, Scalar> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }
  return Object.values(value).every(
    (each) =>
      typeof each === "string" ||
      typeof each === "number" ||
      typeof each === "boolean"
  )
}

const FORM = "application/x-www-form-urlencoded"

/** The body as sent and the content type it goes with, if any. */
export function encodedBody(
  operation: Operation,
  input: ApiCallInput
): { body: string | undefined; contentType: string | null } {
  const body = input.body
  if (body === undefined) return { body: undefined, contentType: null }
  if (typeof body === "string") {
    if (input.contentType !== undefined) {
      return { body, contentType: input.contentType }
    }
    const declared = requestMediaTypes(operation)
    if (declared.length === 1) return { body, contentType: declared[0] ?? null }
    return { body, contentType: null }
  }
  if (input.contentType === FORM && isFlatForm(body)) {
    const form = new URLSearchParams()
    for (const [name, value] of Object.entries(body)) {
      form.append(name, String(value))
    }
    return { body: form.toString(), contentType: FORM }
  }
  if (input.contentType !== undefined) {
    return { body: JSON.stringify(body), contentType: input.contentType }
  }
  return { body: JSON.stringify(body), contentType: "application/json" }
}

function maskBody(body: ResponseBody, mask: (text: string) => string) {
  if (body.kind !== "text") return body
  return { ...body, text: mask(body.text) }
}

/** The credential `api` is called with, or why it can't be. */
function credentialOf(
  target: ResolvedApi
): Outcome<{ secret: ApiCredentialSecret | null }> {
  if (target.credential === null) return { ok: true, value: { secret: null } }
  const secret = decryptApiCredential(target.credential)
  if (secret === null) return refused(unreadableReason(target.address))
  return { ok: true, value: { secret } }
}

/** Where the credential goes, or `null` without one. */
function targetsOrNull(
  secret: ApiCredentialSecret | null
): CredentialTargets | null {
  if (secret === null) return null
  return targetsOf(secret)
}

async function recordUse(api: OpenApi): Promise<void> {
  // By id alone: a member's call is a use of the owner's API too.
  await db
    .update(openApi)
    .set({ lastUsedAt: new Date() })
    .where(eq(openApi.id, api.id))
}

/** An operation the caller may call, with where and as what it goes. */
export type PreparedCall = {
  api: OpenApi
  operation: Operation
  /** The credential, decrypted; an `oauth2` one has no token yet. */
  secret: ApiCredentialSecret | null
  /** The base URL with the operation's path and the call's parameters. */
  url: URL
}

/**
 * Everything a call is checked for before its body: the API is the caller's
 * to use, has the operation, lets it be called and takes these parameters.
 */
export async function preparedCall(
  viewer: Viewer | string,
  input: ApiCallInput,
  problemOf: typeof callProblem = callProblem
): Promise<Outcome<PreparedCall>> {
  const target = await resolved(viewer, input.address)
  if (!target.ok) return target
  const { api, address } = target.value
  const credential = credentialOf(target.value)
  if (!credential.ok) return credential
  const { secret } = credential.value
  const found = operationOf(api, address, input.operation)
  if (!found.ok) return found
  const operation = found.value
  if (!countsAsReading(operation, api.readTags) && !api.allowWrite) {
    return refused(readOnlyRefusal(address, api.readTags))
  }
  const problem = problemOf(operation, input, targetsOrNull(secret))
  if (problem !== null) return refused(problem)
  const baseUrl = effectiveBaseUrl(api)
  if (baseUrl === null) return refused(`${address} has no base URL`)
  const url = callUrl(baseUrl, operation, input)
  return { ok: true, value: { api, operation, secret, url } }
}

/** How the call's credential goes in now, or why it can't. */
async function applicationNow(
  { api, secret }: PreparedCall,
  options: SendOptions,
  fresh: boolean
): Promise<Outcome<CredentialApplication | null>> {
  if (secret === null) return { ok: true, value: null }
  const applied = await credentialApplication(
    secret,
    api.name,
    { fetch: options.fetch, unverified: api.allowSelfSigned },
    fresh
  )
  if (!applied.ok) return refused(tokenFailureText(applied.failure, api.name))
  return { ok: true, value: applied.application }
}

/** `url` with the credential's query parameters set. */
function credentialUrl(
  url: URL,
  application: CredentialApplication | null
): URL {
  const target = new URL(url)
  for (const entry of application?.query ?? []) {
    target.searchParams.set(entry.name, entry.value)
  }
  return target
}

/** `headers` with the credential's headers set, as a copy. */
function credentialHeaders(
  headers: Headers,
  application: CredentialApplication | null
): Headers {
  const withCredential = new Headers(headers)
  for (const entry of application?.headers ?? []) {
    withCredential.set(entry.name, entry.value)
  }
  return withCredential
}

/** Sends the call once with `application`. */
function sendOnce(
  call: PreparedCall,
  application: CredentialApplication | null,
  headers: Headers,
  body: SendableRequest["body"],
  options: SendOptions
) {
  return send(
    {
      method: call.operation.method,
      url: credentialUrl(call.url, application).toString(),
      headers: credentialHeaders(headers, application),
      body,
      unverified: call.api.allowSelfSigned,
    },
    options
  )
}

/**
 * Adds the credential to `headers`, sends the prepared call with `body`,
 * records the API's use and masks what comes back. An `oauth2` credential's
 * token refused with a 401 is asked for again, and the call sent once more.
 */
export async function sendPreparedCall(
  call: PreparedCall,
  headers: Headers,
  body: SendableRequest["body"],
  options: SendOptions
): Promise<Outcome<ApiCallResponse>> {
  const { api, operation } = call
  const first = await applicationNow(call, options, false)
  if (!first.ok) return first
  const masked = [...(first.value?.masked ?? [])]
  let sent = await sendOnce(call, first.value, headers, body, options)
  if (
    sent.ok &&
    sent.response.status === 401 &&
    call.secret?.kind === "oauth2"
  ) {
    const again = await applicationNow(call, options, true)
    if (!again.ok) return again
    masked.push(...(again.value?.masked ?? []))
    await discardKept(sent.response.body)
    sent = await sendOnce(call, again.value, headers, body, options)
  }
  const mask = createMasker(masked, "credential")
  await recordUse(api)
  if (!sent.ok) return refused(mask(sent.failure))
  const { response } = sent
  const target = credentialUrl(call.url, first.value)
  return {
    ok: true,
    value: {
      method: operation.method,
      url: mask(target.toString()),
      status: response.status,
      statusText: mask(response.statusText),
      headers: response.headers.map(([name, value]) => [name, mask(value)]),
      body: maskBody(response.body, mask),
      download: null,
    },
  }
}

/** Removes the file `body` was kept in, if it was. */
async function discardKept(body: ResponseBody): Promise<void> {
  if (body.kind !== "binary" || body.kept.state !== "stored") return
  await discardFile(body.kept.file)
}

/** `options` that keep a binary body, unless they already say what to do. */
async function keepingBinary(options: SendOptions): Promise<SendOptions> {
  if (options.keepBinary !== undefined) return options
  const directory = await responsesDirectory()
  return { ...options, keepBinary: { directory, maxBytes: MAX_RESPONSE_BYTES } }
}

/**
 * `response`, with a ticket to download its binary body when `send` kept it.
 * The file's path never leaves here: the ticket stands for it.
 */
async function withDownload(
  userId: string,
  apiId: string,
  response: ApiCallResponse
): Promise<ApiCallResponse> {
  const { body } = response
  if (body.kind !== "binary" || body.kept.state === "not-kept") return response
  const { kept } = body
  const described = { ...body, kept: { state: "not-kept" as const } }
  if (kept.state !== "stored") {
    return {
      ...response,
      body: described,
      download: { state: "unavailable", reason: kept.state },
    }
  }
  const added = await addResponse({
    userId,
    file: kept.file,
    size: body.size,
    contentType: body.contentType,
  })
  if (!added.ok) {
    return {
      ...response,
      body: described,
      download: { state: "unavailable", reason: added.reason },
    }
  }
  const ticket = issueTicket({
    kind: "response",
    userId,
    apiId,
    responseId: added.id,
  })
  return {
    ...response,
    body: described,
    download: {
      state: "ready",
      ticket,
      expiresInSeconds: added.expiresInMs / 1000,
    },
  }
}

/** Checks, builds, sends and masks one call of `userId`'s. */
export async function executeApiCall(
  viewer: Viewer | string,
  input: ApiCallInput,
  options: SendOptions = DEFAULT_SEND_OPTIONS
): Promise<Outcome<ApiCallResponse>> {
  const prepared = await preparedCall(viewer, input)
  if (!prepared.ok) return prepared
  const headers = new Headers(input.headers)
  const encoded = encodedBody(prepared.value.operation, input)
  if (encoded.contentType !== null && !headers.has("content-type")) {
    headers.set("content-type", encoded.contentType)
  }
  const sent = await sendPreparedCall(
    prepared.value,
    headers,
    encoded.body,
    await keepingBinary(options)
  )
  if (!sent.ok) return sent
  const { userId } = asViewer(viewer)
  const value = await withDownload(userId, prepared.value.api.id, sent.value)
  return { ok: true, value }
}

/** What a ticket lets an upload send. */
export type UploadGrant = {
  ticket: string
  expiresInSeconds: number
  method: Operation["method"]
  /** The request media types the operation declares. */
  mediaTypes: string[]
  fields: MultipartField[]
}

/** Checks a call without its body and issues the ticket to upload it. */
export async function requestUpload(
  viewer: Viewer | string,
  input: UploadInput
): Promise<Outcome<UploadGrant>> {
  const { userId } = asViewer(viewer)
  const prepared = await preparedCall(viewer, input, uploadProblem)
  if (!prepared.ok) return prepared
  const { api, operation } = prepared.value
  return {
    ok: true,
    value: {
      ticket: issueTicket({ kind: "call", userId, apiId: api.id, input }),
      expiresInSeconds: TICKET_TTL_MS / 1000,
      method: operation.method,
      mediaTypes: requestMediaTypes(operation),
      fields: multipartFields(api.document, operation),
    },
  }
}

/** The operations of the API `address` names that match `filter`. */
export async function apiOperations(
  viewer: Viewer | string,
  address: string,
  filter: OperationFilter
): Promise<Outcome<ApiOperationsResult>> {
  const target = await resolved(viewer, address)
  if (!target.ok) return target
  const { api } = target.value
  const matching = filterOperations(operationsOf(api.document), filter).map(
    (operation) => ({
      ...operation,
      callable: api.allowWrite || countsAsReading(operation, api.readTags),
    })
  )
  return { ok: true, value: { operations: matching, total: matching.length } }
}

/** One operation of the API `address` names, its schemas rendered. */
export async function apiOperation(
  viewer: Viewer | string,
  address: string,
  id: string
): Promise<Outcome<ReturnType<typeof describeOperation>>> {
  const target = await resolved(viewer, address)
  if (!target.ok) return target
  const found = operationOf(target.value.api, address, id)
  if (!found.ok) return found
  return {
    ok: true,
    value: describeOperation(target.value.api.document, found.value),
  }
}

export type SavedApi = Awaited<ReturnType<typeof saveApiByName>>

/** Creates or updates `userId`'s API by name, refusals as messages. */
export function saveApi(
  userId: string,
  input: SaveApiInput
): Promise<Outcome<SavedApi>> {
  return outcomeOf(() => {
    assertOpenApiEnabled()
    return saveApiByName(userId, input)
  })
}

export type DocumentTicket = { ticket: string; expiresInSeconds: number }

/** A ticket to send the document `input`'s API is saved with. */
export function requestDocumentSave(
  userId: string,
  input: UploadSaveInput
): Promise<Outcome<DocumentTicket>> {
  return outcomeOf(async () => {
    assertOpenApiEnabled()
    return {
      ticket: issueTicket({ kind: "save", userId, input }),
      expiresInSeconds: TICKET_TTL_MS / 1000,
    }
  })
}

/** A written document: its text, or a ticket to download a large one. */
export type StoredDocument =
  | { kind: "text"; text: string }
  | ({ kind: "download" } & DocumentTicket)

export async function apiDocument(
  userId: string,
  name: string
): Promise<Outcome<StoredDocument>> {
  const found = await outcomeOf(async () => {
    assertOpenApiEnabled()
    return await ownedApiByName(userId, name)
  })
  if (!found.ok) return found
  const { id, specUrl } = found.value
  if (specUrl !== null) {
    return refused(
      `${name}'s document is downloaded from ${specUrl}: there is no written one here`
    )
  }
  const written = await writtenText(userId, id)
  if (!written.ok) return written
  const { text } = written.value
  if (Buffer.byteLength(text) <= MAX_INLINE_DOCUMENT) {
    return { ok: true, value: { kind: "text", text } }
  }
  return {
    ok: true,
    value: {
      kind: "download",
      ticket: issueTicket({ kind: "download", userId, apiId: id }),
      expiresInSeconds: TICKET_TTL_MS / 1000,
    },
  }
}

/** The written text of an API of `userId`'s, or why it can't be had. */
export function writtenText(
  userId: string,
  apiId: string
): Promise<Outcome<{ text: string }>> {
  return outcomeOf(async () => {
    assertOpenApiEnabled()
    return await documentOfApi(userId, apiId)
  })
}

/** Whether `userId` can still use the API `apiId`, or why not. */
export async function apiStillUsable(
  userId: string,
  apiId: string
): Promise<Outcome<null>> {
  const found = await outcomeOf(async () => {
    assertOpenApiEnabled()
    return await usableApiById(userId, apiId)
  })
  if (!found.ok) return found
  if (found.value === null) {
    return refused("The API is no longer available to you")
  }
  return { ok: true, value: null }
}

/** The API tools' access, bound to one caller. */
export type OpenApiExecutor = {
  operations: (
    address: string,
    filter: OperationFilter
  ) => Promise<Outcome<ApiOperationsResult>>
  operation: (
    address: string,
    id: string
  ) => Promise<Outcome<ReturnType<typeof describeOperation>>>
  call: (input: ApiCallInput) => Promise<Outcome<ApiCallResponse>>
  /** A single-use ticket to send a call's body to `/mcp/upload`. */
  upload: (input: UploadInput) => Promise<Outcome<UploadGrant>>
  /** Creates or updates one of the caller's APIs by name. */
  save: (input: SaveApiInput) => Promise<Outcome<SavedApi>>
  /** A single-use ticket to send the document an API is saved with. */
  saveByUpload: (input: UploadSaveInput) => Promise<Outcome<DocumentTicket>>
  /** The written document of one of the caller's APIs. */
  document: (name: string) => Promise<Outcome<StoredDocument>>
  /** Deletes one of the caller's APIs by name. */
  remove: (name: string) => Promise<Outcome<{ id: string }>>
}

/**
 * The API tools' executor for `viewerOrUserId`: the calls reach what the
 * viewer reaches, the saves and deletes act on the user's own APIs. A bare
 * user id reads with no key.
 */
export function createOpenApiExecutor(
  viewerOrUserId: Viewer | string
): OpenApiExecutor {
  const viewer = asViewer(viewerOrUserId)
  const { userId } = viewer
  return {
    operations: (address, filter) => apiOperations(viewer, address, filter),
    operation: (address, id) => apiOperation(viewer, address, id),
    call: (input) => executeApiCall(viewer, input),
    upload: (input) => requestUpload(viewer, input),
    save: (input) => saveApi(userId, input),
    saveByUpload: (input) => requestDocumentSave(userId, input),
    document: (name) => apiDocument(userId, name),
    remove: (name) =>
      outcomeOf(() => {
        assertOpenApiEnabled()
        return deleteApiByName(userId, name)
      }),
  }
}
