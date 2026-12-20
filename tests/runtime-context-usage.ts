import assert from "node:assert/strict"
import test from "node:test"
import {
  SessionManager, EventBus, MemoryLock, MemoryStorage, Smith, StoredSessions,
  failure, getSessionStatus, success, type AgentEvent, type Budget, type ContextUsageSnapshot, type ModelBinding,
  type ModelRequest, type Result, type SessionStore
} from "../src/index.js"

function value<T>(result: Result<T>) { assert.ok(result.ok, result.msg); return result.data }
async function getSessionContextUsage(sessions: SessionStore, id: string): Promise<Result<ContextUsageSnapshot | null>> {
  const status = await getSessionStatus(sessions, id)
  return status.ok ? success(status.data?.contextUsage ?? null) : status
}

const budget: Budget = { window: 100_000, reserve: 1000, unit: "bytes",
  count: request => new TextEncoder().encode(JSON.stringify(request)).length }

test("context usage is published when a request is dispatched and persisted with its reply", async () => {
  const storage = new MemoryStorage(), owner = new MemoryLock(), bus = new EventBus()
  const sessions = new StoredSessions(storage, bus, owner)
  const manager = new SessionManager(storage, sessions)
  const chat = value(await manager.create({ systemPrompt: "HIDDEN_PROMPT" }))
  const other = value(await manager.create())
  let unblock!: () => void, entered!: () => void
  const gate = new Promise<void>(resolve => { unblock = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  let request: ModelRequest | undefined
  const model: ModelBinding = { model: { providerId: "local", modelId: "alpha" }, capabilities: { tools: true, vision: false }, budget,
    adapter: { async generate(next) { request = next; entered(); await gate; return success({ role: "assistant", content: "ok" }) } } }
  const smith = new Smith({ sessions, events: bus, currentModel: () => model })
  const open = () => smith.open({ sessionId: chat.id, systemPrompt: "", requireExisting: true })
  assert.equal(value(await open().context.getUsage()), null)
  let emitted: ContextUsageSnapshot | null | undefined
  bus.subscribe(raw => {
    // Subscribers receive detached public metadata. A renderer can mutate its own copy.
    if (raw.type === "context_ready" && raw.contextUsage) raw.contextUsage.modelId = "mutated"
  })
  bus.subscribeStandard(event => {
    if (event.phase === "context_ready") emitted = event.contextUsage
  })
  const turn = open().send("HIDDEN_INPUT")
  await started
  try {
    assert.ok(request && emitted)
    assert.equal(emitted.modelId, "alpha")
    assert.equal(emitted.usage.used, budget.count(request))
    assert.equal(emitted.usage.unit, "bytes")
    assert.equal(emitted.usage.reserved, 1000)
    assert.ok(!JSON.stringify(emitted).includes("HIDDEN"))
    assert.equal(value(await open().context.getUsage()), null, "a request without a reply is not persisted")
  } finally { unblock() }
  value(await turn)
  const live = value(await open().context.getUsage())
  assert.deepEqual(live, emitted)
  live!.usage.breakdown.splice(0)
  assert.ok(value(await open().context.getUsage())?.usage.breakdown.length)
  assert.equal(value(await getSessionContextUsage(sessions, other.id)), null)
  const restored = new StoredSessions(storage, undefined, owner)
  assert.deepEqual(value(await getSessionContextUsage(restored, chat.id)), emitted)
  value(await manager.setModel(chat.id, { providerId: "local", modelId: "beta" }))
  assert.equal(value(await getSessionContextUsage(restored, chat.id))?.modelId, "alpha")
  value(await manager.clearMessages(chat.id))
  assert.equal(value(await getSessionContextUsage(restored, chat.id)), null)
  value(await manager.delete(chat.id))
  assert.equal(value(await open().context.getUsage()), null)
})

test("adapter errors keep the last measurement and an unmeasurable request clears it without breaking custom requests", async () => {
  const storage = new MemoryStorage(), owner = new MemoryLock(), sessions = new StoredSessions(storage, undefined, owner)
  const bus = new EventBus()
  const events: AgentEvent[] = []
  bus.subscribe(event => { if (event.type === "context_ready") events.push(event) })
  let mode: "ok" | "offline" | "unmeasurable" = "ok"
  const smith = new Smith({ sessions, events: bus, currentModel: () => ({
    model: { providerId: "test", modelId: "custom" }, capabilities: { tools: true, vision: false },
    budget: { ...budget, count: req => {
      if (mode === "unmeasurable") throw Error("counter unavailable")
      return budget.count(req)
    } },
    adapter: { async generate() { return mode === "offline" ? failure("provider offline") : success({ role: "assistant", content: "normal reply" }) } }
  }) })
  const agent = smith.open({ sessionId: "a", systemPrompt: "", buildContext(_prompt, history, tools) {
    return success({ model: { providerId: "test", modelId: "custom" }, messages: history, tools })
  } })
  value(await agent.send("first"))
  const measured = value(await getSessionContextUsage(new StoredSessions(storage, undefined, owner), "a"))
  assert.ok(measured)
  mode = "offline"
  const failed = value(await agent.send("second"))
  assert.ok(failed.status === "suspended" && failed.suspension.reason === "error")
  assert.deepEqual(value(await agent.context.getUsage()), measured)
  mode = "unmeasurable"
  assert.deepEqual(value(await agent.command({ kind: "retry" })), { status: "done", text: "normal reply" })
  assert.equal(value(await agent.context.getUsage()), null)
  assert.equal(events.length, 3)
  const latest = events.at(-1)!
  assert.ok(latest.type === "context_ready" && latest.contextUsage === null)
})

test("cancelling a prepared request from its event does not replace the last measurement", async () => {
  const sessions = new StoredSessions(new MemoryStorage(), undefined, new MemoryLock()), events = new EventBus()
  let requests = 0
  const model: ModelBinding = { model: { providerId: "local", modelId: "alpha" }, capabilities: { tools: true, vision: false }, budget,
    adapter: { async generate() { requests++; return success({ role: "assistant", content: "ok" }) } } }
  const smith = new Smith({ sessions, events, currentModel: () => model })
  const options = { sessionId: "cancel", systemPrompt: "" }
  value(await smith.open(options).send("first"))
  const prior = value(await getSessionContextUsage(sessions, "cancel"))
  for (const phase of ["context_ready", "model_start"] as const) {
    const controller = new AbortController()
    const detach = events.subscribe(event => { if (event.type === phase) controller.abort() })
    try {
      const result = await smith.open({ ...options, abortSignal: controller.signal }).send("never dispatched " + phase)
      assert.notEqual(result.data?.status, "done")
      assert.equal(requests, 1)
      assert.deepEqual(value(await getSessionContextUsage(sessions, "cancel")), prior)
    } finally { detach() }
  }
})
