import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { countConversationProgress, Smith, Orchestrator, SessionManager, MemorySessions, MemoryStorage, success, failure, getSessionStatus,
  type LLMAdapter, type ModelBinding, type Result } from "../src/index.js"

const budget = { window: 16000, reserve: 500, count: () => 10 }
const route = { providerId: "fixture", modelId: "one" }
function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}
function binding(generate: LLMAdapter["generate"], name = route.modelId): ModelBinding {
  return { budget, model: { ...route, modelId: name }, capabilities: { tools: true, vision: false }, adapter: { generate } }
}

test("old managed handles cannot run or leave queued input after deletion; direct Smith sessions still start lazily", async () => {
  const sessions = new MemorySessions(), chats = new SessionManager(new MemoryStorage(), sessions)
  const chat = value(await chats.create())
  let generated = 0
  const currentModel = () => binding(async () => { generated++; return success({ role: "assistant", content: "ok" }) })
  const smith = new Smith({ sessions, currentModel, sessionModels: { directory: chats, resolve: () => success(currentModel()) } })
  const input = { sessionId: chat.id, systemPrompt: "" }
  const stale = smith.open(input)
  value(await stale.run("first"))
  value(await chats.delete(chat.id))
  assert.equal((await stale.run("old tab")).code, 404)
  assert.equal((await stale.inputQueue.add("queued from old tab")).code, 404)
  assert.deepEqual(value(await sessions.inputQueue.read(chat.id)), [])
  assert.equal(value(await sessions.load(chat.id)), null)
  assert.equal(generated, 1)
  value(await new Smith({ sessions, currentModel }).open({ sessionId: "standalone", systemPrompt: "" }).run("new"))
})

test("a host with a managed directory can delegate into a fresh isolated child session", async () => {
  const sessions = new MemorySessions(), chats = new SessionManager(new MemoryStorage(), sessions)
  const currentModel = () => binding(async () => success({ role: "assistant", content: "reviewed" }))
  const smith = new Smith({ sessions, currentModel, sessionModels: { directory: chats, resolve: () => success(currentModel()) } })
  const grants = new Map()
  const roles = new Map([["review", { systemPrompt: "Review", grants, maxModelRequests: 1 }]])
  const delegate = new Orchestrator(smith, { roles, concurrency: 1 }).delegation(grants, ["review"])
  assert.ok(delegate.spawn)
  const report = value(await delegate.spawn({ role: "review", task: "check" }, { agentId: "parent", traceId: "test" }, new AbortController().signal))
  assert.equal(report.text, "reviewed")
  assert.ok(value(await sessions.load(report.sessionId)))
  assert.deepEqual(value(await chats.list()), [])
})

test("a stale route is rejected before recording input and the exact verified binding sends the request", async () => {
  const sessions = new MemorySessions(), chats = new SessionManager(new MemoryStorage(), sessions)
  const { id } = value(await chats.create())
  let resolved = 0, generated = 0, selected = "two"
  const smith = new Smith({ sessions, currentModel: () => {
    resolved++
    return binding(async () => { generated++; return success({ role: "assistant", content: "ok" }) }, selected)
  } })
  const agent = smith.open({ sessionId: id, systemPrompt: "", requireExisting: true, expectedModel: route })
  assert.equal((await agent.run("unsent draft")).code, 409)
  assert.deepEqual(value(await chats.getHistory(id)), [])
  assert.equal(generated, 0)
  selected = "one"
  value(await agent.run("approved route"))
  assert.equal(resolved, 2)
  assert.equal(generated, 1)
  const moved = smith.open({ sessionId: id, systemPrompt: "", expectedModel: { ...route, routeKey: "previous-endpoint" } })
  assert.equal((await moved.run("old destination")).code, 409)
  assert.equal(generated, 1)
})

