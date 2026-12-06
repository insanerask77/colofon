import { mkdtemp, open, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { child } from "@nonete/logger"
import { DEFAULT_SEND_OPTIONS, type SendOptions } from "#lib/http/send"
import { callResponseText, savedText } from "#v1/mcp/tools/openapi"
import { requestMediaTypes } from "#v1/openapi/document/operations"
import { MAX_DOCUMENT_BYTES } from "#v1/openapi/input"
import {
  apiStillUsable,
  type PreparedCall,
  preparedCall,
  saveApi,
  sendPreparedCall,
  uploadProblem,
  writtenText,
} from "#v1/openapi/mcp/executor"
import {
  discardFile,
  streamAndDiscard,
  takeResponse,
} from "#v1/openapi/mcp/responses"
import { takeTicket, type UploadTicket } from "#v1/openapi/mcp/tickets"

// `/mcp/upload`: the second step of `api_upload`, of an `api_save` whose
// document is a file, and of an `api_document` too large for its text. The
// ticket header is the whole authentication; it is a header, not part of the
// URL, so no log holds it. A body is spooled to a temporary file, so the
// size limit applies before anything is done with it. A call's is forwarded
// byte for byte with its content type, checked again; a document is saved as
// `api_save` saves it; a download ticket answers its `GET` with the text; a
// response ticket answers its `GET` with the bytes of a call's binary body.

export const UPLOAD_TICKET_HEADER = "x-upload-ticket"

export type UploadOptions = {
  send: SendOptions
  maxBytes: number
}

export const DEFAULT_UPLOAD_OPTIONS: UploadOptions = {
  // Under the 255 s the backend's route lets the connection sit idle.
  send: { ...DEFAULT_SEND_OPTIONS, timeoutMs: 4 * 60 * 1000 },
  maxBytes: 100 * 1024 * 1024,
}

const uploadLogger = child({ module: "api-upload" })

function answer(status: number, text: string): Response {
  return new Response(`${text}\n`, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  })
}

/** A media type without its parameters, lowercased. */
function essence(mediaType: string): string {
  const [type] = mediaType.split(";")
  if (type === undefined) return ""
  return type.trim().toLowerCase()
}

function matches(declared: string, given: string): boolean {
  if (declared === "*/*" || declared === given) return true
  if (!declared.endsWith("/*")) return false
  return given.startsWith(declared.slice(0, -1))
}

/** Whether an operation declaring `declared` takes a body of `contentType`. */
export function acceptsMediaType(
  declared: string[],
  contentType: string
): boolean {
  if (declared.length === 0) return true
  const given = essence(contentType)
  return declared.some((each) => matches(essence(each), given))
}

function tooLarge(maxBytes: number): Response {
  const megabytes = Math.round(maxBytes / (1024 * 1024))
  return answer(413, `The body is over ${megabytes} MB`)
}

/** The bytes written to `path`, or `null` when over `maxBytes`. */
async function spool(
  stream: ReadableStream<Uint8Array>,
  path: string,
  maxBytes: number
): Promise<number | null> {
  const file = await open(path, "w", 0o600)
  let size = 0
  try {
    for await (const chunk of stream) {
      size += chunk.length
      if (size > maxBytes) return null
      await file.writeFile(chunk)
    }
    return size
  } finally {
    await file.close()
  }
}

type CallTicket = Extract<UploadTicket, { kind: "call" }>
type SaveTicket = Extract<UploadTicket, { kind: "save" }>
type DownloadTicket = Extract<UploadTicket, { kind: "download" }>
type ResponseTicket = Extract<UploadTicket, { kind: "response" }>

type Upload = {
  ticket: CallTicket
  call: PreparedCall
  body: ReadableStream<Uint8Array>
  contentType: string
}

/** Spools the body, sends it and answers with the API's response. */
async function forward(
  upload: Upload,
  path: string,
  options: UploadOptions
): Promise<Response> {
  const size = await spool(upload.body, path, options.maxBytes)
  if (size === null) return tooLarge(options.maxBytes)
  if (size === 0) return answer(400, "The body is empty")

  const headers = new Headers(upload.ticket.input.headers)
  headers.set("content-type", upload.contentType)
  const sent = await sendPreparedCall(
    upload.call,
    headers,
    Bun.file(path),
    options.send
  )
  const { userId, input } = upload.ticket
  const fields = {
    userId,
    api: input.address,
    operation: input.operation,
    bytes: size,
  }
  if (!sent.ok) {
    uploadLogger.warn(fields, "upload failed to reach the API")
    return answer(502, sent.message)
  }
  uploadLogger.info({ ...fields, status: sent.value.status }, "upload sent")
  return answer(200, callResponseText(sent.value))
}

const METHODS = ["GET", "POST", "PUT"]

