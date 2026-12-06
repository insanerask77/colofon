import { beforeEach, describe, expect, test } from "bun:test"
import {
  clearTickets,
  issueTicket,
  MAX_PENDING_TICKETS,
  TICKET_TTL_MS,
  takeTicket,
} from "#v1/openapi/mcp/tickets"

function ticket(userId = "user-id") {
  return {
    kind: "call" as const,
    userId,
    apiId: "api-id",
    input: { address: "archivo", operation: "uploadDocument" },
  }
}

beforeEach(clearTickets)

describe("upload tickets", () => {
  test("a response ticket names its kept response and works once", () => {
    const grant = {
      kind: "response" as const,
      userId: "user-id",
      apiId: "api-id",
      responseId: "response-id",
    }
    const value = issueTicket(grant, 1000)

    expect(takeTicket(value, 2000)).toEqual({
      ...grant,
      expiresAt: 1000 + TICKET_TTL_MS,
    })
    expect(takeTicket(value, 2000)).toBeNull()
  })

  test("work once", () => {
    const value = issueTicket(ticket(), 1000)

    expect(takeTicket(value, 2000)).toEqual({
      ...ticket(),
      expiresAt: 1000 + TICKET_TTL_MS,
    })
    expect(takeTicket(value, 2000)).toBeNull()
  })

  test("expire", () => {
    const value = issueTicket(ticket(), 1000)

    expect(takeTicket(value, 1000 + TICKET_TTL_MS)).toBeNull()
  })

  test("are unguessable and an unknown one is nothing", () => {
    const first = issueTicket(ticket())
    const second = issueTicket(ticket())

    expect(first).not.toBe(second)
    expect(first.length).toBeGreaterThanOrEqual(43)
    expect(takeTicket("guess")).toBeNull()
  })

  test("past the limit, the user's oldest is dropped and nobody else's", () => {
    const other = issueTicket(ticket("other-id"), 1000)
    const values = Array.from({ length: MAX_PENDING_TICKETS + 1 }, () =>
      issueTicket(ticket(), 1000)
    )
    const [oldest = "", next = ""] = values

    expect(takeTicket(oldest, 1000)).toBeNull()
    expect(takeTicket(next, 1000)).not.toBeNull()
    expect(takeTicket(other, 1000)).not.toBeNull()
  })
})
