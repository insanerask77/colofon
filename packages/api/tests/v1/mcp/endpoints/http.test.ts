import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { DrizzleQueryError } from "drizzle-orm"
import { resetEnv, testEnv } from "#tests/fixtures/env"
import {
  MCP_HOSTED_ADMIN_TOOL_NAMES,
  MCP_HOSTED_TOOL_NAMES,
  MCP_OPENAPI_TOOL_NAMES,
  MCP_SECRET_TOOL_NAMES,
  MCP_SSH_TOOL_NAMES,
  MCP_TOOL_NAMES,
} from "#v1/mcp/clients/setup"
import { serveMcp } from "#v1/mcp/endpoints/http"
import type { McpScope } from "#v1/mcp/server/server"
import type { DocsClient, SkillsClient } from "#v1/mcp/shared/scope"
import type { ContentClient, CredentialClient } from "#v1/mcp/tools/content"
import type { EditingClient } from "#v1/mcp/tools/editing"
import type { HostedMcpAccess } from "#v1/mcp/tools/hosted"
import type { NoticeClient } from "#v1/mcp/tools/notices"
import type { OpenApiAccess } from "#v1/mcp/tools/openapi"
import type { SecretsAccess } from "#v1/mcp/tools/secrets"
import type { SshAccess } from "#v1/mcp/tools/ssh"

// The real handler and server, driven by the SDK's own client over a fetch
// that calls `serveMcp` directly: no network, no backend. Each request gets the
// scope the backend would give it, so a call that reaches the fake client also
// proves the server factory found the scope `serveMcp` was given.

const origin = "https://docs.example.org"

const searched: unknown[] = []

const docs: DocsClient = {
  nav: async () => ({ repositories: [] }),
  page: async () => {
    throw new Error("not used")
  },
  search: async (input) => {
    searched.push(input)
    return { allRepositories: false, partial: false, results: [], entities: [] }
  },
}

const skills: SkillsClient = {
  list: async () => ({ skills: [] }),
  get: async () => {
    throw new Error("not used")
  },
  file: async () => {
    throw new Error("not used")
  },
}

const requested: unknown[] = []

const secrets: SecretsAccess = {
  list: async () => ({ enabled: true, secrets: [], shared: [] }),
  request: async (input) => {
    requested.push(input)
    return {
      ok: true,
      response: {
        status: 200,
        statusText: "OK",
        headers: [["content-type", "application/json"]],
        body: {
          kind: "text",
          text: '{"echo":"[secret:vortex.key]"}',
          size: 30,
          truncated: false,
          complete: true,
        },
      },
    }
  },
}

const synced: unknown[] = []

const content: ContentClient = {
  syncRepository: async (input) => {
    synced.push(input)
    return {
      id: "00000000-0000-4000-8000-000000000001",
      slug: input.slug,
      name: "Acme",
      url: "https://github.com/nonete/acme.git",
      credentialId: null,
      hosted: false,
      pushUrl: null,
      ref: "main",
      path: "",
      mcpEditing: true,
      catalogUrl: `${origin}/api/v1/content/acme/catalog.json`,
      lastSyncedAt: "2026-10-16T10:00:00.000Z",
      lastCommit: "4f1c2a9",
      lastSyncError: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-10-16T10:00:00.000Z",
    }
  },
  listMyRepositories: async () => [],
  updateMyRepository: async () => {
    throw new Error("not used")
  },
  createMyRepository: async (input) => {
    added.push(input)
    return {
      id: "00000000-0000-4000-8000-000000000002",
      slug: input.slug,
      name: input.name,
      url: input.url ?? "",
      credentialId: null,
      hosted: false,
      pushUrl: null,
      ref: "main",
      path: "",
      lastSyncedAt: null,
      lastCommit: null,
      lastSyncError: null,
      createdAt: "2026-10-17T10:00:00.000Z",
      updatedAt: "2026-10-17T10:00:00.000Z",
      organizations: [],
      mcpEditing: true,
    }
  },
}

const added: unknown[] = []

const ran: unknown[] = []

