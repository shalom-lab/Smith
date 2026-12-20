import assert from "node:assert/strict"
import test from "node:test"
import { ProviderManager } from "../src/host/config/providers.js"
import type { AgentStandardEvent } from "../src/kernel/events.js"
import { failure, success } from "../src/kernel/result.js"
import { StoredLogs, type LogEntry } from "../src/host/logging/logger.js"
import { Smith } from "../src/smith.js"
import { MemoryStorage } from "../src/kernel/storage/storage.js"
import { reportStatusTool } from "../src/kernel/tools/builtins/report-status.js"
import { diagnosticsTool } from "../src/host/logging/tools.js"
import { modelCatalogTool } from "../src/host/config/tools.js"
import { ToolRegistry } from "../src/kernel/tools/registry.js"
import { toolbox } from "./fixtures/runtime.js"

const signal = new AbortController().signal
const task = { sessionId: "current", taskId: "task" }

test("report_status publishes one progress event scoped by the runtime", async () => {
  let turns = 0
  const smith = new Smith({ currentModel: () => ({
    model: { providerId: "test", modelId: "test" }, capabilities: { tools: true, vision: false },
    budget: { window: 8000, reserve: 200, count: req => JSON.stringify(req).length },
    adapter: { async generate(req) {
      if (++turns === 1) {
        assert.ok(req.tools.some(tool => tool.name === "report_status"))
        return success({ role: "assistant", content: "", calls: [{ id: "status-1", name: "report_status", args: { text: "正在检查记录" } }] })
      }
      return success({ role: "assistant", content: "已完成" })
    } }
  }) })
  assert.ok(smith.registry.register(reportStatusTool).ok)
  const events: AgentStandardEvent[] = []
  smith.events.subscribeStandard(event => { if (event.phase === "tool_progress") events.push(event) })
  const agent = smith.open({ sessionId: "current", systemPrompt: "Smith", agentId: "agent", traceId: "trace",
    tools: smith.registry.access({ tools: { report_status: "resident" } }).data! })
  assert.equal((await agent.send("执行")).data?.status, "done")
  assert.deepEqual(events.map(({ sessionId, callId, traceId, agentId, content }) => ({ sessionId, callId, traceId, agentId, content })),
    [{ sessionId: "current", callId: "status-1", traceId: "trace", agentId: "agent", content: "正在检查记录" }])

  const scoped = toolbox([reportStatusTool])
  for (const args of [{ text: "hello", type: "done" }, { text: "   " }, { text: "x".repeat(401) }]) {
    assert.equal((await scoped.call("report_status", args)).code, 400)
  }
})

function entry(timestamp: number, sessionId?: string, overrides: Partial<LogEntry> = {}): LogEntry {
  return { id: "private-id", timestamp, message: "sensitive free text", level: "error", sessionId,
    traceId: "sensitive-trace", callId: "private-call", data: { phase: "tool_result", code: 42, debug: "sensitive detail" }, ...overrides }
}

test("read_diagnostics filters current session and level, pages, and projects only safe diagnostic fields", async () => {
  const logs = new StoredLogs(new MemoryStorage())
  for (const row of [entry(1, "other"), entry(2, "current"), entry(3, undefined), entry(4, "current", { level: "info" }),
    entry(5, "current", { data: { phase: "private free text", code: 99 } })]) {
    if (row.sessionId === undefined) delete row.sessionId
    assert.ok((await logs.append(row)).ok)
  }
  const scope = toolbox([diagnosticsTool(logs)])
  const read = (args: unknown) => scope.call("read_diagnostics", args, { task })
  assert.deepEqual((await read({ limit: 1 })).data, { items: [{ timestamp: 2, level: "error", phase: "tool_result", code: 42 }], nextCursor: 2 })
  assert.deepEqual((await read({ cursor: 2 })).data, { items: [{ timestamp: 5, level: "error" }], nextCursor: null })
  assert.deepEqual((await read({ level: "info" })).data, { items: [{ timestamp: 4, level: "info", phase: "tool_result", code: 42 }], nextCursor: null })
  for (const args of [{ sessionId: "other" }, { limit: 33 }, { cursor: -1 }]) assert.equal((await read(args)).ok, false)
})

test("a custom log reader cannot broaden session or level scope, inject diagnostic details, or loop the cursor", async () => {
  let nextCursor: number | null = null
  let unavailable = false
  const scope = toolbox([diagnosticsTool({ async listPage() {
    if (unavailable) throw Error("private database address")
    return success({ entries: [entry(0, "other"), entry(1), entry(2, "current", { level: "warn" }), entry(3, "current")], nextCursor })
  } })])
  const read = () => scope.call("read_diagnostics", {}, { task })
  assert.deepEqual((await read()).data, { items: [{ timestamp: 3, level: "error", phase: "tool_result", code: 42 }], nextCursor: null })
  nextCursor = 0
  assert.equal((await read()).ok, false)
  unavailable = true
  assert.equal((await read()).msg, "读取诊断日志失败")
})

test("list_models pages model display metadata without loading credentials or exposing provider connections", async () => {
  let resolutions = 0
  const providers = new ProviderManager(new MemoryStorage(), async () => { resolutions++; return success("raw-key") },
    async () => success(undefined))
  for (const row of [{ id: "a", name: "First", models: [{ id: "x", name: "My X" }, { id: "y" }] }, { id: "b", name: "Second", models: [{ id: "x" }, { id: "z".repeat(300) }] }]) {
    assert.ok((await providers.save({ ...row, baseUrl: "https://private.invalid/v1", credentialRef: "host:vault", timeoutMs: 100 },
      signal)).ok)
  }
  const scope = toolbox([modelCatalogTool(providers)])
  const read = (args: unknown) => scope.call("list_models", args)
  const before = resolutions
  assert.deepEqual((await read({ limit: 2 })).data, { items: [
    { providerId: "a", providerName: "First", modelId: "x", modelName: "My X" }, { providerId: "a", providerName: "First", modelId: "y", modelName: "y" }
  ], nextCursor: 2 })
  assert.deepEqual((await read({ limit: 2, cursor: 2 })).data, { items: [
    { providerId: "b", providerName: "Second", modelId: "x", modelName: "x" }, { providerId: "b", providerName: "Second", modelId: "z".repeat(300), modelName: "z".repeat(255) + "…" }
  ], nextCursor: null })
  assert.deepEqual((await read({ cursor: 5 })).data, { items: [], nextCursor: null })
  assert.equal((await read({ limit: 0 })).ok, false)
  assert.equal(before, resolutions)
})

test("host service tools grant independently; reads mask dependency failures", async () => {
  const registry = new ToolRegistry()
  assert.ok(registry.registerGroup({ tools: [reportStatusTool, diagnosticsTool({ listPage: async () => failure("secret address") }),
    modelCatalogTool({ list: async () => failure("secret address") })] }).ok)
  const none = toolbox([], { tools: {} }, registry)
  for (const name of ["report_status", "read_diagnostics", "list_models"]) assert.equal((await none.call(name, {})).code, 403)
  const reads = toolbox([], { tools: { list_models: "resident", read_diagnostics: "resident" } }, registry)
  assert.equal((await reads.call("list_models", {})).msg, "读取模型目录失败")
  assert.equal((await reads.call("read_diagnostics", {}, { task })).msg, "读取诊断日志失败")
})
