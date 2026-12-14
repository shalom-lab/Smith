import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { AgentRuntime, MemorySessions, ToolRegistry, STALE_APPROVAL, failure, registerMcpTools, success,
  type GuardedTool, type LLMAdapter, type McpToolClient } from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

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
    sessionId, sessions, systemPrompt: "test", maxModelRequests: 4,
    ...currentTestModel(editModel, { budget: { window: 10000, reserve: 50, count: () => 100 } }),
    tools: registry.scope(new Map([["write", ask]]))
  })
  const registry = new ToolRegistry()
  install(registry, "original", "v1")
  const first = await open(registry, "restore").run("save")
  assert.ok(first.ok && first.data.status === "waiting_approval")
  const reopened = new ToolRegistry()
  install(reopened, "restored", "v1")
  const resumed = await open(reopened, "restore").approvals.approve(first.data.pending.approvalId)
  assert.ok(resumed.ok && resumed.data.status === "done")

  const another = await open(registry, "replace").run("save")
  assert.ok(another.ok && another.data.status === "waiting_approval")
  registry.unregister("write")
  // An in-process replacement still has a distinct registration, even at the same release.
  install(registry, "replacement", "v1")
  const refreshed = await open(registry, "replace").approvals.approve(another.data.pending.approvalId)
  assert.ok(refreshed.ok && refreshed.data.status === "waiting_approval")
  assert.notEqual(refreshed.data.pending.approvalId, another.data.pending.approvalId)
  assert.deepEqual(writes, ["restored"])
  const finished = await open(registry, "replace").approvals.approve(refreshed.data.pending.approvalId)
  assert.ok(finished.ok && finished.data.status === "done")

  const pending = await open(registry, "unattested").run("save")
  assert.ok(pending.ok && pending.data.status === "waiting_approval")
  const approvedScope = registry.scope(new Map([["write", ask]]))
  const executionId = (await sessions.load("unattested")).data?.taskId
  assert.ok(executionId)
  registry.unregister("write")
  install(registry, "after-claim", "v1")
  const claim = await approvedScope.executeApproved("write", {}, pending.data.pending.preconditionToken, [], signal,
    undefined, undefined, { sessionId: "unattested", executionId })
  assert.equal(claim.code, STALE_APPROVAL)
  const updated = new ToolRegistry()
  install(updated, "unversioned")
  const renew = await open(updated, "unattested").approvals.approve(pending.data.pending.approvalId)
  assert.ok(renew.ok && renew.data.status === "waiting_approval")
  assert.deepEqual(writes, ["restored", "replacement"])
})

test("approval tokens follow one execution and legacy checkpoints renew before dispatch", async () => {
  const sessions = new MemorySessions(), registry = new ToolRegistry()
  let writes = 0
  assert.ok(registry.registerGuarded("write", "write", z.object({}), {
    async prepare() { return success({ preview: "Write record", preconditionToken: "v1" }) },
    async executeApproved() { writes++; return success(null) }
  }).ok)
  const tools = registry.scope(new Map([["write", ask]]))
  const sessionId = "legacy-approval"
  const open = () => new AgentRuntime({ sessionId, sessions, systemPrompt: "", tools,
    maxModelRequests: 4, ...currentTestModel(editModel, { budget: { window: 10000, reserve: 50, count: () => 100 } }) })
  const waiting = await open().run("write")
  assert.ok(waiting.ok && waiting.data.status === "waiting_approval")
  const pending = waiting.data.pending
  const record = await sessions.load(sessionId)
  assert.ok(record.ok && record.data?.approval && record.data.taskId)
  for (const scope of [undefined, { sessionId, executionId: "other" },
    { sessionId: "other", executionId: record.data.taskId }]) {
    const stale = await tools.executeApproved("write", {}, pending.preconditionToken, [], signal, undefined, undefined, scope)
    assert.equal(stale.code, STALE_APPROVAL)
  }
  // A checkpoint from before the execution binding has the old envelope with no execution field.
  const legacy = await tools.prepare("write", {}, [], signal)
  assert.ok(legacy.ok)
  assert.ok(!("execution" in JSON.parse(legacy.data.preconditionToken)))
  record.data.approval.preconditionToken = legacy.data.preconditionToken
  assert.ok((await sessions.save(sessionId, record.data)).ok)
  const renewed = await open().approvals.approve(pending.approvalId)
  assert.ok(renewed.ok && renewed.data.status === "waiting_approval")
  assert.notEqual(renewed.data.pending.approvalId, pending.approvalId)
  assert.equal(writes, 0)
  assert.equal((await open().approvals.approve(pending.approvalId)).ok, false)
  assert.equal((await open().approvals.approve(renewed.data.pending.approvalId)).data?.status, "done")
  assert.equal(writes, 1)
})

