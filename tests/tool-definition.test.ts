import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import {
  liveAccess, discoverMcpTools, EventBus, failure, MemoryLock, MemoryStorage, registerMcpTools, Smith,
  StoredSessions, success, ToolRegistry, type GrantRule, type DispatchContext, type TaskOutcome, type ModelRequest, type Result,
  type ToolCall, type ToolDefinition
} from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

const signal = new AbortController().signal
const ask = { permission: "ask", visibility: "resident" } as const
const inputSchema = z.object({ word: z.string().trim().min(1), level: z.number().default(1) })
function good<T>(result: Result<T>) { assert.ok(result.ok, result.msg); return result.data }
function fixture(calls: ToolCall[], registry = new ToolRegistry()) {
  const events: string[] = [], requests: ModelRequest[] = []
  const storage = new MemoryStorage(), owner = new MemoryLock()
  const grants = new Map<string, GrantRule>(calls.map(call => [call.name, ask]))
  const reopen = () => {
    const smith = new Smith({ registry, sessions: new StoredSessions(storage, undefined, owner),
      ...currentTestModel({ async generate(request) {
        requests.push(request)
        return calls.length && request.messages.at(-1)?.role === "user" ? success({ role: "assistant", content: "", calls })
          : success({ role: "assistant", content: "done" })
      } }) })
    smith.events.subscribe(event => {
      if (event.type.startsWith("tool_") || event.type === "suspended") events.push(event.type)
    })
    return smith.open({ sessionId: "session", systemPrompt: "", tools: liveAccess(registry, grants), allowToolDiscovery: false, allowAskUser: false })
  }
  return { registry, reopen, events, requests, grants }
}
function call(name: string, args: ToolCall["args"], id = "call"): ToolCall { return { id, name, args } }

function approval(outcome: TaskOutcome) {
  assert.ok(outcome.status === "suspended" && outcome.suspension.reason === "approval")
  return outcome.suspension
}
function context(extra: Partial<DispatchContext> = {}): DispatchContext {
  return { task: { sessionId: "s", taskId: "task" }, signal, operationId: "op", expanded: [],
    approvalRules: [], progress() {}, expand() {}, ...extra }
}

const lookup: ToolDefinition<z.output<typeof inputSchema>, { label: string }> = {
  name: "lookup", title: "查询单词", description: "Lookup", readOnly: true, capabilities: ["network"],
  inputSchema, outputSchema: z.object({ label: z.string() }),
  execute({ word, level }, ctx) {
    ctx.signal.throwIfAborted()
    return success({ label: word.toUpperCase() + level.toFixed(0) })
  }
}

test("register and registerGroup accept plain definitions with independent Zod input types", async () => {
  const registry = new ToolRegistry()
  good(registry.register({
    name: "count", description: "Count", readOnly: true,
    inputSchema: z.object({ word: z.string().trim().transform(word => word.length) }),
    outputSchema: z.number().transform(n => n.toFixed()),
    execute: ({ word }) => success(word + 1)
  }))
  const group = good(registry.registerGroup({ category: "words", tools: [lookup, {
    name: "round", description: "Round", readOnly: true,
    inputSchema: z.object({ value: z.number(), digits: z.number().default(2) }),
    outputSchema: z.string(),
    execute: ({ value, digits }) => success(value.toFixed(digits))
  }] }))
  const access = good(registry.access({ categories: { words: "resident" }, tools: { count: "resident" } }))
  const dispatcher = good(registry.dispatcher(access))
  const run = (name: string, args: ToolCall["args"]) => dispatcher.dispatch(call(name, args), context())
  assert.deepEqual(await run("count", { word: " book " }), { kind: "done", result: success("5") })
  assert.deepEqual(await run("lookup", { word: " book " }), { kind: "done", result: success({ label: "BOOK1" }) })
  assert.deepEqual(await run("round", { value: 1.256 }), { kind: "done", result: success("1.26") })
  group.dispose()
  assert.deepEqual(registry.list().map(tool => tool.name), ["count"])
})

