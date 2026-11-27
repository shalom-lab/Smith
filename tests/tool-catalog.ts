import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { AgentRuntime, MemorySessions, ToolRegistry, STALE_APPROVAL, failure, registerMcpTools, success,
  type LLMAdapter, type McpToolClient } from "../src/index.js"

const signal = new AbortController().signal
const ask = { visibility: "resident", permission: "ask" } as const
const editModel: LLMAdapter = {
  async generate({ messages }) {
    return messages.at(-1)?.role === "user"
      ? success({ role: "assistant", content: "", calls: [{ id: "edit", name: "write", args: {} }] })
      : success({ role: "assistant", content: "done" })
  }
}

test("durable approvals resume with an attested release and renew after replacement", async () => {
  const sessions = new MemorySessions()
  const writes: string[] = []
  function install(registry: ToolRegistry, name: string, revision?: string) {
    assert.ok(registry.registerGuarded("write", "Write note", z.object({}), {
      revision,
      async prepare() { return success({ preview: "Append note", preconditionToken: "resource-v1" }) },
      async executeApproved(_, target) {
        assert.equal(target, "resource-v1")
        writes.push(name)
        return success(null)
      }
    }).ok)
  }
  const open = (registry: ToolRegistry, sessionId: string) => new AgentRuntime({
    sessionId, sessions, systemPrompt: "test", model: editModel, maxModelRequests: 4,
    budget: { window: 10000, reserve: 50, count: () => 100 }, tools: registry.scope(new Map([["write", ask]]))
  })
  const registry = new ToolRegistry()
  install(registry, "original", "v1")
  const first = await open(registry, "restore").run("save")
  assert.ok(first.ok && first.data.status === "waiting_approval")
  const reopened = new ToolRegistry()
  install(reopened, "restored", "v1")
  const resumed = await open(reopened, "restore").approve(first.data.pending.approvalId)
  assert.ok(resumed.ok && resumed.data.status === "done")

  const another = await open(registry, "replace").run("save")
  assert.ok(another.ok && another.data.status === "waiting_approval")
  registry.unregister("write")
  // An in-process replacement still has a distinct registration, even at the same release.
  install(registry, "replacement", "v1")
  const refreshed = await open(registry, "replace").approve(another.data.pending.approvalId)
  assert.ok(refreshed.ok && refreshed.data.status === "waiting_approval")
  assert.notEqual(refreshed.data.pending.approvalId, another.data.pending.approvalId)
  assert.deepEqual(writes, ["restored"])
  const finished = await open(registry, "replace").approve(refreshed.data.pending.approvalId)
  assert.ok(finished.ok && finished.data.status === "done")

  const pending = await open(registry, "unattested").run("save")
  assert.ok(pending.ok && pending.data.status === "waiting_approval")
  const approvedScope = registry.scope(new Map([["write", ask]]))
  registry.unregister("write")
  install(registry, "after-claim", "v1")
  const claim = await approvedScope.executeApproved("write", {}, pending.data.pending.preconditionToken, [], signal)
  assert.equal(claim.code, STALE_APPROVAL)
  const updated = new ToolRegistry()
  install(updated, "unversioned")
  const renew = await open(updated, "unattested").approve(pending.data.pending.approvalId)
  assert.ok(renew.ok && renew.data.status === "waiting_approval")
  assert.deepEqual(writes, ["restored", "replacement"])
})

test("the model can continue legacy search results without exposing the full catalog", async () => {
  const registry = new ToolRegistry()
  const grants = new Map<string, "discoverable" | "internal">()
  for (let index = 0; index < 11; index++) {
    const name = "part" + String(index).padStart(2, "0")
    registry.register(name, "component", z.object({}), async () => success(null))
    grants.set(name, index === 10 ? "internal" : "discoverable")
  }
  const model: LLMAdapter = { async generate(request) {
    assert.equal(request.tools.some(tool => tool.name.startsWith("part")), false)
    const last = request.messages.at(-1)
    const find = (id: string, args: object) => success({ role: "assistant" as const, content: "",
      calls: [{ id, name: "search_tools", args }] })
    if (last?.role === "user") return find("first", { query: "component" })
    assert.ok(last?.role === "tool" && last.result.ok)
    if (last.callId === "first") {
      assert.ok(Array.isArray(last.result.data))
      assert.equal(last.result.data.length, 8)
      assert.equal(last.result.data[7].name, "part07")
      assert.match(last.result.msg, /part07/)
      return find("second", { query: "component", cursor: "part07" })
    }
    assert.deepEqual(last.result.data, { items: ["part08", "part09"].map(name => ({ name, description: "component",
      source: {kind: "local"}, supportsApproval: false })), hasMore: false })
    return success({ role: "assistant", content: "done" })
  } }
  const runtime = new AgentRuntime({ sessionId: "page", systemPrompt: "test", sessions: new MemorySessions(),
    model, tools: registry.scope(grants), allowAskUser: false, maxModelRequests: 4,
    budget: { window: 10000, reserve: 50, count: () => 10 } })
  assert.equal(runtime.listTools().some(t => ["ask_user", "spawn_agent", "part10"].includes(t.name)), false)
  assert.equal(runtime.listTools().filter(t => t.source.kind === "local").length, 10)
  const result = await runtime.run("find")
  assert.ok(result.ok && result.data.status === "done", result.msg)
})