test("dynamic external catalogs cannot claim the builtin origin", () => {
  const registry = new ToolRegistry()
  const entry = { name: "valid", description: "local entry", inputSchema: {}, handler: async () => success(null) }
  const source = JSON.parse('{"kind":"builtin"}')
  assert.equal(registry.registerCatalog([entry, { ...entry, name: "forged", source }]).ok, false)
  assert.equal(registry.describe("valid"), undefined)
  assert.equal(registry.describe("forged"), undefined)
})

test("nested calls share a frozen copy of the host's execution identity", async () => {
  const registry = new ToolRegistry()
  const execution = { sessionId: "original", executionId: "run" }
  const schema = z.strictObject({})
  registry.register("child", "read identity", schema, async (_, _signal, _report, context) => success(context.execution?.sessionId))
  registry.register("parent", "compose", schema, async (_, _signal, _report, context) => {
    assert.ok(context.execution)
    assert.equal(Reflect.set(context.execution, "sessionId", "other"), false)
    execution.sessionId = "new host session"
    return context.invoke("child", {})
  })
  const scope = registry.scope(new Map([["parent", "resident"], ["child", "internal"]]))
  assert.deepEqual(await scope.execute("parent", {}, [], signal, undefined, undefined, execution), success("original"))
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
    if (last.callId === "second") {
      assert.deepEqual(last.result.data, { items: ["part08", "part09"].map(name => ({ name, description: "component",
        source: {kind: "local"}, category: "other", supportsApproval: true })), hasMore: false })
      return find("browse", {})
    }
    const page = last.result.data as { items: { name: string }[]; nextCursor?: string; hasMore: boolean }
    assert.equal(page.items.length, 8)
    assert.ok(page.hasMore)
    assert.equal(page.nextCursor, "part07")
    assert.ok(page.items.every(item => !("inputSchema" in item)))
    return success({ role: "assistant", content: "done" })
  } }
  const runtime = new AgentRuntime({ sessionId: "page", systemPrompt: "test", sessions: new MemorySessions(),
    ...currentTestModel(model, { budget: { window: 10000, reserve: 50, count: () => 10 } }),
    tools: registry.scope(grants), allowAskUser: false, maxModelRequests: 4 })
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
  const execution = { sessionId: "remote-notes", taskId: "edit", executionId: "edit" }
  const spec = { name: "note.edit", inputSchema: { type: "object", properties: { amount: { type: "integer" } },
    required: ["amount"] } }
  const client: McpToolClient = {
    async listTools() { return { tools: [spec] } },
    async callTool() { throw Error("approved execution should use the conditional host RPC") }
  }
  const guard: GuardedTool<Record<string, unknown>, unknown> = {
    revision: "service-a-v1",
    async prepare(_input, _signal, scope) {
      assert.deepEqual(scope, execution)
      return success({ preview: "Update note", preconditionToken: String(value) })
    },
    async executeApproved(input, token, _signal, _progress, context) {
      assert.deepEqual(context.execution, execution)
      if (token !== String(value)) return failure("changed", STALE_APPROVAL)
      value += Number(input.amount)
      return success(value)
    }
  }
  const linked = await registerMcpTools(registry, "notes", client, signal, { guardFor: () => guard })
  assert.ok(linked.ok)
  const [name] = linked.data
  const info = registry.describe(name)
  assert.deepEqual(info?.source, { kind: "mcp", namespace: "notes", remoteName: "note.edit" })
  assert.equal(info?.supportsApproval, true)
  const scope = registry.scope(new Map([[name, ask]]))
  assert.equal((await scope.prepare(name, { amount: false }, [], signal)).ok, false)
  const args = { amount: 2 }
  const preview = await scope.prepare(name, args, [], signal, undefined, execution)
  assert.ok(preview.ok)
  // Reusing the host's configuration object for another connection cannot change this registration.
  guard.executeApproved = async () => failure("different connection")
  assert.ok((await scope.executeApproved(name, args, preview.data.preconditionToken, [], signal, undefined, undefined, execution)).ok)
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

