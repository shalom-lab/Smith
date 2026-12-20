import test from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import {
  failure, narrowAccess, success, ToolRegistry, TOOL_ERRORS, MAX_RESULT_CHARS,
  type DispatchContext, type ToolCall, type ToolDefinition
} from "../src/index.js"
import { must } from "./fixtures/runtime.js"

const read: ToolDefinition<{ id: string }> = { name: "read", description: "读取", readOnly: true, inputSchema: z.object({ id: z.string() }), execute: async ({ id }) => success(id) }
const write: ToolDefinition = { name: "write", description: "写入", idempotent: true, inputSchema: z.object({}), execute: async () => success("w") }
const save: ToolDefinition<{ v: string }> = {
  name: "save", description: "保存", inputSchema: z.object({ v: z.string() }), checkOutcome: async () => success({ status: "unknown" }),
  prepare: async ({ v }) => success({ preview: "保存 " + v, preconditionToken: "t" }),
  executeApproved: async ({ v }, token) => token === "t" ? success("saved " + v) : failure("变了", TOOL_ERRORS.stalePreview)
}

function context(overrides: Partial<DispatchContext> = {}): DispatchContext {
  return {
    signal: new AbortController().signal, operationId: "op", task: { sessionId: "s", taskId: "t" },
    expanded: [], approvalRules: [], progress() {}, expand() {}, ...overrides
  }
}
const call = (name: string, args: ToolCall["args"] = {}): ToolCall => ({ id: "c", name, args })

test("注册时检查定义：名称、执行方式二选一、有副作用必须可重试或可核实、保留名", () => {
  const registry = new ToolRegistry()
  const bad = (def: unknown) => registry.register(def as ToolDefinition)
  assert.equal(bad({ name: "bad name", description: "x", inputSchema: z.object({}), readOnly: true, execute: async () => success(1) }).ok, false)
  assert.equal(bad({ name: "both", description: "x", inputSchema: z.object({}), readOnly: true, execute: async () => success(1),
    prepare: async () => success({ preview: "", preconditionToken: "" }), executeApproved: async () => success(1) }).ok, false)
  assert.equal(bad({ name: "unsafe", description: "x", inputSchema: z.object({}), execute: async () => success(1) }).ok, false)
  assert.equal(bad({ name: "ask_user", description: "x", inputSchema: z.object({}), readOnly: true, execute: async () => success(1) }).ok, false)
  assert.equal(bad({ ...read, receipt: "path" }).ok, false)
  assert.equal(registry.register(read).ok, true)
  assert.equal(registry.register(read).ok, false, "重名应被拒绝")
})

test("整批注册是原子的：任一项无效时一项都不注册", () => {
  const registry = new ToolRegistry()
  const broken = { ...write, name: "x y" } as ToolDefinition
  assert.equal(registry.registerGroup({ tools: [read, broken] }).ok, false)
  assert.equal(registry.get("read"), undefined)
})

test("连接结束时整批撤下该连接的工具，已构建的授权随之失效", async () => {
  const registry = new ToolRegistry()
  const connection = new AbortController()
  must(registry.registerGroup({ tools: [read], source: { kind: "mcp", namespace: "remote" }, connection: connection.signal }))
  const access = must(registry.access({ tools: { read: "resident" } }))
  const dispatcher = must(registry.dispatcher(access))
  connection.abort()
  assert.equal(registry.get("read"), undefined)
  const result = await dispatcher.dispatch(call("read", { id: "1" }), context())
  assert.equal(result.kind === "done" && result.result.code, TOOL_ERRORS.revoked)
})

test("按名称的规则优先于分类，按名称或分类配置的询问都必须生效", () => {
  const registry = new ToolRegistry()
  must(registry.registerGroup({ tools: [read, write], category: "files" }))
  must(registry.register(save))
  assert.equal(must(registry.access({ tools: { write: { visibility: "resident", permission: "ask" } } })).tools.write.permission, "ask")
  const byCategory = must(registry.access({ categories: { files: { visibility: "resident", permission: "ask" } } }))
  assert.equal(byCategory.tools.read?.permission, "ask")
  assert.equal(byCategory.tools.write.permission, "ask")
  const named = must(registry.access({ categories: { files: "resident" }, tools: { write: { visibility: "resident", permission: "deny" } } }))
  assert.equal(named.tools.write, undefined)
  assert.equal(named.tools.read?.visibility, "resident")
})

