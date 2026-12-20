import assert from "node:assert/strict"
import test from "node:test"
import {
  SessionManager, EventBus, MemoryOwnership, MemoryStorage, Smith, StoredSessions,
  failure, getSessionContextUsage, getSessionStatus, success, type AgentEvent, type Budget,
  type ContextUsageSnapshot, type ModelBinding, type ModelRequest, type Result, type Session
} from "../src/index.js"

function value<T>(result: Result<T>) { assert.ok(result.ok, result.msg); return result.data }

const budget: Budget = { window: 100_000, reserve: 1000, unit: "bytes",
  count: request => new TextEncoder().encode(JSON.stringify(request)).length }

test("context usage tracks the request in flight and persists the last attempt at the regular checkpoint", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership(), bus = new EventBus()
  const sessions = new class extends StoredSessions {
    writes = 0
    override async save(id: string, state: Session) {
      this.writes++
      return super.save(id, state)
    }
  }(storage, bus, owner)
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
  const before = sessions.writes
  const turn = open().run("HIDDEN_INPUT")
  await started
  try {
    assert.ok(request)
    const live = value(await open().context.getUsage())
    assert.ok(live)
    assert.equal(live.modelId, "alpha")
    assert.equal(live.usage.used, budget.count(request))
    assert.equal(live.usage.unit, "bytes")
    assert.equal(live.usage.reserved, 1000)
    assert.deepEqual(emitted, live)
    assert.deepEqual(value(await getSessionStatus(sessions, chat.id))?.contextUsage, live)
    assert.ok(!JSON.stringify(live).includes("HIDDEN"))
    live.usage.breakdown.splice(0)
    assert.ok(value(await open().context.getUsage())?.usage.breakdown.length)
    assert.equal(value(await getSessionContextUsage(sessions, other.id)), null)
    assert.equal(sessions.writes, before + 1, "metering may not insert a checkpoint before dispatch")
  } finally { unblock() }
  value(await turn)
  assert.equal(sessions.writes, before + 2, "persist metering alongside the normal response")
  const restored = new StoredSessions(storage, undefined, owner)
  assert.deepEqual(value(await getSessionContextUsage(restored, chat.id)), emitted)
  value(await manager.setModel(chat.id, "local", "beta"))
  assert.equal(value(await getSessionContextUsage(restored, chat.id))?.modelId, "alpha")
  value(await manager.clearMessages(chat.id))
  assert.equal(value(await getSessionContextUsage(restored, chat.id)), null)
  value(await manager.delete(chat.id))
  assert.equal(value(await open().context.getUsage()), null)
})

test("adapter errors checkpoint usage and failed metering does not break custom model requests", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership(), sessions = new StoredSessions(storage, undefined, owner)
  const bus = new EventBus()
  const events: AgentEvent[] = []
  bus.subscribe(event => { if (event.type === "context_ready") events.push(event) })
  let meterFails = false
  const smith = new Smith({ sessions, events: bus, currentModel: () => ({
    model: { providerId: "test", modelId: "custom" }, capabilities: { tools: true, vision: false },
    budget: { ...budget, count: req => {
      if (meterFails) throw Error("counter unavailable")
      return budget.count(req)
    } },
    adapter: { async generate() { return meterFails ? success({ role: "assistant", content: "normal reply" }) : failure("provider offline") } }
  }) })
  const agent = smith.open({ sessionId: "a", systemPrompt: "", buildContext(_prompt, history, tools) {
    return success({ model: { providerId: "test", modelId: "custom" }, messages: history, tools })
  } })
  assert.equal((await agent.run("first")).ok, false)
  assert.ok(value(await getSessionContextUsage(new StoredSessions(storage, undefined, owner), "a")))
  meterFails = true
  assert.deepEqual(value(await agent.run("second")), { status: "done", text: "normal reply" })
  assert.equal(value(await agent.context.getUsage()), null)
  assert.equal(events.length, 2)
  const latest = events.at(-1)!
  assert.ok(latest.type === "context_ready" && latest.contextUsage === null)
})

test("cancelling a prepared request from its event does not replace the last dispatched measurement", async () => {
  const sessions = new StoredSessions(new MemoryStorage(), undefined, new MemoryOwnership()), events = new EventBus()
  let requests = 0
  const model: ModelBinding = { model: { providerId: "local", modelId: "alpha" }, capabilities: { tools: true, vision: false }, budget,
    adapter: { async generate() { requests++; return success({ role: "assistant", content: "ok" }) } } }
  const smith = new Smith({ sessions, events, currentModel: () => model })
  const options = { sessionId: "cancel", systemPrompt: "" }
  value(await smith.open(options).run("first"))
  const prior = value(await getSessionContextUsage(sessions, "cancel"))
  for (const phase of ["context_ready", "model_start"] as const) {
    const controller = new AbortController()
    const detach = events.subscribe(event => { if (event.type === phase) controller.abort() })
    try {
      const result = await smith.open({ ...options, abortSignal: controller.signal }).run("never dispatched " + phase)
      assert.equal(result.ok, false)
      assert.equal(requests, 1)
      assert.deepEqual(value(await getSessionContextUsage(sessions, "cancel")), prior)
    } finally { detach() }
  }
})