test("each runtime and model request gets isolated tool schemas", async () => {
  const schema = { type: "object", properties: { item: { type: "string" } } }
  const registry = new ToolRegistry()
  assert.ok(registry.registerCatalog([{ name: "item", description: "item", inputSchema: schema,
    handler: async () => success("ok") }]).ok)
  schema.properties.item.type = "number"
  const grants = new Map([["item", "resident" as const]])
  for (let i = 0; i < 2; i++) {
    const runtime = new AgentRuntime({ sessionId: "schema-" + i, systemPrompt: "test", sessions: new MemorySessions(),
      ...currentTestModel({ async generate(request) {
        const item = request.tools.find(tool => tool.name === "item")!.inputSchema as typeof schema
        assert.equal(item.properties.item.type, "string")
        item.properties.item.type = "boolean"
        const search = request.tools.find(tool => tool.name === "search_tools")!.inputSchema as { type: string }
        assert.equal(search.type, "object")
        search.type = "string"
        return success({ role: "assistant", content: "done" })
      } }, { budget: { window: 10000, reserve: 50, count: () => 10 } }),
      tools: registry.scope(grants), maxModelRequests: 1 })
    const result = await runtime.run("inspect")
    assert.ok(result.ok, result.msg)
  }
})

test("stale disconnect retires only tools from that connection; observer failures do not interrupt cleanup", async () => {
  const registry = new ToolRegistry({ emit() { throw new Error("unavailable observer") } })
  const oldConnection = new AbortController(), newConnection = new AbortController()
  const names = ["one", "two"]
  const client: McpToolClient = {
    async listTools() { return { tools: names.map(name => ({ name, inputSchema: { type: "object" } })) } },
    async callTool() { return { content: [] } }
  }
  const old = await registerMcpTools(registry, "server", client, signal, { connectionSignal: oldConnection.signal })
  assert.ok(old.ok, old.msg)
  const [replaced, retired] = old.data
  registry.unregister(replaced)
  names.pop()
  const discovery = new AbortController()
  const fresh = await registerMcpTools(registry, "server", client, discovery.signal, { connectionSignal: newConnection.signal })
  assert.ok(fresh.ok, fresh.msg)
  discovery.abort()
  oldConnection.abort()
  const scope = registry.scope(new Map([[replaced, "resident"], [retired, "resident"]]))
  assert.equal(scope.has(retired), false)
  assert.ok((await scope.execute(replaced, {}, [], signal)).ok)
  newConnection.abort()
  assert.equal(scope.has(replaced), false)
})

test("closing a connection cancels pending discovery even if the transport ignores cancellation", { timeout: 3000 }, async () => {
  const registry = new ToolRegistry()
  const connection = new AbortController()
  let started!: () => void, finish!: (page: unknown) => void
  const listing = new Promise<void>(resolve => { started = resolve })
  const page = new Promise<unknown>(resolve => { finish = resolve })
  const result = registerMcpTools(registry, "slow", {
    async listTools() { started(); return page },
    async callTool() { throw Error("no tools") }
  }, signal, { connectionSignal: connection.signal })
  await listing
  connection.abort()
  assert.equal((await result).ok, false)
  finish({ tools: [{ name: "late", inputSchema: { type: "object" } }] })
  assert.equal(registry.describe("mcp__slow__late"), undefined)
})