test("联网与删除能力受宿主策略限制", () => {
  const registry = new ToolRegistry()
  const fetcher: ToolDefinition = { name: "fetch", description: "联网", readOnly: true, capabilities: ["network"], inputSchema: z.object({}), execute: async () => success(1) }
  must(registry.register(fetcher))
  assert.equal(must(registry.access({ tools: { fetch: "resident" } }, { allowNetwork: false })).tools.fetch, undefined)
  assert.ok(must(registry.access({ tools: { fetch: "resident" } })).tools.fetch)
})

test("子任务的授权取父子交集，询问与可发现取更严格的一方", () => {
  const registry = new ToolRegistry()
  must(registry.registerGroup({ tools: [read, write, save] }))
  const parent = must(registry.access({ tools: { read: "discoverable", save: { visibility: "resident", permission: "ask" } } }))
  const child = must(registry.access({ tools: { read: "resident", write: "resident", save: "resident" } }))
  const narrowed = narrowAccess(parent, child)
  assert.deepEqual(Object.keys(narrowed.tools).sort(), ["read", "save"])
  assert.equal(narrowed.tools.read.visibility, "discoverable")
  assert.equal(narrowed.tools.save.permission, "ask")
})

test("分发器的错误：未开放 403、参数无效 400、工具抛错 500、超时 408", async () => {
  const registry = new ToolRegistry()
  const thrower: ToolDefinition = { name: "boom", description: "抛错", readOnly: true, inputSchema: z.object({}), execute: async () => { throw new Error("坏了") } }
  const slow: ToolDefinition = { name: "slow", description: "慢", readOnly: true, timeoutMs: 20, inputSchema: z.object({}), execute: () => new Promise(() => {}) }
  must(registry.registerGroup({ tools: [read, thrower, slow] }))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { read: "resident", boom: "resident", slow: "resident" } }))))
  const code = async (c: ToolCall) => {
    const result = await dispatcher.dispatch(c, context())
    return result.kind === "done" ? result.result.code : result.kind
  }
  assert.equal(await code(call("missing")), TOOL_ERRORS.notGranted)
  assert.equal(await code(call("read", { id: 1 })), TOOL_ERRORS.invalidArgs)
  assert.equal(await code(call("boom")), TOOL_ERRORS.failed)
  assert.equal(await code(call("slow")), TOOL_ERRORS.timeout)
  assert.equal(await code(call("read", { id: "x" })), 0)
})

test("过长的结果被截断到上限", async () => {
  const registry = new ToolRegistry()
  const big: ToolDefinition = { name: "big", description: "大", readOnly: true, inputSchema: z.object({}), execute: async () => success("x".repeat(MAX_RESULT_CHARS * 2)) }
  must(registry.register(big))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { big: "resident" } }))))
  const result = await dispatcher.dispatch(call("big"), context())
  assert.ok(result.kind === "done" && JSON.stringify(result.result).length <= MAX_RESULT_CHARS + 2000)
})

test("询问权限的调用返回预览；token 封装在凭据里，换任务或换工具版本后失效", async () => {
  const registry = new ToolRegistry()
  must(registry.register(save))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { save: { visibility: "resident", permission: "ask" } } }))))
  const asked = await dispatcher.dispatch(call("save", { v: "a" }), context())
  assert.equal(asked.kind, "approval")
  if (asked.kind !== "approval") return
  assert.equal(asked.preview.preview, "保存 a")
  assert.notEqual(asked.preview.token, "t")
  const committed = await dispatcher.dispatch(call("save", { v: "a" }), context({ approvedToken: asked.preview.token }))
  assert.equal(committed.kind === "done" && committed.result.data, "saved a")
  const otherTask = await dispatcher.dispatch(call("save", { v: "a" }), context({ approvedToken: asked.preview.token, task: { sessionId: "s", taskId: "other" } }))
  assert.equal(otherTask.kind, "approval")
})

test("允许权限的可审批工具同样先预览再提交，只是不等用户确认", async () => {
  const registry = new ToolRegistry()
  must(registry.register(save))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { save: "resident" } }))))
  const result = await dispatcher.dispatch(call("save", { v: "b" }), context())
  assert.equal(result.kind === "done" && result.result.data, "saved b")
})

