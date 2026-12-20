import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import {
  createToolGrants, defineTool, discoverMcpTools, EventBus, failure, MemoryOwnership, MemoryStorage, registerMcpTools, Smith,
  STALE_APPROVAL, StoredSessions, success, ToolRegistry, type Grant, type ModelRequest, type Result,
  type ToolCall, type ToolDefinition
} from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

const signal = new AbortController().signal
const ask = { permission: "ask", visibility: "resident" } as const
const inputSchema = z.object({ word: z.string().trim().min(1), level: z.number().default(1) })
function good<T>(result: Result<T>) { assert.ok(result.ok, result.msg); return result.data }
function fixture(calls: ToolCall[], registry = new ToolRegistry()) {
  const events: string[] = [], requests: ModelRequest[] = []
  const storage = new MemoryStorage(), owner = new MemoryOwnership()
  const grants = new Map<string, Grant>(calls.map(call => [call.name, ask]))
  const reopen = () => {
    const smith = new Smith({ registry, sessions: new StoredSessions(storage, undefined, owner),
      ...currentTestModel({ async generate(request) {
        requests.push(request)
        return calls.length && request.messages.at(-1)?.role === "user" ? success({ role: "assistant", content: "", calls })
          : success({ role: "assistant", content: "done" })
      } }) })
    smith.events.subscribe(event => {
      if (event.type.startsWith("tool_") || event.type === "waiting_approval") events.push(event.type)
    })
    return smith.open({ sessionId: "session", systemPrompt: "", grants, allowToolDiscovery: false, allowAskUser: false })
  }
  return { registry, reopen, events, requests, grants }
}
function call(name: string, args: unknown, id = "call"): ToolCall { return { id, name, args } }

const lookup = defineTool({
  name: "lookup", title: "查询单词", description: "Lookup", readOnly: true, capabilities: ["network"],
  inputSchema, outputSchema: z.object({ label: z.string() }),
  execute({ word, level }, ctx) {
    ctx.signal.throwIfAborted()
    return success({ label: word.toUpperCase() + level.toFixed(0) })
  }
})

test("a local group installs atomically, advertises only model fields and disposes only its installation", async () => {
  const events = new EventBus()
  const registry = new ToolRegistry(events)
  const snapshots: string[][] = []
  events.subscribe(() => snapshots.push(registry.list("words").map(tool => tool.name)))
  const write = defineTool({
    name: "save", description: "Save", inputSchema: z.object({ n: z.number() }),
    prepare({ n }) { return success({ preview: String(n), preconditionToken: "r1" }) },
    executeApproved({ n }, token) { return success({ n, token }) }
  })
  for (const invalid of ["", "  ", "has space", "x".repeat(65), "expand_tool", "lookup"]) {
    assert.equal(registry.registerGroup({ category: "words", tools: [lookup, { ...write, name: invalid }] }).ok, false)
    assert.equal(registry.describe("lookup"), undefined)
  }
  assert.equal(registry.registerGroup({ category: "words", tools: [lookup, { ...write, category: "other" }] }).ok, false)
  assert.equal(registry.registerGroup({ category: "words", tools: [] }).ok, false)
  assert.deepEqual(snapshots, [])
  const installed = good(registry.registerGroup({ category: "words", tools: [lookup, write] }))
  assert.deepEqual(snapshots, [["lookup", "save"], ["lookup", "save"]])
  assert.deepEqual(registry.describe("lookup"), { name: "lookup", title: "查询单词", description: "Lookup",
    category: "words", source: { kind: "local" }, capabilities: ["network"], readOnly: true,
    approvalKind: "invocation", supportsApproval: true })
  assert.equal(registry.describe("save")?.approvalKind, "conditional")
  assert.equal(registry.scope(new Map()).permission("lookup"), "deny")
  const grants = createToolGrants(registry, { categories: { words: ask }, tools: { save: ask } })
  const scope = registry.scope(grants)
  assert.equal(scope.permission("lookup"), "ask")
  assert.equal(scope.forPlan().permission("save"), "deny")
  assert.equal(registry.scope(grants, { allowNetwork: false }).permission("lookup"), "deny")
  assert.equal(scope.search("查询")[0].name, "lookup")
  assert.deepEqual(Object.keys(scope.visible([])[0]).sort(), ["description", "inputSchema", "name"])
  good(registry.unregister("lookup"))
  good(registry.register(lookup))
  installed.dispose()
  installed.dispose()
  assert.equal(scope.permission("lookup"), "deny")
  assert.equal(registry.describe("lookup")?.category, "other")
  assert.equal(registry.describe("save"), undefined)
  const again = good(registry.registerGroup({ category: "words", tools: [write] }))
  installed.dispose()
  assert.equal(registry.describe("save")?.category, "words")
  again.dispose()
})

