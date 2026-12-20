import assert from "node:assert/strict"
import { z } from "zod"
import { Smith, EventBus, MemorySessions, MemoryStorage, MemoryOwnership, StoredSessions, success,
  type LLMAdapter, type ModelBinding, type Session } from "../src/index.js"

function binding(adapter: LLMAdapter): ModelBinding {
  return { model: { providerId: "test", modelId: "script" }, adapter, capabilities: { tools: true, vision: false },
    budget: { window: 100_000, reserve: 500, count: r => JSON.stringify(r).length } }
}
function gate() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}

const entered = gate(), release = gate()
const requests: string[][] = []
const smith = new Smith({ currentModel: () => binding({ async generate(request) {
  const inputs = request.messages.flatMap(m => m.role === "user" ? [m.content] : [])
  requests.push(inputs)
  if (requests.length === 1) { entered.release(); await release.promise }
  return success({ role: "assistant", content: inputs.at(-1)! })
} }) })
const options = { sessionId: "interactive", systemPrompt: "Smith" }
const host = smith.open(options)
const turn = host.run("开始")
await entered.promise
const otherWindow = smith.open(options)
assert.deepEqual((await otherWindow.send("附加要求")).data, { status: "steered" })
assert.ok((await otherWindow.inputQueue.add("另一件事")).ok)
release.release()
assert.deepEqual((await turn).data, { status: "done", text: "附加要求" })
assert.ok((await host.inputQueue.drain()).ok)
assert.deepEqual(requests, [["开始"], ["开始", "附加要求"], ["开始", "附加要求", "另一件事"]])
assert.deepEqual((await smith.sessions.inputQueue!.read(options.sessionId)).data, [])

const savedBus = new EventBus(), store = new MemorySessions(savedBus)
let step = 0
const resumedInputs: string[][] = []
const restart = () => new Smith({ sessions: store, events: savedBus, currentModel: () => binding({ async generate(r) {
  if (step++ === 0) return success({ role: "assistant", content: "", calls: [
    { id: "city", name: "ask_user", args: { questions: [{ id: "q", kind: "text", prompt: "城市?" }] } }
  ] })
  const inputs = r.messages.flatMap(m => m.role === "user" ? [m.content] : [])
  resumedInputs.push(inputs)
  return success({ role: "assistant", content: inputs.at(-1)! })
} }) }).open(options)
assert.equal((await restart().run("电价")).data?.status, "waiting_user_reply")
assert.ok((await restart().inputQueue.add("查明天")).ok)
assert.ok((await restart().send("用元显示")).ok)
assert.equal((await restart().resume("city", [{ questionId: "q", text: "上海", optionIds: undefined }])).data?.status, "done")
assert.ok((await restart().inputQueue.drain()).ok)
assert.deepEqual(resumedInputs, [["电价", "用元显示"], ["电价", "用元显示", "查明天"]])

// A worker was interrupted between the external commit and the tool result checkpoint.
const call = { id: "write-1", name: "write_note", args: {} }
const snapshot = (): Session => ({ prompt: "notes", history: [
  { role: "user", content: "保存" }, { role: "assistant", content: "", calls: [call] }
], inFlight: call, operationId: "receipt-1", active: true, rounds: 1, remaining: [], pending: null, expanded: [] })
const recovery = new Smith({ currentModel: () => binding({ async generate() { return success({ role: "assistant", content: "ok" }) } }) })
let writes = 0, checks = 0
recovery.registry.register("write_note", "save a note", z.object({}), async () => { writes++; return success("written") })
recovery.registry.registerOutcomeCheck("write_note", async (_args, operationId, _signal, execution) => {
  assert.equal(execution, undefined, "a legacy operation must not borrow a newer execution scope")
  assert.equal(operationId, "receipt-1"); checks++
  return success({ status: "completed", result: success("stored note") })
})
const recover = recovery.open({ ...options, grants: new Map([["write_note", "resident"]]) })
await recovery.sessions.save(options.sessionId, snapshot())
assert.equal((await recover.send("核实之后再继续")).data?.status, "done")
assert.equal(writes, 0)
assert.equal(checks, 1)
const record = (await recovery.sessions.load(options.sessionId)).data!
assert.equal(record.history.filter(msg => msg.role === "tool" && msg.result.data === "stored note").length, 1)
assert.equal(record.pendingOperations?.length, 0)

await recovery.sessions.save(options.sessionId, snapshot())
recovery.registry.registerOutcomeCheck("write_note", async () => success({ status: "unknown" }))
// The host may withhold the grant from reconciliation after a revocation.
const restricted = recovery.open(options)
assert.equal((await restricted.operations.check("receipt-1")).ok, false)
assert.equal((await recovery.sessions.load(options.sessionId)).data?.pendingOperations?.length, 1)
assert.ok((await recover.operations.retry("receipt-1")).ok)
assert.equal(writes, 1)
assert.equal((await recover.operations.retry("receipt-1")).ok, false)
assert.equal((await recover.operations.check("receipt-1")).data?.status, "unknown")
assert.ok((await recovery.sessions.load(options.sessionId)).data?.pendingOperations?.[0].retryOperationId)

