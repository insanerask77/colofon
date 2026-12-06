import { createHash, randomBytes } from "node:crypto"
import type { ApiCallInput } from "#v1/openapi/mcp/executor"
import type { SaveApiInput } from "#v1/openapi/store/apis"

// The single-use tickets of `/mcp/upload`: what a later request there may
// do, and for whom: send a call's body (`api_upload`), send the document an
// API is saved with (`api_save`), download a written one (`api_document`) or
// download the binary response of a call (`api_call`).
// Kept in memory, by the ticket's hash: the backend is a single instance,
// they last minutes and a restart only means asking again.

export const TICKET_TTL_MS = 5 * 60 * 1000

/** How many tickets a user may hold; one more drops the oldest. */
export const MAX_PENDING_TICKETS = 20

/** A call without its body, which arrives with the upload. */
export type UploadInput = Pick<
  ApiCallInput,
  "address" | "operation" | "path" | "query" | "headers"
>

/** A save without its document, which arrives with the upload. */
export type UploadSaveInput = Omit<SaveApiInput, "specUrl" | "document">

export type TicketGrant =
  | {
      kind: "call"
      userId: string
      /** So another API saved under the same name can't take the ticket. */
      apiId: string
      input: UploadInput
    }
  | { kind: "save"; userId: string; input: UploadSaveInput }
  | { kind: "download"; userId: string; apiId: string }
  | {
      kind: "response"
      userId: string
      /** So another API saved under the same name can't take the ticket. */
      apiId: string
      /** The kept response, in `responses.ts`. */
      responseId: string
    }

export type UploadTicket = TicketGrant & { expiresAt: number }

// On `globalThis` so tickets survive `bun --hot` reloads.
declare global {
  var __colofonUploadTickets: Map<string, UploadTicket> | undefined
}

function store(): Map<string, UploadTicket> {
  if (globalThis.__colofonUploadTickets === undefined) {
    globalThis.__colofonUploadTickets = new Map()
  }
  return globalThis.__colofonUploadTickets
}

function hashOf(ticket: string): string {
  return createHash("sha256").update(ticket).digest("hex")
}

/** Drops the expired tickets, and `userId`'s oldest past the limit. */
function makeRoom(userId: string, now: number): void {
  const tickets = store()
  const own: string[] = []
  for (const [key, ticket] of tickets) {
    if (ticket.expiresAt <= now) tickets.delete(key)
    else if (ticket.userId === userId) own.push(key)
  }
  const excess = own.length - MAX_PENDING_TICKETS + 1
  for (const key of own.slice(0, Math.max(excess, 0))) tickets.delete(key)
}

export function issueTicket(
  ticket: TicketGrant,
  now: number = Date.now()
): string {
  makeRoom(ticket.userId, now)
  const value = randomBytes(32).toString("base64url")
  store().set(hashOf(value), { ...ticket, expiresAt: now + TICKET_TTL_MS })
  return value
}

/** The ticket `value` stands for, spent by this call, or `null`. */
export function takeTicket(
  value: string,
  now: number = Date.now()
): UploadTicket | null {
  const key = hashOf(value)
  const ticket = store().get(key)
  if (ticket === undefined) return null
  store().delete(key)
  if (ticket.expiresAt <= now) return null
  return ticket
}

export function clearTickets(): void {
  store().clear()
}