test("ordinary approvals validate before any prompt and show only parsed arguments", async () => {
  const { registry, reopen, events, requests } = fixture([call("add", { word: " " }, "bad"),
    call("add", { word: " apple ", unused: true }, "valid")])
  const saved: unknown[] = []
  good(registry.register("add", "Add", inputSchema, async args => { saved.push(args); return success(1) }))
  const first = good(await reopen().run("save"))
  assert.ok(first.status === "waiting_approval")
  assert.equal(first.pending.call.id, "valid")
  assert.match(first.pending.preview, /"word": "apple"/)
  assert.match(first.pending.preview, /"level": 1/)
  assert.doesNotMatch(first.pending.preview, /unused/)
  assert.deepEqual(saved, [])
  assert.deepEqual(events, ["tool_call", "tool_result", "tool_call", "waiting_approval"])
  assert.equal(good(await reopen().approvals.approve(first.pending.approvalId)).status, "done")
  assert.deepEqual(saved, [{ word: "apple", level: 1 }])
  assert.deepEqual(events.slice(-2), ["tool_start", "tool_result"])
  assert.deepEqual(requests[0].tools.map(t => t.name), ["add"])
})

for (const guarded of [true, false]) test("normalized refusals survive restart, guarded=" + guarded, async () => {
  const { registry, reopen, events } = fixture([
    call("add", { word: "apple" }, "one"), call("add", { word: " apple " }, "trim"),
    call("add", { level: 1, word: "apple", ignored: 1 }, "defaults"), call("add", { word: "pear" }, "other")
  ])
  const commits: string[] = []
  const common = { name: "add", description: "Add", inputSchema }
  if (guarded) good(registry.register(defineTool({
    ...common,
    prepare({ word }, ctx) {
      assert.equal(ctx.sessionId, "session")
      assert.ok(ctx.taskId)
      assert.ok(!("invoke" in ctx))
      return success({ preview: word, preconditionToken: "r1" })
    },
    executeApproved({ word }, token, ctx) {
      assert.equal(ctx.taskId, ctx.execution?.taskId)
      assert.equal(ctx.sessionId, "session")
      assert.ok(ctx.operationId && !ctx.signal.aborted)
      assert.equal(token, "r1")
      ctx.reportProgress("writing")
      return success(commits.push(word))
    }
  })))
  else good(registry.register(defineTool({ ...common, execute: ({ word }) => success(commits.push(word)) })))
  const pending = good(await reopen().run("save"))
  assert.ok(pending.status === "waiting_approval")
  const next = good(await reopen().approvals.deny(pending.pending.approvalId))
  assert.ok(next.status === "waiting_approval")
  assert.equal(next.pending.call.id, "other")
  assert.deepEqual(commits, [])
  assert.equal(good(await reopen().approvals.approve(next.pending.approvalId)).status, "done")
  assert.deepEqual(commits, ["pear"])
  assert.equal(events.filter(type => type === "waiting_approval").length, 2)
  assert.equal(events.filter(type => type === "tool_start").length, 1)
  if (guarded) assert.deepEqual(events.slice(-3), ["tool_start", "tool_progress", "tool_result"])
})