test("truncated streamed text survives reopen, cannot dispatch partial calls and is present on continuation", async () => {
  const sessions = new MemorySessions(), chats = new SessionManager(new MemoryStorage(), sessions)
  const { id } = value(await chats.create())
  let attempts = 0, toolCalls = 0
  const smith = new Smith({ sessions, currentModel: () => binding(async (request, _signal, emit) => {
    if (++attempts === 1) {
      emit?.("first half")
      return success({ role: "assistant", content: "", stopReason: "length", calls: [{ name: "touch", id: "partial", args: {} }] })
    }
    assert.ok(request.messages.some(row => row.role === "assistant" && row.content === "first half" && !row.calls))
    return success({ role: "assistant", content: "second half" })
  }) })
  value(smith.registry.register("touch", "touch", z.object({}), async () => { toolCalls++; return success(null) }))
  const open = () => smith.open({ sessionId: id, systemPrompt: "", grants: new Map([["touch", "resident"]]) })
  assert.deepEqual(value(await open().run("question")), { status: "truncated", text: "first half" })
  const row = value(await chats.getHistory(id)).at(-1)
  assert.ok(row?.role === "assistant" && row.stopReason === "length" && row.content === "first half" && !row.calls)
  assert.equal(toolCalls, 0)
  assert.equal(value(await getSessionStatus(sessions, id, { includeMessageCount: true }))?.messageCount, 2)
  assert.deepEqual(value(await open().run("continue")), { status: "done", text: "second half" })
})

test("guarded retry rechecks under the session lock and retires the original when the new attempt takes over", async () => {
  const sessions = new MemorySessions()
  const smith = new Smith({ sessions, currentModel: () => binding(async () => success({ role: "assistant", content: "done" })) })
  let checked: "unknown" | "not_completed" = "unknown"
  let writes = 0
  value(smith.registry.register("touch", "touch", z.object({}), async () => { writes++; return success(null) }))
  value(smith.registry.registerOutcomeCheck("touch", async () => success({ status: checked })))
  const call = { name: "touch", id: "first", args: {} }
  value(await sessions.save("s", { prompt: "", active: false, history: [
    { role: "assistant", content: "", calls: [call] }, { role: "tool", callId: call.id, result: failure("unknown") }
  ], expanded: [], pending: null, remaining: [], rounds: 0, pendingOperations: [{ operationId: "receipt", call, historyIndex: 1 }] }))
  const agent = smith.open({ sessionId: "s", systemPrompt: "", grants: new Map([["touch", "resident"]]) })
  assert.equal((await agent.operations.retry("receipt", { requireNotCompleted: true })).code, 409)
  assert.equal(writes, 0)
  checked = "not_completed"
  value(await agent.operations.retry("receipt", { requireNotCompleted: true }))
  assert.equal(writes, 1)
  assert.equal(value(await getSessionStatus(sessions, "s"))?.unresolvedOperations, undefined)
})

test("verified retry survives denied and cancelled previews without creating a new user turn", async () => {
  const sessions = new MemorySessions()
  const smith = new Smith({ sessions, currentModel: () => binding(async () => success({ role: "assistant", content: "done" })) })
  const call = { name: "append", id: "original", args: {} }
  let writes = 0
  let previewFails = false
  value(smith.registry.registerGuarded("append", "Append", z.object({}), {
    async prepare() { return previewFails ? failure("unavailable") : success({ preview: "append", preconditionToken: "v1" }) },
    async executeApproved() { return success(++writes) }
  }))
  value(smith.registry.registerOutcomeCheck("append", async () => success({ status: "not_completed" })))
  value(await sessions.save("retry", { prompt: "", active: false, history: [
    { role: "user", content: "start" }, { role: "assistant", content: "", calls: [call] },
    { role: "tool", callId: call.id, result: failure("unknown") }
  ], expanded: [], pending: null, remaining: [], rounds: 1, pendingOperations: [{ operationId: "receipt", call, historyIndex: 2 }] }))
  const open = () => smith.open({ sessionId: "retry", systemPrompt: "",
    grants: new Map([["append", { visibility: "resident", permission: "ask" } as const]]) })
  for (const decision of ["deny", "stop", "fail", "approve"]) {
    previewFails = decision === "fail"
    const outcome = value(await open().operations.retry("receipt", { requireNotCompleted: true }))
    if (previewFails) assert.equal(outcome.status, "done")
    else {
      assert.ok(outcome.status === "waiting_approval")
      if (decision === "stop") value(await open().stop())
      else if (decision === "deny") value(await open().approvals.deny(outcome.pending.approvalId))
      else value(await open().approvals.approve(outcome.pending.approvalId))
    }
    const saved = value(await sessions.load("retry"))!
    assert.equal(countConversationProgress(saved.history).turns, 1)
    assert.equal(saved.pendingOperations?.length, decision === "approve" ? 0 : 1)
    assert.equal(writes, decision === "approve" ? 1 : 0)
  }
})