const ssh: SshAccess = {
  servers: async () => ({ enabled: true, servers: [], shared: [] }),
  groups: async () => ({ enabled: true, groups: [] }),
  credentials: async () => ({ enabled: true, credentials: [], shared: [] }),
  executor: {
    run: async (input) => {
      ran.push(input)
      return {
        ok: true,
        result: {
          exitCode: 0,
          signal: null,
          stdout: "up 3 days\n",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          timedOut: false,
          durationMs: 40,
        },
      }
    },
    saveServer: async () => ({ ok: false, message: "not used" }),
    deleteServer: async () => ({ ok: false, message: "not used" }),
    saveGroup: async () => ({ ok: false, message: "not used" }),
    deleteGroup: async () => ({ ok: false, message: "not used" }),
  },
}

const apiCalls: unknown[] = []

const openapi: OpenApiAccess = {
  list: async () => ({ enabled: true, apis: [], shared: [] }),
  executor: {
    operations: async () => ({ ok: false, message: "not used" }),
    operation: async () => ({ ok: false, message: "not used" }),
    save: async () => ({ ok: false, message: "not used" }),
    remove: async () => ({ ok: false, message: "not used" }),
    upload: async () => ({ ok: false, message: "not used" }),
    saveByUpload: async () => ({ ok: false, message: "not used" }),
    document: async () => ({ ok: false, message: "not used" }),
    call: async (input) => {
      apiCalls.push(input)
      return {
        ok: true,
        value: {
          method: "GET",
          url: "https://grafana.acme.lan/api/search",
          status: 200,
          statusText: "OK",
          headers: [["content-type", "application/json"]],
          body: {
            kind: "text",
            text: "[]",
            size: 2,
            truncated: false,
            complete: true,
          },
          download: null,
        },
      }
    },
  },
}

const editing: EditingClient = {
  listSourceFiles: async () => ({
    branch: "main",
    head: "4f1c2a9",
    files: [],
    truncated: false,
  }),
  readSourceFiles: async () => ({ branch: "main", head: null, files: [] }),
  commitChanges: async () => ({
    branch: "main",
    commit: "5e2d3b0",
    synced: true,
    syncError: null,
    problems: [],
  }),
}

const credentials: CredentialClient = {
  list: async () => ({ enabled: true, credentials: [] }),
}

const called: unknown[] = []

const hosted: HostedMcpAccess = {
  list: async () => ({
    servers: [
      {
        id: "server-tickets",
        address: "equipo-docs/tickets",
        name: "tickets",
        ownerName: "Ana",
        organization: { id: "org-1", name: "Equipo docs", slug: "equipo-docs" },
        status: "running",
      },
    ],
  }),
  tools: async () => ({ ok: false, message: "not used" }),
  call: async (input) => {
    called.push(input)
    return {
      ok: true,
      result: { content: [{ type: "text", text: "tickets" }] },
    }
  },
}

const notice: NoticeClient = {
  send: async () => ({
    id: "notice-1",
    dryRun: false,
    organization: { slug: "acme", name: "Acme" },
    resource: null,
    wholeOrganization: true,
    recipients: ["Luis"],
    expiresAt: "2026-12-01T09:00:00.000Z",
  }),
  take: async () => ({ notices: [] }),
  about: async () => ({ notices: [] }),
  listSent: async () => ({ notices: [], nextCursor: null }),
  reply: async () => ({
    id: "notice-2",
    organization: { slug: "acme", name: "Acme" },
    resource: null,
    recipient: "Ana",
    expiresAt: "2026-12-01T09:00:00.000Z",
  }),
  withdraw: async () => ({
    id: "notice-1",
    withdrawnAt: "2026-11-30T09:00:00.000Z",
    informed: [],
    stopped: ["Luis"],
  }),
}

const savedConfigs: string[] = []

/** What an admin's scope adds to the hosted servers' tools. */
const adminScope: McpScope["hosted"] = {
  ...hosted,
  admin: {
    config: async () => ({ ok: true, config: '{"mcpServers": {}}' }),
    saveConfig: async (config) => {
      savedConfigs.push(config)
      return { ok: true, added: ["fs"], changed: [], removed: [] }
    },
  },
}