test("MCP arguments are checked locally before consent and dispatch", async () => {
  const registry = new ToolRegistry()
  let calls = 0
  const [name] = good(await registerMcpTools(registry, "demo", {
    async listTools() { return { tools: [{ name: "add", inputSchema: {
      type: "object", properties: { word: { type: "string", minLength: 1 } }, required: ["word"]
    } }] } },
    async callTool() { calls++; return { content: [] } }
  }, signal))
  const { reopen, events } = fixture([call(name, { word: "" })], registry)
  assert.equal(good(await reopen().run("test")).status, "done")
  assert.deepEqual(events, ["tool_call", "tool_result"])
  assert.equal(calls, 0)
  assert.equal((await registry.scope(new Map([[name, "resident"]])).execute(name, {}, [], signal)).ok, false)
  assert.equal(calls, 0)
})

test("direct guards parse once, isolate preview mutation and bind approval to normalized arguments", async () => {
  const registry = new ToolRegistry()
  let parses = 0
  const schema = z.object({ value: z.string().trim().transform(v => { parses++; return v }) })
  const commits: string[] = []
  good(registry.registerGuarded("write", "Save", schema, {
    async prepare(input) {
      input.value = "changed"
      return success({ preview: "commit", preconditionToken: "same-revision" })
    },
    async executeApproved(input) { return success(commits.push(input.value)) }
  }))
  const tools = registry.scope(new Map([["write", "resident"]]))
  good(await tools.execute("write", { value: "first" }, [], signal))
  assert.equal(parses, 1)
  assert.deepEqual(commits, ["first"])
  const token = good(await tools.prepare("write", { value: "next" }, [], signal)).preconditionToken
  assert.equal((await tools.executeApproved("write", { value: "wrong" }, token, [], signal)).code, STALE_APPROVAL)
  good(await tools.executeApproved("write", { value: " next " }, token, [], signal))
  assert.deepEqual(commits, ["first", "next"])
})

test("output contracts apply to direct, nested, approved and recovered results while preserving business failures", async () => {
  const registry = new ToolRegistry()
  const invoke = async (result: Result<unknown>) => result
  let response = success<unknown>({ secret: "hidden" })
  const definition: ToolDefinition = { name: "check", description: "Check", inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }), execute: () => invoke(response) }
  good(registry.register(definition))
  good(registry.register(defineTool({ name: "outer", description: "Nested", inputSchema: z.object({}),
    execute: (_args, ctx) => ctx.invoke("check", {}) })))
  const tools = registry.scope(new Map([["check", "resident"], ["outer", "resident"]]))
  const token = good(await tools.prepare("check", {}, [], signal)).preconditionToken
  for (const result of [await tools.execute("check", {}, [], signal), await tools.execute("outer", {}, [], signal),
    await tools.executeApproved("check", {}, token, [], signal)]) {
    assert.equal(result.code, 422)
    assert.doesNotMatch(result.msg, /hidden|secret/)
  }
  good(registry.registerOutcomeCheck("check", async () => success({ status: "completed", result: response })))
  const receipt = good(await tools.checkOutcome("check", {}, "op", signal))
  assert.ok(receipt.status === "completed" && receipt.result.code === 422)
  response = failure("business", 423)
  assert.deepEqual(await tools.execute("check", {}, [], signal), response)
  response = success({ n: 2, private: true })
  assert.deepEqual(good(await tools.execute("check", {}, [], signal)), { n: 2 })
})

test("disabled discovery rejects unsolicited calls, and denied or invalid calls never emit tool_start", async () => {
  const { registry, reopen, events, requests, grants } = fixture([
    call("search_tools", {}, "search"), call("expand_tool", { name: "lookup" }, "expand"),
    call("lookup", { word: "a" }, "hidden"), call("ask_user", {}, "question")
  ])
  good(registry.register(lookup))
  good(registry.register({ ...lookup, name: "resident" }))
  grants.clear()
  grants.set("resident", "resident")
  grants.set("lookup", "discoverable")
  const runtime = reopen()
  assert.deepEqual(runtime.listTools().map(tool => tool.name), ["lookup", "resident"])
  assert.equal(good(await runtime.run("go")).status, "done")
  for (const request of requests) assert.deepEqual(request.tools.map(tool => tool.name), ["resident"])
  assert.ok(!events.includes("tool_start"))
  const results = requests.at(-1)!.messages.filter(m => m.role === "tool")
  assert.equal(results.length, 4)
  assert.ok(results.every(m => !m.result.ok))
})

