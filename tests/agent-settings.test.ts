import { must } from "./fixtures/runtime.js"
import type { ToolDispatcher } from "../src/index.js"

function invoke(dispatcher: ToolDispatcher, name: string) {
  return dispatcher.dispatch({ name, id: "call", args: {} }, { task: { sessionId: "s", taskId: "t" },
    signal: new AbortController().signal, operationId: "op", expanded: [name], approvalRules: [], progress() {}, expand() {} })
}
import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { AgentTeam, Smith, McpConnections, openMcpHttp, ToolPermissions, ToolRegistry, standardToolGrants, success, defineTool, liveAccess, type GrantRule as Grant } from "../src/index.js"

test("live tool permissions preserve visibility, recheck after asynchronous preparation and respect host revocation", async () => {
  const registry = new ToolRegistry()
  const defaults = standardToolGrants()
  const grants = new ToolPermissions(defaults)
  let calls = 0
  must(registry.register(defineTool({ name: "read_file", description: "read", inputSchema: z.object({}), readOnly: true,
    async prepare() { grants.set("read_file", "deny"); return success({ preconditionToken: "t", preview: "read" }) },
    async executeApproved() { return success(++calls) } })))
  const access = liveAccess(registry, grants)
  const scoped = must(registry.dispatcher(access))
  assert.equal(access.tools.read_file.permission, "allow")
  const reply = await invoke(scoped, "read_file")
  assert.ok(reply.kind === "done" && !reply.result.ok)
  assert.equal(calls, 0)
  assert.equal(!!access.tools.read_file, false)
  assert.ok(grants.set("read_file", "ask").ok)
  assert.equal(access.tools.read_file?.permission ?? "deny", "ask")
  assert.deepEqual(scoped.describe([]).filter(t => t.spec.name === "read_file"), [])
  assert.ok(grants.set("read_file", null).ok)
  assert.equal(access.tools.read_file?.permission ?? "deny", "allow")
  assert.ok(grants.set("read_file", "allow").ok)
  defaults.delete("read_file")
  assert.equal(access.tools.read_file?.permission ?? "deny", "deny")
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
  const tools = liveAccess(first, connections.grantsFor(first, new Map()))
  assert.equal(connections.permissions("docs")?.get(name) && tools.tools[name]?.permission, "ask")
  connections.permissions("docs")!.set(name, "allow")
  const pending = invoke(must(first.dispatcher(tools)), name)
  await entered
  await connections.disconnect("docs")
  const reply = await pending
  assert.ok(reply.kind === "done" && !reply.result.ok)
  assert.equal(second.describe(name), undefined)
  assert.equal(closed, 1)
  await connections.connect("docs", open)
  assert.equal(tools.tools[name], undefined)
  assert.equal(liveAccess(first, connections.grantsFor(first, new Map())).tools[name].permission, "ask")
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
  const delegation = team.delegation(smith, "chat", route)
  const spawn = () => delegation.spawn!({ role: "review", task: "check" }, { origin, signal: new AbortController().signal, childSessionId: "child", access: must(smith.registry.access({})) })
  const report = await spawn()
  assert.ok(report.ok, report.msg)
  assert.equal(report.data.text, "report")
  assert.equal((await smith.sessions.read(report.data.sessionId)).data, null)
  team.remove("review")
  assert.equal((await spawn()).ok, false)
  assert.ok(team.save(profile).ok)
  assert.deepEqual(delegation.roles, [])
})

test("failed catalog installation rolls back every attached registry and releases the transport", async () => {
  const connections = new McpConnections()
  const first = new ToolRegistry(), second = new ToolRegistry()
  assert.ok(second.register(defineTool({ name: "mcp__demo__read", description: "existing", readOnly: true, inputSchema: z.object({}), execute: async () => success(null) })).ok)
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
