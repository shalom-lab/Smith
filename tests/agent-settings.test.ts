import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { AgentTeam, Smith, McpConnections, openMcpHttp, ToolPermissions, ToolRegistry, standardToolGrants, success, type Grant } from "../src/index.js"

test("live tool permissions preserve visibility, recheck after asynchronous preparation and respect host revocation", async () => {
  const registry = new ToolRegistry()
  const defaults = standardToolGrants()
  const grants = new ToolPermissions(defaults)
  const scoped = registry.scope(grants)
  let calls = 0
  assert.ok(registry.register("read_file", "read", z.object({}), async () => success(++calls),
    async () => { grants.set("read_file", "deny"); return success(true) }).ok)
  assert.equal(scoped.permission("read_file"), "allow")
  assert.equal((await scoped.execute("read_file", {}, ["read_file"], new AbortController().signal)).ok, false)
  assert.equal(calls, 0)
  assert.equal(scoped.has("read_file"), false)
  assert.ok(grants.set("read_file", "ask").ok)
  assert.equal(scoped.permission("read_file"), "ask")
  assert.deepEqual(scoped.visible([]), [])
  assert.ok(grants.set("read_file", null).ok)
  assert.equal(scoped.permission("read_file"), "allow")
  assert.ok(grants.set("read_file", "allow").ok)
  defaults.delete("read_file")
  assert.equal(scoped.permission("read_file"), "deny")
  assert.equal(grants.set("unregistered", "allow").ok, false)
  const blocked = new Map<string, Grant>([["read_file", { visibility: "resident", permission: "deny" }]])
  assert.equal(new ToolPermissions(blocked).set("read_file", "allow").ok, false)
})

test("MCP discovery is shared, disconnect cancels a call and reconnect resets grants", async () => {
  const connections = new McpConnections()
  const first = new ToolRegistry(), second = new ToolRegistry()
  assert.ok(connections.attach(first).ok)
  let lists = 0, closed = 0
  let notify!: () => void
  const entered = new Promise<void>(resolve => { notify = resolve })
  const open = async () => ({
    async listTools() { lists++; return { tools: [{ name: "read", inputSchema: { type: "object" } }] } },
    async callTool() { notify(); return new Promise<never>(() => {}) },
    close() { closed++ }
  })
  const connected = await connections.connect("docs", open)
  assert.ok(connected.ok)
  const [name] = connected.data
  assert.equal((await connections.connect("docs", open)).ok, false)
  assert.ok(connections.attach(second).ok)
  assert.equal(lists, 1)
  const tools = first.scope(connections.grantsFor(first, new Map()))
  assert.equal(tools.permission(name), "ask")
  connections.permissions("docs")!.set(name, "allow")
  const pending = tools.execute(name, {}, [name], new AbortController().signal)
  await entered
  await connections.disconnect("docs")
  assert.equal((await pending).ok, false)
  assert.equal(second.describe(name), undefined)
  assert.equal(closed, 1)
  await connections.connect("docs", open)
  assert.equal(tools.permission(name), "ask")
  connections.detach(first)
  assert.equal(first.describe(name), undefined)
  assert.ok(second.describe(name))
  await connections.close()
  assert.equal(closed, 2)
})

test("HTTP MCP negotiates once, forwards the session, reads events and terminates", async () => {
  const methods: string[] = []
  const signal = new AbortController().signal
  const client = await openMcpHttp("https://example.invalid/mcp", signal, { fetch: async (_, init) => {
    if (init?.method === "DELETE") { methods.push("close"); return new Response(null, { status: 204 }) }
    const { id, method } = JSON.parse(String(init?.body))
    methods.push(method)
    if (method === "initialize") return Response.json({ jsonrpc: "2.0", id,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }, { headers: { "Mcp-Session-Id": "one" } })
    assert.equal(new Headers(init?.headers).get("Mcp-Session-Id"), "one")
    if (!id) return new Response(null, { status: 202 })
    const payload = JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [] } })
    return new Response("data: " + payload + "\n\n", { headers: { "Content-Type": "text/event-stream" } })
  } })
  assert.deepEqual(await client.listTools({}, { signal }), { tools: [] })
  await client.close?.()
  await client.close?.()
  await assert.rejects(async () => client.listTools({}, { signal }))
  assert.deepEqual(methods, ["initialize", "notifications/initialized", "tools/list", "close"])
})