test("a host with no registered tools can run with an empty model inventory", async () => {
  const { reopen, requests } = fixture([])
  const runtime = reopen()
  assert.deepEqual(runtime.listTools(), [])
  const result = await runtime.run("go")
  assert.equal(result.ok, true, result.msg)
  assert.deepEqual(requests[0].tools, [])
})

test("a re-entrant event cannot run a newly revoked tool and a failed pre-hook never starts work", async () => {
  const registry = new ToolRegistry()
  const grants = new Map<string, Grant>([["read", "resident"]])
  let allow = false, started = 0, calls = 0
  good(registry.register("read", "Read", z.object({}), async () => success(++calls), () => success(allow)))
  const invoke = () => registry.scope(grants).execute("read", {}, [], signal, undefined, "op", {
    sessionId: "s", taskId: "t", onStart() { started++; grants.clear() }
  })
  assert.equal((await invoke()).ok, false)
  assert.equal(started, 0)
  allow = true
  assert.equal((await invoke()).ok, false)
  assert.equal(started, 1)
  assert.equal(calls, 0)
})

test("a changed transform invalidates the consent even if the guard displays the same label and target", async () => {
  const { registry, reopen } = fixture([call("write", { word: "apple" })])
  let language = "en"
  const saved: string[] = []
  good(registry.register(defineTool({
    name: "write", description: "Save",
    inputSchema: z.object({ word: z.string().transform(value => language + "/" + value) }),
    prepare() { return success({ preview: "Save", preconditionToken: "unchanged" }) },
    executeApproved({ word }) { return success(saved.push(word)) }
  })))
  const first = good(await reopen().run("go"))
  assert.ok(first.status === "waiting_approval")
  language = "fr"
  const renewed = good(await reopen().approvals.approve(first.pending.approvalId))
  assert.ok(renewed.status === "waiting_approval")
  assert.notEqual(renewed.pending.approvalId, first.pending.approvalId)
  assert.deepEqual(saved, [])
  good(await reopen().approvals.approve(renewed.pending.approvalId))
  assert.deepEqual(saved, ["fr/apple"])
})

test("MCP direct calls validate once and public discovery callbacks also validate standalone inputs", async () => {
  let validations = 0, calls = 0
  const client = {
    async listTools() { return { tools: [{ name: "echo", inputSchema: { type: "object" } }] } },
    async callTool() { calls++; return { content: [] } }
  }
  const compile = () => (value: unknown) => {
    validations++
    return value && typeof value === "object" && "word" in value ? success(undefined) : failure("missing word")
  }
  const registry = new ToolRegistry()
  const [name] = good(await registerMcpTools(registry, "demo", client, signal, compile))
  good(await registry.scope(new Map([[name, "resident"]])).execute(name, { word: "apple" }, [], signal))
  assert.deepEqual([validations, calls], [1, 1])
  const [standalone] = good(await discoverMcpTools("demo", client, signal, compile))
  const result = await standalone.handler({}, signal, () => {}, { operationId: "op", invoke: async () => failure("unused") })
  assert.equal(result.ok, false)
  assert.deepEqual([validations, calls], [2, 1])
})

test("external JSON Schema catalogs reject invalid arguments before consent", async () => {
  const registry = new ToolRegistry()
  good(registry.registerCatalog([{ name: "external", description: "external", inputSchema: {
    type: "object", properties: { word: { type: "string", minLength: 1 } }, required: ["word"]
  }, handler: async args => success(args) }]))
  const scoped = registry.scope(new Map([["external", ask]]))
  assert.equal((await scoped.prepare("external", {}, [], signal)).ok, false)
  const input = { word: "apple", extra: true }
  const pending = good(await scoped.prepare("external", input, [], signal))
  assert.deepEqual(good(await scoped.executeApproved("external", input, pending.preconditionToken, [], signal)), input)
})