test("catalog reports the authority that installed each tool and paginates authorized tools", async () => {
  const registry = new ToolRegistry()
  const grants = new Map<string, "discoverable" | "internal">()
  for (const name of ["three", "four", "one", "two", "hidden"]) {
    registry.register(name, "item", z.object({}), async () => success(null))
    grants.set(name, name === "hidden" ? "internal" : "discoverable")
  }
  assert.deepEqual(registry.describe("one")?.source, { kind: "local" })
  assert.deepEqual(registry.describe("spawn_agent")?.source, { kind: "builtin" })
  assert.equal(registry.list().filter(info => info.source.kind === "builtin").length, 4)
  const scoped = registry.scope(grants)
  assert.equal(scoped.has("spawn_agent"), false)
  const first = scoped.searchPage("item", { limit: 2 })
  assert.ok(first.ok && first.data.hasMore)
  assert.deepEqual(first.data.items.map(x => x.name), ["four", "one"])
  grants.delete("three")
  const second = scoped.searchPage("item", { limit: 2, cursor: first.data.nextCursor })
  assert.ok(second.ok && !second.data.hasMore)
  assert.deepEqual(second.data.items.map(x => x.name), ["two"])
  assert.ok(!scoped.searchPage("item", { limit: -1 }).ok)
})

test("MCP publishes the remote identity and uses a host-owned preview and conditional commit", async () => {
  const registry = new ToolRegistry()
  let value = 1
  const spec = { name: "note.edit", inputSchema: { type: "object", properties: { amount: { type: "integer" } },
    required: ["amount"] } }
  const client: McpToolClient = {
    async listTools() { return { tools: [spec] } },
    async callTool() { throw Error("approved execution should use the conditional host RPC") }
  }
  const linked = await registerMcpTools(registry, "notes", client, signal, { guardFor: () => ({
    revision: "service-a-v1",
    async prepare() { return success({ preview: "Update note", preconditionToken: String(value) }) },
    async executeApproved(input, token) {
      if (token !== String(value)) return failure("changed", STALE_APPROVAL)
      value += Number(input.amount)
      return success(value)
    }
  }) })
  assert.ok(linked.ok)
  const [name] = linked.data
  const info = registry.describe(name)
  assert.deepEqual(info?.source, { kind: "mcp", namespace: "notes", remoteName: "note.edit" })
  assert.equal(info?.supportsApproval, true)
  const scope = registry.scope(new Map([[name, ask]]))
  assert.equal((await scope.prepare(name, { amount: false }, [], signal)).ok, false)
  const args = { amount: 2 }
  const preview = await scope.prepare(name, args, [], signal)
  assert.ok(preview.ok)
  assert.ok((await scope.executeApproved(name, args, preview.data.preconditionToken, [], signal)).ok)
  assert.equal(value, 3)
})

test("MCP catalog budgets fail atomically", async () => {
  for (const options of [{ maxPages: 1 }, { maxTools: 1 }]) {
    const registry = new ToolRegistry()
    let count = 0
    const client: McpToolClient = {
      async listTools() {
        count++
        return { tools: [{ name: "tool" + count, inputSchema: { type: "object" } }], nextCursor: String(count) }
      },
      async callTool() { return {} }
    }
    const result = await registerMcpTools(registry, "demo", client, signal, options)
    assert.ok(!result.ok)
    assert.equal(count, options.maxPages ? 1 : 2)
    assert.equal(registry.list().filter(tool => tool.source.kind === "mcp").length, 0)
  }
})