test("a local group installs atomically, advertises only model fields and disposes only its installation", async () => {
  const events = new EventBus()
  const registry = new ToolRegistry(events)
  const snapshots: string[][] = []
  events.subscribe(() => snapshots.push(registry.list("words").map(tool => tool.name)))
  const write: ToolDefinition<{ n: number }> = {
    name: "save", description: "Save", idempotent: true, inputSchema: z.object({ n: z.number() }),
    prepare({ n }) { return success({ preview: String(n), preconditionToken: "r1" }) },
    executeApproved({ n }, token) { return success({ n, token }) }
  }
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
    approvalKind: "invocation" })
  assert.equal(registry.describe("save")?.approvalKind, "conditional")
  assert.deepEqual(Object.keys(good(registry.access({})).tools), [])
  const rules = { categories: { words: ask } }
  const grants = good(registry.access(rules))
  const dispatcher = good(registry.dispatcher(grants))
  assert.equal(grants.tools.lookup.permission, "ask")
  assert.deepEqual(good(registry.dispatcher({ ...grants, planOnly: true })).describe([]).map(t => t.spec.name), ["lookup"])
  assert.equal(good(registry.access(rules, { allowNetwork: false })).tools.lookup, undefined)
  assert.deepEqual(Object.keys(dispatcher.describe([])[0].spec).sort(), ["description", "inputSchema", "name"])
  good(registry.unregister("lookup"))
  good(registry.register(lookup))
  installed.dispose()
  installed.dispose()
  assert.deepEqual(dispatcher.describe([]), [])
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
  good(registry.register({ name: "add", description: "Add", idempotent: true, inputSchema, execute(args) { saved.push(args); return success(1) } }))
  const first = good(await reopen().send("save"))
  assert.equal(approval(first).callId, "valid")
  assert.match(approval(first).preview, /"word": "apple"/)
  assert.match(approval(first).preview, /"level": 1/)
  assert.doesNotMatch(approval(first).preview, /unused/)
  assert.deepEqual(saved, [])
  assert.deepEqual(events, ["tool_call", "tool_result", "tool_call", "suspended"])
  assert.equal(good(await reopen().command({ kind: "approve", callId: approval(first).callId })).status, "done")
  assert.deepEqual(saved, [{ word: "apple", level: 1 }])
  assert.deepEqual(events.slice(-2), ["tool_start", "tool_result"])
  assert.deepEqual(requests[0].tools.map(t => t.name), ["add"])
})

for (const withPreview of [true, false]) test("normalized refusals survive restart, withPreview=" + withPreview, async () => {
  const { registry, reopen, events } = fixture([
    call("add", { word: "apple" }, "one"), call("add", { word: " apple " }, "trim"),
    call("add", { level: 1, word: "apple", ignored: 1 }, "defaults"), call("add", { word: "pear" }, "other")
  ])
  const commits: string[] = []
  const common = { name: "add", idempotent: true, description: "Add", inputSchema }
  if (withPreview) good(registry.register({
    ...common,
    prepare({ word }, ctx) {
      assert.equal(ctx.task.sessionId, "session")
      assert.ok(ctx.task.taskId && !("sessionId" in ctx))
      assert.ok(!("invoke" in ctx))
      return success({ preview: word, preconditionToken: "r1" })
    },
    executeApproved({ word }, token, ctx) {
      assert.ok(ctx.task.taskId && !("taskId" in ctx))
      assert.equal(ctx.task.sessionId, "session")
      assert.ok(ctx.operationId && !ctx.signal.aborted)
      assert.equal(token, "r1")
      ctx.reportProgress("writing")
      return success(commits.push(word))
    }
  }))
  else good(registry.register({ ...common, execute: ({ word }) => success(commits.push(word)) }))
  const pending = good(await reopen().send("save"))
  const next = good(await reopen().command({ kind: "deny", callId: approval(pending).callId }))
  assert.equal(approval(next).callId, "other")
  assert.deepEqual(commits, [])
  assert.equal(good(await reopen().command({ kind: "approve", callId: approval(next).callId })).status, "done")
  assert.deepEqual(commits, ["pear"])
  assert.equal(events.filter(type => type === "suspended").length, 2)
  assert.equal(events.filter(type => type === "tool_start").length, 1)
  if (withPreview) assert.deepEqual(events.slice(-3), ["tool_start", "tool_progress", "tool_result"])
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
  assert.equal(good(await reopen().send("test")).status, "done")
  assert.deepEqual(events, ["tool_call", "tool_result"])
  assert.equal(calls, 0)
  const dispatcher = good(registry.dispatcher(good(registry.access({ tools: { [name]: "resident" } }))))
  const invalid = await dispatcher.dispatch(call(name, {}), context())
  assert.ok(invalid.kind === "done" && !invalid.result.ok)
  assert.equal(calls, 0)
})

test("direct guards parse once, isolate preview mutation and bind approval to normalized arguments", async () => {
  const registry = new ToolRegistry()
  let parses = 0
  const schema = z.object({ value: z.string().trim().transform(v => { parses++; return v }) })
  const commits: string[] = []
  good(registry.register({ name: "write", description: "Save", inputSchema: schema, idempotent: true,
    prepare(input) {
      input.value = "changed"
      return success({ preview: "commit", preconditionToken: "same-revision" })
    },
    executeApproved(input) { return success(commits.push(input.value)) }
  }))
  const direct = good(registry.dispatcher(good(registry.access({ tools: { write: "resident" } }))))
  await direct.dispatch(call("write", { value: "first" }), context())
  assert.equal(parses, 1)
  assert.deepEqual(commits, ["first"])
  const tools = good(registry.dispatcher(good(registry.access({ tools: { write: ask } }))))
  const first = await tools.dispatch(call("write", { value: "next" }), context())
  assert.ok(first.kind === "approval")
  const approved = context({ approvedToken: first.preview.token })
  assert.equal((await tools.dispatch(call("write", { value: "wrong" }), approved)).kind, "approval")
  await tools.dispatch(call("write", { value: " next " }), approved)
  assert.deepEqual(commits, ["first", "next"])
})

