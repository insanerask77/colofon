import { mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { TICKET_TTL_MS } from "#v1/openapi/mcp/tickets"

// The binary responses of `api_call` kept for download (`/mcp/upload`): each
// one a file of its own in a folder of the platform's, written by `send`,
// and a record here with who it is for. Everything is bounded: a size per
// response (the one `send` is given), a few per user and a total, and a
// response lives as long as its ticket. Records are in memory and files are
// never found by a name from a request, so the ticket's response id is the
// only way to one.

/** The most a response may weigh to be kept, which `send` is told to enforce. */
export const MAX_RESPONSE_BYTES = 100 * 1024 * 1024

/** How many a user may hold; one more drops the oldest. */
export const MAX_PENDING_RESPONSES = 5

/** The most all users' kept responses may weigh together. */
export const MAX_STORED_BYTES = 1024 * 1024 * 1024

export type StoredResponse = {
  id: string
  userId: string
  file: string
  size: number
  contentType: string
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
}

// On `globalThis` so they survive `bun --hot` reloads.
declare global {
  var __colofonStoredResponses: Map<string, StoredResponse> | undefined
  var __colofonResponsesDirectory: Promise<string> | undefined
  var __colofonResponsesRoot: string | undefined
}

function records(): Map<string, StoredResponse> {
  if (globalThis.__colofonStoredResponses === undefined) {
    globalThis.__colofonStoredResponses = new Map()
  }
  return globalThis.__colofonStoredResponses
}

function root(): string {
  if (globalThis.__colofonResponsesRoot === undefined) {
    return join(tmpdir(), "colofon-responses")
  }
  return globalThis.__colofonResponsesRoot
}

/** Points the store at another folder; only tests do. */
export function useResponsesDirectory(directory: string | undefined): void {
  globalThis.__colofonResponsesRoot = directory
  globalThis.__colofonResponsesDirectory = undefined
}

async function emptied(directory: string): Promise<string> {
  await rm(directory, { recursive: true, force: true })
  await mkdir(directory, { recursive: true })
  return directory
}

/**
 * The folder responses are written to. The first time it is asked for after
 * a start it is emptied: whatever is there belongs to a record that was lost
 * with the last process.
 */
export function responsesDirectory(): Promise<string> {
  if (globalThis.__colofonResponsesDirectory === undefined) {
    globalThis.__colofonResponsesDirectory = emptied(root())
  }
  return globalThis.__colofonResponsesDirectory
}

function forget(response: StoredResponse): void {
  clearTimeout(response.timer)
  records().delete(response.id)
}

/** Removes `file`; one already gone is no error. */
export async function discardFile(file: string): Promise<void> {
  await rm(file, { force: true })
}

async function drop(response: StoredResponse): Promise<void> {
  forget(response)
  await discardFile(response.file)
}

function storedBytes(): number {
  let total = 0
  for (const response of records().values()) total += response.size
  return total
}

/** The oldest of `userId`'s responses, or `null` without any. */
function oldestOf(userId: string): StoredResponse | null {
  let oldest: StoredResponse | null = null
  for (const response of records().values()) {
    if (response.userId !== userId) continue
    if (oldest === null || response.expiresAt < oldest.expiresAt) {
      oldest = response
    }
  }
  return oldest
}

function countOf(userId: string): number {
  let count = 0
  for (const response of records().values()) {
    if (response.userId === userId) count += 1
  }
  return count
}

export type KeptResponse = {
  userId: string
  /** The file `send` wrote, inside `responsesDirectory()`. */
  file: string
  size: number
  contentType: string
}

export type AddedResponse =
  | { ok: true; id: string; expiresInMs: number }
  | { ok: false; reason: "store-full" }

/**
 * Keeps a written file for `userId`, dropping their oldest past the limit.
 * With all users' responses at the total limit the file is removed and
 * nothing is kept.
 */
export async function addResponse(kept: KeptResponse): Promise<AddedResponse> {
  const { userId } = kept
  while (countOf(userId) >= MAX_PENDING_RESPONSES) {
    const oldest = oldestOf(userId)
    if (oldest === null) break
    await drop(oldest)
  }
  if (storedBytes() + kept.size > MAX_STORED_BYTES) {
    await discardFile(kept.file)
    return { ok: false, reason: "store-full" }
  }
  const id = crypto.randomUUID()
  const expiresAt = Date.now() + TICKET_TTL_MS
  const timer = setTimeout(() => {
    const stored = records().get(id)
    if (stored !== undefined) void drop(stored)
  }, TICKET_TTL_MS)
  timer.unref()
  records().set(id, { id, ...kept, expiresAt, timer })
  return { ok: true, id, expiresInMs: TICKET_TTL_MS }
}

/**
 * The response `id` of `userId`'s, no longer kept by the store: the caller
 * owns its file and must discard it. `null` when there is none, it expired
 * or it is another user's.
 */
export function takeResponse(
  id: string,
  userId: string
): StoredResponse | null {
  const response = records().get(id)
  if (response === undefined || response.userId !== userId) return null
  forget(response)
  if (response.expiresAt <= Date.now()) {
    void discardFile(response.file)
    return null
  }
  return response
}

/** `file` as a stream that removes it when it ends, fails or is cancelled. */
export function streamAndDiscard(file: string): ReadableStream<Uint8Array> {
  const reader = Bun.file(file).stream().getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (!done) {
          controller.enqueue(value)
          return
        }
        await discardFile(file)
        controller.close()
      } catch (error) {
        await discardFile(file)
        controller.error(error)
      }
    },
    async cancel(reason) {
      await reader.cancel(reason)
      await discardFile(file)
    },
  })
}

/** Drops every kept response and its file; tests do, between tests. */
export async function clearResponses(): Promise<void> {
  const all = [...records().values()]
  await Promise.all(all.map(drop))
}