// Two separately composed hosts share the durable session and its lock namespace.
// The sender must not block on or interrupt another host's live model request.
const shared = new MemoryStorage(), owner = new MemoryOwnership()
const live = gate(), finish = gate(), received: string[] = []
const hosts = [0, 1].map(() => new Smith({ sessions: new StoredSessions(shared, undefined, owner),
  currentModel: () => binding({ async generate(request) {
    const text = request.messages.filter(m => m.role === "user").at(-1)!.content
    received.push(text)
    if (received.length === 1) { live.release(); await finish.promise }
    return success({ role: "assistant", content: text })
  } })
}))
const running = hosts[0].open(options).run("primary")
await live.promise
assert.equal((await hosts[1].open(options).send("steer primary")).data?.status, "steered")
finish.release()
assert.deepEqual((await running).data, { status: "done", text: "steer primary" })
assert.deepEqual(received, ["primary", "steer primary"])

// A stale running flag does not prevent a previously submitted queue item from draining.
await recovery.sessions.save(options.sessionId, { ...snapshot(), taskId: "expired-owner" })
await recovery.sessions.inputQueue!.append(options.sessionId, "next job", null)
assert.ok((await recover.inputQueue.drain()).ok)
const drained = (await recovery.sessions.load(options.sessionId)).data!
assert.ok(!drained.active && drained.history.some(m => m.role === "user" && m.content === "next job"))
assert.equal(writes, 1, "recovery must not replay the interrupted write")

// An older host implementation may only offer the blocking lock. It can accept steering
// immediately and wake a consumer under that lock, including after a host restart.
const resumed = gate()
const legacy = new StoredSessions(shared, undefined, { runExclusive: owner.runExclusive.bind(owner) })
const legacyHost = new Smith({ sessions: legacy, currentModel: () => binding({ async generate(r) {
  assert.equal(r.messages.at(-1)?.role, "user")
  assert.equal((r.messages.at(-1) as { content: string }).content, "accepted supplement")
  return success({ role: "assistant", content: "recovered" })
} }) })
const unsubscribe = legacyHost.events.subscribeStandard(e => { if (e.phase === "done") resumed.release() })
await legacy.save(options.sessionId, { ...snapshot(), taskId: "orphan" })
assert.equal((await legacyHost.open(options).send("accepted supplement")).data?.status, "steered")
await resumed.promise
unsubscribe()
assert.deepEqual((await legacy.inputQueue.read(options.sessionId)).data, [])

// Denying the retry preview leaves the original receipt available to the checker.
const guardedRecovery = new Smith({ currentModel: () => binding({ async generate() {
  return success({ role: "assistant", content: "done" })
} }) })
guardedRecovery.registry.registerGuarded("write_note", "guarded write", z.object({}), {
  async prepare() { return success({ preview: "write", preconditionToken: "v1" }) },
  async executeApproved() { throw Error("denied retry must never execute") }
})
const guarded = guardedRecovery.open({ ...options,
  grants: new Map([["write_note", { visibility: "resident", permission: "ask" }]]) })
await guardedRecovery.sessions.save(options.sessionId, { ...snapshot(), taskId: "original-execution" })
assert.equal((await guarded.operations.check("receipt-1")).data?.status, "unknown")
const preview = (await guarded.operations.retry("receipt-1")).data
assert.ok(preview?.status === "waiting_approval")
assert.ok((await guarded.approvals.deny(preview.pending.approvalId)).ok)
assert.equal((await guarded.operations.check("receipt-1")).data?.status, "unknown")
const secondPreview = (await guarded.operations.retry("receipt-1")).data
assert.ok(secondPreview?.status === "waiting_approval")
const retryState = (await guardedRecovery.sessions.load(options.sessionId)).data!
assert.ok(retryState.taskId && retryState.taskId !== "original-execution")
assert.equal(retryState.pendingOperations?.[0].executionId, "original-execution")
guardedRecovery.registry.registerOutcomeCheck("write_note", async (_args, id, _signal, execution) => {
  assert.equal(id, "receipt-1")
  assert.deepEqual(execution, { sessionId: options.sessionId, taskId: "original-execution", executionId: "original-execution" })
  return success({ status: "completed", result: success("original write confirmed") })
})
assert.equal((await guarded.operations.check("receipt-1")).data?.status, "completed")
assert.equal((await guarded.approvals.approve(secondPreview.pending.approvalId)).ok, false)
assert.equal((await guardedRecovery.sessions.load(options.sessionId)).data?.approval, null)
console.log("通过：跨实例 steer 和 queue、等待期间重启、操作核实与显式重试。")