test("output contracts apply to direct, approved and recovered results while preserving business failures", async () => {
  const registry = new ToolRegistry()
  let response = success<unknown>({ secret: "hidden" })
  const definition: ToolDefinition = { name: "check", description: "Check", inputSchema: z.object({}),
    outputSchema: z.object({ n: z.number() }), execute: () => response,
    checkOutcome: async () => success({ status: "completed", result: response }) }
  good(registry.register(definition))
  const direct = good(registry.dispatcher(good(registry.access({ tools: { check: "resident" } }))))
  const tools = good(registry.dispatcher(good(registry.access({ tools: { check: ask } }))))
  const request = call("check", {})
  const p = await tools.dispatch(request, context())
  assert.ok(p.kind === "approval")
  for (const out of [await direct.dispatch(request, context()), await tools.dispatch(request, context({ approvedToken: p.preview.token }))]) {
    assert.ok(out.kind === "done")
    assert.equal(out.result.code, 422)
    assert.doesNotMatch(out.result.msg, /hidden|secret/)
  }
  const receipt = good(await tools.checkOutcome(request, context()))
  assert.ok(receipt.status === "completed" && receipt.result.code === 422)
  response = failure("business", 423)
  assert.deepEqual(await direct.dispatch(request, context()), { kind: "done", result: response })
  response = success({ n: 2, private: true })
  assert.deepEqual(await direct.dispatch(request, context()), { kind: "done", result: success({ n: 2 }) })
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
  assert.equal(good(await runtime.send("go")).status, "done")
  for (const request of requests) assert.deepEqual(request.tools.map(tool => tool.name), ["resident"])
  assert.ok(!events.includes("tool_start"))
  const results = requests.at(-1)!.messages.filter(m => m.role === "tool")
  assert.equal(results.length, 4)
  assert.ok(results.every(m => !m.result.ok))
})

test("a host with no registered tools can run with an empty model inventory", async () => {
  const { reopen, requests } = fixture([])
  const runtime = reopen()
  const result = await runtime.send("go")
  assert.equal(result.ok, true, result.msg)
  assert.deepEqual(requests[0].tools, [])
})

test("a re-entrant event cannot run a newly revoked tool", async () => {
  const registry = new ToolRegistry()
  const grants = new Map<string, GrantRule>([["read", "resident"]])
  let calls = 0
  good(registry.register({ name: "read", description: "Read", readOnly: true, inputSchema: z.object({}), execute: () => success(++calls) }))
  const tools = good(registry.dispatcher(liveAccess(registry, grants)))
  const result = await tools.dispatch(call("read", {}), context({ onStart() { grants.clear() } }))
  assert.ok(result.kind === "done" && !result.result.ok)
  assert.equal(calls, 0)
})

test("a changed transform invalidates the consent even if the guard displays the same label and target", async () => {
  const { registry, reopen } = fixture([call("write", { word: "apple" })])
  let language = "en"
  const saved: string[] = []
  good(registry.register({
    name: "write", description: "Save", idempotent: true,
    inputSchema: z.object({ word: z.string().transform(value => language + "/" + value) }),
    prepare() { return success({ preview: "Save", preconditionToken: "unchanged" }) },
    executeApproved({ word }) { return success(saved.push(word)) }
  }))
  const first = good(await reopen().send("go"))
  language = "fr"
  const renewed = good(await reopen().command({ kind: "approve", callId: approval(first).callId }))
  assert.notEqual(approval(renewed).token, approval(first).token)
  assert.deepEqual(saved, [])
  good(await reopen().command({ kind: "approve", callId: approval(renewed).callId }))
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
  const dispatcher = good(registry.dispatcher(good(registry.access({ tools: { [name]: "resident" } }))))
  const result = await dispatcher.dispatch(call(name, { word: "apple" }), context())
  assert.ok(result.kind === "done" && result.result.ok)
  assert.deepEqual([validations, calls], [1, 1])
  const [standalone] = good(await discoverMcpTools("demo", client, signal, compile))
  assert.equal(standalone.inputSchema.safeParse({}).success, false)
  assert.deepEqual([validations, calls], [2, 1])
})

