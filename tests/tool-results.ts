import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { AgentRuntime, MemorySessions, ToolRegistry, failure, success,
  type LLMAdapter, type OperationOutcome, type Result, type ToolPreview } from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

const signal = new AbortController().signal
const emptyArgs = z.object({})

// JavaScript plugins can return arbitrary values despite the TypeScript signature.
function pluginResult<T>(value: unknown): Result<T> { return value as Result<T> }

function expectContractError(result: Result<unknown>, toolName: string) {
  assert.equal(result.ok, false)
  assert.ok(Number.isFinite(result.code) && result.code !== 0)
  assert.equal(result.data, null)
  assert.match(result.msg, /Result/i)
  assert.ok(result.msg.includes(toolName), result.msg)
  assert.ok(result.notifyType === "toast" || result.notifyType === "alert")
}

test("tool results validate the envelope and its persistable payload", async () => {
  const registry = new ToolRegistry()
  let value: unknown
  assert.ok(registry.register("read", "Read", emptyArgs, async () => pluginResult(value)).ok)
  const tools = registry.scope(new Map([["read", "resident"]]))
  const execute = () => tools.execute("read", {}, [], signal)
  for (value of [
    null, "raw", { ok: true, code: 0, msg: "", notifyType: "silent" },
    { ...success(false), code: 1 }, { ...success(false), notifyType: "toast" },
    { ...failure("invalid"), data: 5 }, { ...failure("invalid"), notifyType: "silent" },
    ...[0, Infinity, NaN].map(code => ({ ...failure("invalid"), code })),
    success(new Date()), success({ value: undefined })
  ]) {
    expectContractError(await execute(), "read")
  }
  for (value of [success(undefined), success(false), success({ rows: [0, null] }),
    { ...success(3), msg: "complete" }, { ...failure("closed", 423), notifyType: "alert" }]) {
    assert.deepEqual(await execute(), value)
  }
  for (const code of [0, Infinity, NaN]) assert.equal(failure("invalid", code).code, 1)
})

test("preHook requires a boolean success and preserves valid business failures", async () => {
  const registry = new ToolRegistry()
  let hook: unknown
  let calls = 0, checks = 0
  registry.register("write", "Write", z.object({ amount: z.number() }), async () => success(++calls),
    async () => { checks++; return pluginResult<boolean>(hook) })
  const tools = registry.scope(new Map([["write", "resident"]]))
  assert.equal((await tools.execute("write", { amount: "invalid" }, [], signal)).ok, false)
  assert.equal(checks, 0)
  assert.equal(calls, 0)
  const execute = () => tools.execute("write", { amount: 1 }, [], signal)
  for (hook of [success("false"), { ...failure("bad"), code: 0 }]) {
    expectContractError(await execute(), "write")
  }
  hook = failure("already archived", 423)
  assert.deepEqual(await execute(), hook)
  hook = success(false)
  assert.equal((await execute()).ok, false)
  assert.equal(calls, 0)
  hook = success(true)
  assert.deepEqual(await execute(), success(1))
})

test("guarded preview and approved commit have separate contracts", async () => {
  const registry = new ToolRegistry()
  let preview: unknown = success({ preview: "Delete item", preconditionToken: 12 })
  let commits = 0
  registry.registerGuarded("edit", "Edit", emptyArgs, {
    prepare: async () => pluginResult<ToolPreview>(preview),
    executeApproved: async () => { commits++; return pluginResult("bad commit") }
  })
  const tools = registry.scope(new Map([["edit", "resident"]]))
  expectContractError(await tools.prepare("edit", {}, [], signal), "edit")
  expectContractError(await tools.execute("edit", {}, [], signal), "edit")
  assert.equal(commits, 0)
  preview = success({ preview: "Edit item", preconditionToken: "v1" })
  const prepared = await tools.prepare("edit", {}, [], signal)
  assert.ok(prepared.ok)
  assert.equal(prepared.data.preview, "Edit item")
  expectContractError(await tools.executeApproved("edit", {}, prepared.data.preconditionToken, [], signal), "edit")
  assert.equal(commits, 1)
})

test("nested catalog tools and outcome checks validate callback returns", async () => {
  const registry = new ToolRegistry()
  registry.registerCatalog([{ name: "remote", description: "Remote", inputSchema: { type: "object" },
    handler: async () => pluginResult(undefined) }])
  registry.register("workflow", "Workflow", emptyArgs, async (_args, _signal, _progress, context) => {
    expectContractError(await context.invoke("remote", {}), "remote")
    return success("handled")
  })
  let check: unknown
  registry.registerOutcomeCheck("remote", async () => pluginResult<OperationOutcome>(check))
  const tools = registry.scope(new Map([["remote", "internal"], ["workflow", "resident"]]))
  assert.deepEqual(await tools.execute("workflow", {}, [], signal), success("handled"))
  for (check of [undefined, success({ status: "missing" }), success({ status: "completed", result: "raw" })]) {
    expectContractError(await tools.checkOutcome("remote", {}, "op-1", signal), "remote")
  }
  check = success({ status: "completed", result: failure("denied", 403) })
  assert.deepEqual(await tools.checkOutcome("remote", {}, "op-1", signal), check)
})

test("a malformed plugin result is persisted and returned to the model as a recoverable tool error", async () => {
  const registry = new ToolRegistry()
  let writes = 0
  registry.register("edit", "Edit", emptyArgs, async () => {
    writes++
    return pluginResult(undefined)
  })
  const sessions = new MemorySessions()
  const model: LLMAdapter = { async generate({ messages }) {
    const latest = messages.at(-1)
    if (latest?.role === "user") {
      return success({ role: "assistant", content: "", calls: [{ id: "call-1", name: "edit", args: {} }] })
    }
    assert.ok(latest?.role === "tool" && latest.callId === "call-1")
    expectContractError(latest.result, "edit")
    return success({ role: "assistant", content: "The tool returned an invalid result." })
  } }
  const runtime = new AgentRuntime({ sessions, sessionId: "plugin-test", systemPrompt: "Assist",
    ...currentTestModel(model, { budget: { window: 20000, reserve: 10, count: request => JSON.stringify(request).length } }),
    tools: registry.scope(new Map([["edit", "resident"]])), maxModelRequests: 2 })
  assert.equal((await runtime.run("edit")).data?.status, "done")
  const state = (await sessions.load("plugin-test")).data
  const records = state?.history.filter(row => row.role === "tool" && row.callId === "call-1")
  assert.equal(records?.length, 1)
  assert.equal(writes, 1)
})