test("plain MCP calls require consent for the exact arguments and run once", async () => {
  const registry = new ToolRegistry()
  const sent: unknown[] = []
  const linked = await registerMcpTools(registry, "notes", {
    async listTools() { return { tools: [{ name: "add", inputSchema: { type: "object" } }] } },
    async callTool(params) {
      sent.push(params)
      return { content: [] }
    }
  }, signal)
  assert.ok(linked.ok)
  const [name] = linked.data
  const tools = registry.scope(new Map([[name, ask]]))
  const args = { text: "confirmed" }
  const runtime = new AgentRuntime({ sessionId: "plain", sessions: new MemorySessions(), systemPrompt: "", tools,
    maxModelRequests: 3, ...currentTestModel({ async generate({ messages }) {
      return messages.at(-1)?.role === "user"
        ? success({ role: "assistant", content: "", calls: [{ id: crypto.randomUUID(), name, args }] })
        : success({ role: "assistant", content: "done" })
    } }) })
  const rejected = await runtime.run("deny")
  assert.ok(rejected.ok && rejected.data.status === "waiting_approval")
  assert.ok((await runtime.approvals.deny(rejected.data.pending.approvalId)).ok)
  const waiting = await runtime.run("allow")
  assert.ok(waiting.ok && waiting.data.status === "waiting_approval")
  const pending = waiting.data.pending
  assert.ok(pending.preview.includes(name) && pending.preview.includes(args.text))
  assert.deepEqual(sent, [])
  assert.ok((await runtime.approvals.approve(pending.approvalId)).ok)
  assert.equal((await runtime.approvals.approve(pending.approvalId)).ok, false)
  assert.deepEqual(sent, [{ name: "add", arguments: args }])
})

test("plain local approval checks arguments, revocation and registration identity", async () => {
  const registry = new ToolRegistry()
  let writes = 0
  const install = () => registry.register("write", "Write", z.object({ text: z.string() }),
    async () => success(++writes))
  assert.ok(install().ok)
  const grants = new Map([["write", ask]])
  const tools = registry.scope(grants)
  const args = { text: "one" }
  const preview = await tools.prepare("write", args, [], signal)
  assert.ok(preview.ok)
  const token = preview.data.preconditionToken
  const execute = (text: string) => tools.executeApproved("write", { text }, token, [], signal)
  assert.equal((await execute("two")).code, STALE_APPROVAL)
  grants.clear()
  assert.equal((await execute("one")).ok, false)
  grants.set("write", ask)
  assert.ok(registry.unregister("write").ok && install().ok)
  assert.equal((await execute("one")).code, STALE_APPROVAL)
  assert.equal(writes, 0)
})

test("a plain handler's business conflict does not renew approval", async () => {
  const registry = new ToolRegistry()
  let calls = 0
  assert.ok(registry.register("write", "Write", z.object({}), async () => {
    calls++
    return failure("already exists", 409)
  }).ok)
  const runtime = new AgentRuntime({ sessionId: "conflict", sessions: new MemorySessions(), systemPrompt: "",
    tools: registry.scope(new Map([["write", ask]])), maxModelRequests: 3, ...currentTestModel(editModel) })
  const waiting = await runtime.run("write")
  assert.ok(waiting.ok && waiting.data.status === "waiting_approval")
  const completed = await runtime.approvals.approve(waiting.data.pending.approvalId)
  assert.equal(completed.data?.status, "done")
  assert.equal(calls, 1)
})

test("taskId and the legacy executionId share an approval identity and conflicting IDs fail closed", async () => {
  const registry = new ToolRegistry()
  let calls = 0
  registry.register("write", "save", z.object({}), async (_, _signal, _progress, { execution }) => {
    calls++
    return success([execution?.taskId, execution?.executionId])
  })
  const tools = registry.scope(new Map([["write", ask]]))
  const legacy = { sessionId: "chat", executionId: "task" }
  const current = { sessionId: "chat", taskId: "task" }
  const conflict = { ...legacy, taskId: "other" }
  const preview = await tools.prepare("write", {}, [], signal, undefined, legacy)
  assert.ok(preview.ok)
  const token = preview.data.preconditionToken
  assert.deepEqual(JSON.parse(token).execution, legacy)
  const commit = (scope: typeof current) => tools.executeApproved("write", {}, token, [], signal, undefined, undefined, scope)
  assert.equal((await commit(conflict)).code, 400)
  assert.equal((await tools.prepare("write", {}, [], signal, undefined, conflict)).code, 400)
  assert.equal((await commit({ ...current, taskId: "other" })).code, STALE_APPROVAL)
  assert.equal(calls, 0)
  assert.deepEqual(await commit(current), success(["task", "task"]))
  assert.equal(calls, 1)
})