test("可发现的工具先搜索、展开后才可见可调用", async () => {
  const registry = new ToolRegistry()
  must(registry.registerGroup({ tools: [read, write] }))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { read: "discoverable", write: "resident" } }))))
  const names = (expanded: string[]) => dispatcher.describe(expanded).map(tool => tool.spec.name).sort()
  assert.deepEqual(names([]), ["expand_tool", "search_tools", "write"])
  const blocked = await dispatcher.dispatch(call("read", { id: "1" }), context())
  assert.equal(blocked.kind === "done" && blocked.result.code, TOOL_ERRORS.notGranted)
  const found = await dispatcher.dispatch(call("search_tools", { query: "读取" }), context())
  assert.ok(found.kind === "done" && JSON.stringify(found.result.data).includes("read"))
  const expanded: string[] = []
  const expandedResult = await dispatcher.dispatch(call("expand_tool", { name: "read" }), context({ expand: name => { expanded.push(name) } }))
  assert.equal(expandedResult.kind === "done" && expandedResult.result.ok, true)
  assert.deepEqual(expanded, ["read"])
  assert.deepEqual(names(expanded), ["expand_tool", "read", "search_tools", "write"])
})

test("没有可发现工具时不提供发现工具", () => {
  const registry = new ToolRegistry()
  must(registry.register(read))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { read: "resident" } }))))
  assert.deepEqual(dispatcher.describe([]).map(tool => tool.spec.name), ["read"])
})

test("回执只在工具提供时返回，抛错或未注册时为空", () => {
  const registry = new ToolRegistry()
  const noted: ToolDefinition = {
    name: "noted", description: "有纸条", readOnly: true, inputSchema: z.object({}),
    receipt: (_args, result) => result.ok ? "留下路径" : undefined,
    execute: async () => success(1)
  }
  const broken: ToolDefinition = {
    name: "broken", description: "纸条出错", readOnly: true, inputSchema: z.object({}),
    receipt: () => { throw new Error("no") },
    execute: async () => success(1)
  }
  must(registry.registerGroup({ tools: [noted, read, broken] }))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { noted: "resident", read: "resident", broken: "resident" } }))))
  assert.equal(dispatcher.receipt("noted", {}, success(1)), "留下路径")
  assert.equal(dispatcher.receipt("read", {}, success("x")), undefined)
  assert.equal(dispatcher.receipt("broken", {}, success(1)), undefined)
  assert.equal(dispatcher.receipt("missing", {}, success(1)), undefined)
})

test("核实结果交给工具的 checkOutcome；没有实现时结果未知", async () => {
  const registry = new ToolRegistry()
  const checked: ToolDefinition = {
    name: "checked", description: "可核实", inputSchema: z.object({}), execute: async () => success(1),
    checkOutcome: async (_args, { operationId }) => success(operationId === "done" ? { status: "completed", result: success(1) } : { status: "not_completed" })
  }
  must(registry.registerGroup({ tools: [checked, write] }))
  const dispatcher = must(registry.dispatcher(must(registry.access({ tools: { checked: "resident", write: "resident" } }))))
  assert.equal(must(await dispatcher.checkOutcome(call("checked"), context({ operationId: "done" }))).status, "completed")
  assert.equal(must(await dispatcher.checkOutcome(call("checked"), context())).status, "not_completed")
  assert.equal(must(await dispatcher.checkOutcome(call("write"), context())).status, "unknown")
})

test("invocation approval binds exact arguments and expires when registration changes", async () => {
  let calls = 0
  const registry = new ToolRegistry()
  const tool: ToolDefinition = { name: "run", description: "run", inputSchema: z.object({ arg: z.string() }),
    idempotent: true, async execute() { return success(++calls) } }
  must(registry.register(tool))
  const open = () => must(registry.dispatcher(must(registry.access({ tools: {
    run: { visibility: "resident", permission: "ask" } } }))))
  const dispatcher = open()
  const request = call("run", { arg: "first" })
  const asked = await dispatcher.dispatch(request, context())
  assert.ok(asked.kind === "approval")
  const approved = context({ approvedToken: asked.preview.token })
  assert.equal((await dispatcher.dispatch(call("run", { arg: "other" }), approved)).kind, "approval")
  assert.equal(calls, 0)
  assert.equal((await dispatcher.dispatch(request, approved)).kind, "done")
  must(registry.unregister("run"))
  must(registry.register(tool))
  assert.equal((await open().dispatch(request, approved)).kind, "approval")
  assert.equal(calls, 1)
})