test("a read-only ordinary tool with a category ask grant still requires approval", async () => {
  const registry = new ToolRegistry()
  good(registry.registerGroup({ category: "vocabulary", tools: [lookup] }))
  const tools = good(registry.dispatcher(good(registry.access({ categories: { vocabulary: ask } }))))
  const input = call("lookup", { word: " apple " })
  const pending = await tools.dispatch(input, context())
  assert.ok(pending.kind === "approval")
  assert.match(pending.preview.preview, /"word": "apple"/)
  assert.deepEqual(await tools.dispatch(input, context({ approvedToken: pending.preview.token })),
    { kind: "done", result: success({ label: "APPLE1" }) })
})

test("remember only a successful approval, bound to the validated target and tool installation", async () => {
  const registry = new ToolRegistry()
  const write: ToolDefinition<{ mountId: string }> = {
    name: "store", description: "Store", idempotent: true, inputSchema: z.object({ mountId: z.string().trim() }),
    execute: ({ mountId }) => mountId === "bad" ? failure("write failed") : success(null)
  }
  const open = () => good(registry.dispatcher(good(registry.access({ tools: { store: ask } }))))
  good(registry.register(write))
  const tools = open()
  const input = call("store", { mountId: " home " })
  const preview = await tools.dispatch(input, context())
  assert.ok(preview.kind === "approval")
  const approve = { approvedToken: preview.preview.token, remember: true }
  assert.equal((await tools.dispatch(input, context({ ...approve, operationId: "other" }))).kind, "approval")
  const saved = await tools.dispatch(input, context(approve))
  assert.ok(saved.kind === "done" && saved.result.ok && saved.approvalRule)
  const remembered = context({ approvalRules: [saved.approvalRule] })
  assert.equal((await tools.dispatch(call("store", { mountId: "home" }), remembered)).kind, "done")
  const bad = call("store", { mountId: "bad" })
  const beforeFailure = await tools.dispatch(bad, remembered)
  assert.ok(beforeFailure.kind === "approval")
  const failed = await tools.dispatch(bad, context({ approvedToken: beforeFailure.preview.token, remember: true }))
  assert.ok(failed.kind === "done" && !failed.result.ok && !failed.approvalRule)
  good(registry.unregister(write.name))
  good(registry.register(write))
  assert.equal((await open().dispatch(input, remembered)).kind, "approval")
})

test("capability restrictions apply to live access, discovery and receipt hooks too", async () => {
  const registry = new ToolRegistry()
  good(registry.register({ ...lookup, receipt: () => "private" }))
  const access = liveAccess(registry, new Map([[lookup.name, "discoverable" as const]]))
  const tools = good(registry.dispatcher({ ...access, allowNetwork: false }))
  assert.deepEqual(tools.describe(["lookup"]), [])
  const result = await tools.dispatch(call("lookup", { word: "one" }), context({ expanded: ["lookup"] }))
  assert.ok(result.kind === "done" && !result.result.ok)
  assert.equal(tools.receipt("lookup", {}, success(null)), undefined)
})

test("an empty MCP catalog is valid and custom remote preconditions use the same contract", async () => {
  const registry = new ToolRegistry()
  const client = { async listTools() { return { tools: [] } }, async callTool() { throw Error("unexpected remote call") } }
  assert.deepEqual(good(await registerMcpTools(registry, "empty", client, signal)), [])
  const [name] = good(await registerMcpTools(registry, "books", {
    ...client, async listTools() { return { tools: [{ name: "store", inputSchema: { type: "object" } }] } }
  }, signal, { approvalFor: () => ({
    revision: "books/v1",
    prepare: () => success({ preview: "Save", preconditionToken: "a" }),
    executeApproved: (_args, token) => success(token)
  }) }))
  const tools = good(registry.dispatcher(good(registry.access({ tools: { [name]: ask } }))))
  const request = call(name, {})
  const preview = await tools.dispatch(request, context())
  assert.ok(preview.kind === "approval")
  const result = await tools.dispatch(request, context({ approvedToken: preview.preview.token }))
  assert.ok(result.kind === "done" && result.result.data === "a")
})

test("invalid JS metadata cannot silently enable side effects or bypass ask", () => {
  const registry = new ToolRegistry()
  for (const bad of [{ name: undefined }, { title: 42 }, { readOnly: "false" }, { capabilities: ["misspelled"] },
    { idempotent: "yes" }, { planSafe: 1 }, { checkOutcome: true }]) {
    assert.equal(registry.register({ ...lookup, ...bad } as unknown as ToolDefinition).ok, false)
  }
  good(registry.register(lookup))
  const grants = new Map([["lookup", { visibility: "resident", permission: "aks" } as unknown as GrantRule]])
  assert.deepEqual(good(registry.dispatcher(liveAccess(registry, grants))).describe([]), [])
})
