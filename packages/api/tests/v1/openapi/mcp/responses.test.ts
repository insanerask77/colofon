import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  setSystemTime,
  test,
} from "bun:test"
import { mkdtemp, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  addResponse,
  clearResponses,
  MAX_PENDING_RESPONSES,
  MAX_STORED_BYTES,
  responsesDirectory,
  streamAndDiscard,
  takeResponse,
  useResponsesDirectory,
} from "#v1/openapi/mcp/responses"
import { TICKET_TTL_MS } from "#v1/openapi/mcp/tickets"

let root = ""
let directory = ""

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "colofon-responses-test-"))
})

afterAll(async () => {
  useResponsesDirectory(undefined)
  await rm(root, { recursive: true, force: true })
})

beforeEach(async () => {
  useResponsesDirectory(join(root, "responses"))
  directory = await responsesDirectory()
})

afterEach(async () => {
  await clearResponses()
  setSystemTime()
  jest.useRealTimers()
})

/** A file of the folder with `bytes`, as `send` would have written it. */
async function written(name: string, bytes = "bytes"): Promise<string> {
  const file = join(directory, name)
  await Bun.write(file, bytes)
  return file
}

async function keep(
  name: string,
  overrides: { userId?: string; size?: number } = {}
) {
  const file = await written(name)
  const added = await addResponse({
    userId: overrides.userId ?? "user-id",
    file,
    size: overrides.size ?? 5,
    contentType: "image/png",
  })
  if (!added.ok) throw new Error(added.reason)
  return { id: added.id, file }
}

async function names(): Promise<string[]> {
  return (await readdir(directory)).sort()
}

describe("responsesDirectory", () => {
  test("is emptied the first time it is asked for after a start", async () => {
    await written("stale")
    useResponsesDirectory(join(root, "responses"))

    directory = await responsesDirectory()

    expect(await names()).toEqual([])
  })

  test("keeps what was written once it is in use", async () => {
    await written("current")

    await responsesDirectory()

    expect(await names()).toEqual(["current"])
  })
})

describe("kept responses", () => {
  test("are taken once, by the user they are for", async () => {
    const { id, file } = await keep("one")

    expect(takeResponse(id, "another-user")).toBeNull()
    expect(takeResponse(id, "user-id")).toMatchObject({
      file,
      size: 5,
      contentType: "image/png",
    })
    expect(takeResponse(id, "user-id")).toBeNull()
  })

  test("an unknown id is nothing", () => {
    expect(takeResponse("missing", "user-id")).toBeNull()
  })

  test("a taken response's file stays for the caller to discard", async () => {
    const { id } = await keep("one")

    takeResponse(id, "user-id")

    expect(await names()).toEqual(["one"])
  })

  test("one past its time is nothing and its file is removed", async () => {
    const { id } = await keep("one")

    setSystemTime(new Date(Date.now() + TICKET_TTL_MS + 1))
    expect(takeResponse(id, "user-id")).toBeNull()
    await Bun.sleep(10)

    expect(await names()).toEqual([])
  })

  test("are removed when their time passes, taken or not", async () => {
    jest.useFakeTimers()
    const { id } = await keep("one")

    jest.advanceTimersByTime(TICKET_TTL_MS)
    jest.useRealTimers()
    await Bun.sleep(10)

    expect(await names()).toEqual([])
    expect(takeResponse(id, "user-id")).toBeNull()
  })

  test("a user's oldest is dropped, with its file, past the limit", async () => {
    const first = await keep("first")
    for (let index = 1; index < MAX_PENDING_RESPONSES; index += 1) {
      await keep(`more-${index}`)
    }
    const other = await keep("other", { userId: "other-user" })

    const last = await keep("last")

    expect(takeResponse(first.id, "user-id")).toBeNull()
    expect(takeResponse(last.id, "user-id")).not.toBeNull()
    expect(takeResponse(other.id, "other-user")).not.toBeNull()
    expect(await names()).not.toContain("first")
  })

  test("past the total limit nothing is kept and the file is removed", async () => {
    await keep("big", { size: MAX_STORED_BYTES })
    const file = await written("one-more")

    const added = await addResponse({
      userId: "other-user",
      file,
      size: 1,
      contentType: "image/png",
    })

    expect(added).toEqual({ ok: false, reason: "store-full" })
    expect(await names()).toEqual(["big"])
  })

  test("a user's own drop makes room under the total limit", async () => {
    for (let index = 0; index < MAX_PENDING_RESPONSES; index += 1) {
      await keep(`big-${index}`, {
        size: MAX_STORED_BYTES / MAX_PENDING_RESPONSES,
      })
    }

    const added = await addResponse({
      userId: "user-id",
      file: await written("next"),
      size: MAX_STORED_BYTES / MAX_PENDING_RESPONSES,
      contentType: "image/png",
    })

    expect(added.ok).toBe(true)
  })
})

describe("streamAndDiscard", () => {
  test("streams the file and removes it at the end", async () => {
    const file = await written("one", "hello")

    const text = await new Response(streamAndDiscard(file)).text()

    expect(text).toBe("hello")
    expect(await names()).toEqual([])
  })

  test("removes the file when the reader gives up", async () => {
    const file = await written("one", "hello")

    await streamAndDiscard(file).cancel()

    expect(await names()).toEqual([])
  })
})