/** The scope of a caller who is not an admin. */
const scope: McpScope = {
  docs,
  skills,
  secrets,
  ssh,
  openapi,
  content,
  editing,
  credentials,
  hosted,
  notice,
  origin,
}

function fetchWith(
  requestScope: McpScope
): (url: string | URL, init?: RequestInit) => Promise<Response> {
  return (url, init) =>
    serveMcp(new Request(url.toString(), init), requestScope)
}

const mcpFetch = fetchWith(scope)

const open: Client[] = []

async function connect(requestScope: McpScope = scope): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      fetch: fetchWith(requestScope),
    })
  )
  open.push(client)
  return client
}

beforeEach(() => resetEnv())

afterEach(async () => {
  await Promise.all(open.splice(0).map((client) => client.close()))
  searched.length = 0
  requested.length = 0
  synced.length = 0
  added.length = 0
  called.length = 0
  savedConfigs.length = 0
})

/** Turns the hosted MCP servers on for the rest of the test. */
function enableHosted() {
  testEnv.MCP_RUNNER_URL = "http://runner:3100"
  testEnv.MCP_RUNNER_TOKEN = "t".repeat(32)
}

/** Turns the secrets feature on for the rest of the test. */
function enableSecrets() {
  testEnv.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64")
}

function text(result: CallToolResult): string {
  const [first] = result.content
  if (first?.type !== "text") throw new Error("No text content")
  return first.text
}