/** The ticket `request` carries, spent, or why it is refused. */
function ticketOf(request: Request): UploadTicket | Response {
  if (!METHODS.includes(request.method)) {
    return answer(405, "Upload with POST or PUT")
  }
  const value = request.headers.get(UPLOAD_TICKET_HEADER)
  const ticket = value === null ? null : takeTicket(value)
  if (ticket !== null) return ticket
  return answer(
    401,
    `No valid ticket in ${UPLOAD_TICKET_HEADER}: a ticket works once and for a few minutes. Ask for another with the tool that gave it`
  )
}

/** `run` with a temporary path that is removed afterwards. */
async function withSpoolPath<T>(run: (path: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "colofon-upload-"))
  try {
    return await run(join(directory, "body"))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function serveCall(
  request: Request,
  ticket: CallTicket,
  options: UploadOptions
): Promise<Response> {
  const contentType = request.headers.get("content-type")
  const { body } = request
  if (body === null || contentType === null) {
    return answer(400, "Send a body with its content-type")
  }
  if (Number(request.headers.get("content-length")) > options.maxBytes) {
    return tooLarge(options.maxBytes)
  }

  // Again: the share, writing, the read tags or the key may have changed.
  const prepared = await preparedCall(
    ticket.userId,
    ticket.input,
    uploadProblem
  )
  if (!prepared.ok) return answer(403, prepared.message)
  const call = prepared.value
  if (call.api.id !== ticket.apiId) {
    return answer(403, `${ticket.input.address} is no longer the same API`)
  }
  const declared = requestMediaTypes(call.operation)
  if (!acceptsMediaType(declared, contentType)) {
    return answer(
      415,
      `${call.operation.id} takes ${declared.join(", ")}, not ${essence(contentType)}`
    )
  }

  return await withSpoolPath((path) =>
    forward({ ticket, call, body, contentType }, path, options)
  )
}

/** Saves the API a save ticket describes with the received document. */
async function serveSave(
  request: Request,
  ticket: SaveTicket
): Promise<Response> {
  const { body } = request
  if (body === null) return answer(400, "The body is empty")
  if (Number(request.headers.get("content-length")) > MAX_DOCUMENT_BYTES) {
    return tooLarge(MAX_DOCUMENT_BYTES)
  }
  return await withSpoolPath(async (path) => {
    const size = await spool(body, path, MAX_DOCUMENT_BYTES)
    if (size === null) return tooLarge(MAX_DOCUMENT_BYTES)
    if (size === 0) return answer(400, "The body is empty")
    const document = await readFile(path, "utf8")
    const { userId, input } = ticket
    const saved = await saveApi(userId, { ...input, document })
    if (!saved.ok) return answer(422, saved.message)
    uploadLogger.info(
      { userId, api: input.name, bytes: size },
      "document saved"
    )
    return answer(200, savedText(saved.value))
  })
}

/** The written document, byte for byte. */
async function serveDownload(ticket: DownloadTicket): Promise<Response> {
  const found = await writtenText(ticket.userId, ticket.apiId)
  if (!found.ok) return answer(403, found.message)
  return new Response(found.value.text, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    },
  })
}

/**
 * The bytes of a call's binary response, as a download nothing renders. The
 * response is spent whatever happens next; the API is checked again, since
 * its share may have gone since the call.
 */
async function serveResponse(ticket: ResponseTicket): Promise<Response> {
  const kept = takeResponse(ticket.responseId, ticket.userId)
  if (kept === null) {
    return answer(
      401,
      "The response is no longer kept: it was downloaded, it expired or a newer one replaced it. Call the operation again"
    )
  }
  const usable = await apiStillUsable(ticket.userId, ticket.apiId)
  if (!usable.ok) {
    await discardFile(kept.file)
    return answer(403, usable.message)
  }
  uploadLogger.info(
    { userId: ticket.userId, apiId: ticket.apiId, bytes: kept.size },
    "response downloaded"
  )
  const contentType = kept.contentType
  return new Response(streamAndDiscard(kept.file), {
    headers: {
      "content-type":
        contentType === "" ? "application/octet-stream" : contentType,
      "content-length": String(kept.size),
      "content-disposition": "attachment",
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  })
}

export async function serveUpload(
  request: Request,
  options: UploadOptions = DEFAULT_UPLOAD_OPTIONS
): Promise<Response> {
  const ticket = ticketOf(request)
  if (ticket instanceof Response) return ticket
  const downloads = request.method === "GET"
  if (ticket.kind === "download") {
    if (!downloads) return answer(405, "Download with GET")
    return await serveDownload(ticket)
  }
  if (ticket.kind === "response") {
    if (!downloads) return answer(405, "Download with GET")
    return await serveResponse(ticket)
  }
  if (downloads) return answer(405, "Upload with POST or PUT")
  if (ticket.kind === "save") return await serveSave(request, ticket)
  return await serveCall(request, ticket, options)
}