test("configured roles use the selected parent model, respect live revocation and leave no child history", async () => {
  const team = new AgentTeam()
  const profile = { name: "review", systemPrompt: "Inspect", maxModelRequests: 2, readWorkspace: true }
  assert.equal(team.save({ ...profile, maxModelRequests: 0 }).ok, false)
  assert.ok(team.save(profile).ok)
  const route = { providerId: "local", modelId: "pinned" }
  const smith = new Smith({
    currentModel: () => { throw Error("unexpected fallback") },
    sessionModels: {
      directory: { getModel: async () => success(route) },
      resolve: () => success({ model: route, capabilities: { tools: true, vision: false }, budget: { count: () => 1, window: 2000, reserve: 100 },
        adapter: { async generate(request) {
          assert.equal(request.model?.modelId, "pinned")
          assert.ok(request.messages[0].role === "system" && request.messages[0].content === "Inspect")
          assert.equal(request.tools.some(tool => tool.name === "spawn_agent" || tool.name === "ask_user"), false)
          return success({ role: "assistant" as const, content: "report" })
        } } })
    }
  })
  const origin = { agentId: "parent", sessionId: "chat", traceId: "trace" }
  const delegation = team.delegation(smith, "chat", new ToolPermissions(standardToolGrants()), route)
  const spawn = () => delegation.spawn!({ role: "review", task: "check" }, origin, new AbortController().signal)
  const report = await spawn()
  assert.ok(report.ok, report.msg)
  assert.equal(report.data.text, "report")
  assert.equal((await smith.sessions.load(report.data.sessionId)).data, null)
  team.remove("review")
  assert.equal((await spawn()).ok, false)
  assert.ok(team.save(profile).ok)
  assert.deepEqual(delegation.roles, [])
})

test("failed catalog installation rolls back every attached registry and releases the transport", async () => {
  const connections = new McpConnections()
  const first = new ToolRegistry(), second = new ToolRegistry()
  assert.ok(second.register("mcp__demo__read", "existing", z.object({}), async () => success(null)).ok)
  connections.attach(first)
  connections.attach(second)
  let closed = 0
  const result = await connections.connect("demo", async () => ({
    async listTools() { return { tools: [{ name: "read", inputSchema: { type: "object" } }] } },
    async callTool() { return {} },
    close() { closed++ }
  }))
  assert.equal(result.ok, false)
  assert.equal(first.describe("mcp__demo__read"), undefined)
  assert.equal(second.describe("mcp__demo__read")?.description, "existing")
  assert.deepEqual(connections.list(), [])
  assert.equal(closed, 1)
})

test("an already cancelled MCP connection never invokes the supplied transport", async () => {
  let sent = 0
  await assert.rejects(openMcpHttp("https://example.invalid/mcp", AbortSignal.abort(), {
    fetch: async () => { sent++; return new Response("", { status: 503 }) }
  }))
  assert.equal(sent, 0)
})

test("MCP cancellation releases a late body even when the transport ignores abort", { timeout: 3000 }, async () => {
  const controller = new AbortController()
  let release!: (response: Response) => void
  let cancelled = false
  const connecting = openMcpHttp("https://example.invalid/mcp", controller.signal, {
    fetch: () => new Promise<Response>(resolve => {
      release = resolve
      controller.abort()
    })
  })
  await assert.rejects(connecting, { name: "AbortError" })
  release(new Response(new ReadableStream({ cancel() { cancelled = true } })))
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(cancelled, true)
})