describe("serveMcp", () => {
  test("the editing tools reach the editing client", async () => {
    const client = await connect()

    const listed = await client.callTool({
      name: "list_files",
      arguments: { repository: "apuntes" },
    })
    const committed = await client.callTool({
      name: "commit_files",
      arguments: {
        repository: "apuntes",
        base: "4f1c2a9",
        message: "docs: x",
        changes: [{ action: "delete", path: "docs/vieja.mdx" }],
      },
    })

    expect(text(listed)).toContain("head 4f1c2a9")
    expect(text(committed)).toContain("Committed 5e2d3b0")
  })

  test("with secrets off, serves exactly the tools /llms.txt names", async () => {
    const client = await connect()
    const { tools } = await client.listTools()
    const names = tools.map((tool) => tool.name).sort()
    expect(names).toEqual([
      "add_repository",
      "commit_files",
      "entity",
      "index",
      "list_files",
      "my_repositories",
      "notice_reply",
      "notice_withdraw",
      "notices",
      "notices_sent",
      "notify",
      "read",
      "read_files",
      "repositories",
      "search",
      "skill",
      "skills",
      "sync",
      "update_repository",
    ])
    expect(names).toEqual([...MCP_TOOL_NAMES].sort())
  })

  test("doesn't announce tools/list_changed, which a stateless server can't send", async () => {
    const client = await connect()

    expect(client.getServerCapabilities()?.tools?.listChanged).not.toBe(true)
  })

  test("annotates every tool but sync, add_repository, update_repository, commit_files and the notice tools that write as read-only and idempotent", async () => {
    const client = await connect()
    const { tools } = await client.listTools()

    for (const tool of tools) {
      if (tool.name === "sync") {
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        })
        continue
      }
      if (tool.name === "update_repository") {
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: true,
          openWorldHint: true,
        })
        continue
      }
      if (tool.name === "add_repository") {
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        })
        continue
      }
      if (tool.name === "commit_files") {
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        })
        continue
      }
      if (["notify", "notices", "notice_reply"].includes(tool.name)) {
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: false,
        })
        continue
      }
      if (tool.name === "notice_withdraw") {
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: false,
        })
        continue
      }
      if (tool.name === "list_files" || tool.name === "read_files") {
        expect(tool.annotations?.openWorldHint).toBe(true)
      }
      expect(tool.annotations?.readOnlyHint).toBe(true)
      expect(tool.annotations?.idempotentHint).toBe(true)
    }
  })

  test("with secrets on, adds secrets (read-only) and request (destructive, open-world)", async () => {
    enableSecrets()
    const client = await connect()
    const { tools } = await client.listTools()

    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        ...MCP_TOOL_NAMES,
        ...MCP_SECRET_TOOL_NAMES,
        ...MCP_SSH_TOOL_NAMES,
        ...MCP_OPENAPI_TOOL_NAMES,
      ].sort()
    )
    for (const tool of tools) {
      if (tool.name === "request") {
        expect(tool.annotations).toMatchObject({
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        })
        continue
      }
      if (tool.name === "secrets") {
        expect(tool.annotations?.readOnlyHint).toBe(true)
        expect(tool.annotations?.idempotentHint).toBe(true)
      }
    }
    expect(client.getInstructions()).toContain("`request`")
  })

  test("with both on, serves the 38 tools and mcp_call is destructive and open-world", async () => {
    enableSecrets()
    enableHosted()
    const client = await connect()
    const { tools } = await client.listTools()

    expect(tools).toHaveLength(39)
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        ...MCP_TOOL_NAMES,
        ...MCP_SECRET_TOOL_NAMES,
        ...MCP_SSH_TOOL_NAMES,
        ...MCP_OPENAPI_TOOL_NAMES,
        ...MCP_HOSTED_TOOL_NAMES,
      ].sort()
    )
    for (const tool of tools) {
      if (tool.name === "mcp_call") {
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        })
        continue
      }
      if (tool.name === "mcp_servers" || tool.name === "mcp_tools") {
        expect(tool.annotations?.readOnlyHint).toBe(true)
        expect(tool.annotations?.idempotentHint).toBe(true)
      }
    }
    expect(client.getInstructions()).toContain("`mcp_servers`")
  })

  test("an admin also gets the configuration tools, and they reach their access", async () => {
    enableSecrets()
    enableHosted()
    const client = await connect({ ...scope, hosted: adminScope })
    const { tools } = await client.listTools()

    expect(tools).toHaveLength(41)
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([...MCP_HOSTED_ADMIN_TOOL_NAMES])
    )
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    expect(byName.get("mcp_config")?.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
    })
    expect(byName.get("mcp_save_config")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    })
    expect(client.getInstructions()).toContain("`mcp_save_config`")

    const result = await client.callTool({
      name: "mcp_save_config",
      arguments: { config: '{"mcpServers": {}}' },
    })
    expect(text(result)).toContain("Added: fs.")
    expect(savedConfigs).toEqual(['{"mcpServers": {}}'])
  })

  test("with the runner off, an admin gets no configuration tools", async () => {
    const client = await connect({ ...scope, hosted: adminScope })
    const { tools } = await client.listTools()

    expect(tools.map((tool) => tool.name)).not.toContain("mcp_config")
    expect(client.getInstructions()).not.toContain("`mcp_config`")
  })

  test("a key with no permission gets only the documentation tools", async () => {
    enableSecrets()
    enableHosted()
    const client = await connect({
      ...scope,
      hosted: adminScope,
      permissions: [],
    })
    const { tools } = await client.listTools()

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "entity",
      "index",
      "read",
      "repositories",
      "search",
      "skill",
      "skills",
    ])
    const instructions = client.getInstructions() ?? ""
    for (const tool of ["`ssh`", "`notify`", "`request`", "`mcp_servers`"]) {
      expect(instructions).not.toContain(tool)
    }
  })

  test("a key without SSH lists no SSH tool and calling one is refused", async () => {
    enableSecrets()
    const client = await connect({
      ...scope,
      permissions: ["notices:read", "secrets:use"],
    })
    const names = (await client.listTools()).tools.map((tool) => tool.name)

    expect(names).toContain("notices")
    expect(names).toContain("notices_sent")
    expect(names).toContain("secrets")
    expect(names).not.toContain("notify")
    expect(names.some((name) => name.startsWith("ssh"))).toBe(false)
    expect(client.getInstructions()).not.toContain("`ssh`")

    const refused = await client
      .callTool({
        name: "ssh",
        arguments: { server: "web-1", command: "uptime" },
      })
      .then(
        (result) => result.isError === true,
        () => true
      )
    expect(refused).toBe(true)
    expect(ran).toEqual([])
  })

  test("with secrets on and the runner off, serves 35 tools and no hosted ones", async () => {
    enableSecrets()
    const client = await connect()
    const { tools } = await client.listTools()

    expect(tools).toHaveLength(36)
    expect(client.getInstructions()).not.toContain("`mcp_servers`")
  })

  test("mcp_call reaches the caller's executor and returns its result", async () => {
    enableHosted()
    const client = await connect()
    const result = await client.callTool({
      name: "mcp_call",
      arguments: { server: "equipo-docs/tickets", tool: "list_tickets" },
    })

    expect(text(result)).toBe("tickets")
    expect(called).toEqual([
      { server: "equipo-docs/tickets", tool: "list_tickets", arguments: {} },
    ])
  })

  test("with secrets off, the instructions don't mention them", async () => {
    const client = await connect()

    expect(client.getInstructions()).not.toContain("`request`")
    expect(client.getInstructions()).not.toContain("`ssh`")
    expect(client.getInstructions()).not.toContain("`api_call`")
  })

  test("with secrets on, the API tools carry their annotations, the instructions name them and api_call reaches the executor", async () => {
    enableSecrets()
    const client = await connect()
    const { tools } = await client.listTools()
    const byName = new Map(tools.map((tool) => [tool.name, tool]))

    for (const name of ["apis", "api_operations", "api_operation"]) {
      expect(byName.get(name)?.annotations).toMatchObject({
        readOnlyHint: true,
        idempotentHint: true,
      })
    }
    expect(byName.get("api_call")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    })
    expect(byName.get("api_upload")?.annotations).toEqual(
      byName.get("api_call")?.annotations
    )
    expect(byName.get("api_save")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    })
    expect(byName.get("api_delete")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    })
    expect(client.getInstructions()).toContain("`api_call`")

    const result = await client.callTool({
      name: "api_call",
      arguments: {
        address: "grafana",
        operation: "search",
        query: { tag: ["a", "b"] },
      },
    })
    expect(text(result)).toContain("HTTP 200 OK")
    expect(apiCalls).toEqual([
      { address: "grafana", operation: "search", query: { tag: ["a", "b"] } },
    ])
  })

  test("a failed query is answered without its SQL or parameters", async () => {
    enableSecrets()
    const client = await connect({
      ...scope,
      openapi: {
        ...openapi,
        executor: {
          ...openapi.executor,
          save: async () => {
            throw new DrizzleQueryError(
              'insert into "open_api" ("name") values ($1)',
              ["tiempo-interno"],
              new Error("unsupported Unicode escape sequence")
            )
          },
        },
      },
    })

    const result = await client.callTool({
      name: "api_save",
      arguments: { name: "tiempo-interno" },
    })

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([
      {
        type: "text",
        text: "The platform's database failed, so the call did not finish. Its log has the reason.",
      },
    ])
  })

  test("any other error a tool throws keeps its message", async () => {
    enableSecrets()
    const client = await connect({
      ...scope,
      openapi: {
        ...openapi,
        executor: {
          ...openapi.executor,
          save: async () => {
            throw new Error("the runner is gone")
          },
        },
      },
    })

    const result = await client.callTool({
      name: "api_save",
      arguments: { name: "tiempo" },
    })

    expect(result.isError).toBe(true)
    expect(result.content).toEqual([
      { type: "text", text: "the runner is gone" },
    ])
  })

  test("apis without APIs points at the profile page", async () => {
    enableSecrets()
    const client = await connect()

    const result = await client.callTool({ name: "apis", arguments: {} })

    expect(text(result)).toContain(`${origin}/me/apis`)
    expect(result.isError).not.toBe(true)
  })

  test("with secrets on, the SSH tools carry their annotations and the instructions name them", async () => {
    enableSecrets()
    const client = await connect()
    const { tools } = await client.listTools()
    const byName = new Map(tools.map((tool) => [tool.name, tool]))

    for (const name of ["ssh_servers", "ssh_credentials"]) {
      expect(byName.get(name)?.annotations).toMatchObject({
        readOnlyHint: true,
        idempotentHint: true,
      })
    }
    expect(byName.get("ssh")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    })
    expect(byName.get("ssh_save_server")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    })
    expect(byName.get("ssh_save_group")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    })
    for (const name of ["ssh_delete_server", "ssh_delete_group"]) {
      expect(byName.get(name)?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      })
    }
    expect(client.getInstructions()).toContain("`ssh_servers`")
  })

  test("ssh reaches the caller's executor and returns the command's output", async () => {
    enableSecrets()
    const client = await connect()
    const result = await client.callTool({
      name: "ssh",
      arguments: { server: "web-1", command: "uptime" },
    })

    expect(text(result)).toContain("Exit code 0")
    expect(text(result)).toContain("up 3 days")
    expect(ran).toEqual([{ server: "web-1", command: "uptime" }])
  })

  test("request reaches the caller's executor with the arguments", async () => {
    enableSecrets()
    const client = await connect()
    const result = await client.callTool({
      name: "request",
      arguments: {
        method: "POST",
        url: "https://vortex.acme.lan/execute",
        headers: { "X-Api-Key": "{{vortex.key}}" },
        body: { type: "DeployStack" },
      },
    })

    expect(result.isError).toBeFalsy()
    expect(requested).toEqual([
      {
        method: "POST",
        url: "https://vortex.acme.lan/execute",
        headers: { "X-Api-Key": "{{vortex.key}}" },
        body: { type: "DeployStack" },
      },
    ])
  })

  test("the instructions mention the repository tools and sync", async () => {
    const client = await connect()

    expect(client.getInstructions()).toContain("`my_repositories`")
    expect(client.getInstructions()).toContain("`add_repository`")
    expect(client.getInstructions()).toContain("`sync`")
  })

  test("add_repository reaches the caller's content client with the defaults", async () => {
    const client = await connect()
    const result = await client.callTool({
      name: "add_repository",
      arguments: {
        slug: "apuntes",
        name: "Apuntes",
        url: "https://github.com/ana/apuntes.git",
      },
    })

    expect(result.isError).toBeFalsy()
    expect(text(result)).toContain("Added Apuntes (apuntes) at main.")
    expect(added).toEqual([
      {
        slug: "apuntes",
        name: "Apuntes",
        url: "https://github.com/ana/apuntes.git",
        ref: "main",
        path: "",
        credentialId: undefined,
      },
    ])
  })

  test("add_repository without a url is a tool error naming it", async () => {
    const client = await connect()
    const result = await client.callTool({
      name: "add_repository",
      arguments: { slug: "apuntes", name: "Apuntes" },
    })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain("url")
    expect(added).toEqual([])
  })

  test("sync reaches the caller's content client with the slug", async () => {
    const client = await connect()
    const result = await client.callTool({
      name: "sync",
      arguments: { repository: "acme" },
    })

    expect(result.isError).toBeFalsy()
    expect(text(result)).toContain("Synced Acme (acme) at main.")
    expect(synced).toEqual([{ slug: "acme" }])
  })

  test("identifies itself and tells the agent where to start", async () => {
    const client = await connect()
    expect(client.getServerVersion()?.name).toBe("colofon")
    expect(client.getInstructions()).toContain("`search`")
    expect(client.getInstructions()).toContain("`entity`")
    expect(client.getInstructions()).toContain("`skills`")
    expect(client.getInstructions()).toContain("`#section`")
  })

  test("a call reaches its tool with the request's client", async () => {
    const client = await connect()
    const result = await client.callTool({
      name: "search",
      arguments: { query: "dns" },
    })
    expect(result.isError).toBeFalsy()
    expect(text(result)).toBe('No page or catalog entity matches "dns".')
    expect(searched).toEqual([{ query: "dns", limit: 10 }])
  })

  test("invalid arguments come back as a tool error naming them", async () => {
    const client = await connect()
    const result = await client.callTool({ name: "search", arguments: {} })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain("query")
    expect(searched).toEqual([])
  })

  test("entity needs its repository, type and id", async () => {
    const client = await connect()
    const result = await client.callTool({
      name: "entity",
      arguments: { repository: "acme", type: "servidor" },
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain("id")
  })

  test("keeps no sessions: a GET is not allowed", async () => {
    const response = await mcpFetch(`${origin}/mcp`, {
      method: "GET",
      headers: { accept: "text/event-stream" },
    })
    expect(response.status).toBe(405)
  })
})
