import assert from "node:assert/strict"
import { z } from "zod"
import { Smith, EventBus, MemorySessions, success, type LLMAdapter, type ModelBinding, type Session } from "../src/index.js"

function binding(adapter: LLMAdapter): ModelBinding {
  return { model: { providerId: "test", modelName: "script" }, adapter, supportsTools: true,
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
assert.ok((await otherWindow.queue("另一件事")).ok)
release.release()
assert.deepEqual((await turn).data, { status: "done", text: "附加要求" })
assert.deepEqual(requests, [["开始"], ["开始", "附加要求"], ["开始", "附加要求", "另一件事"]])
assert.deepEqual((await smith.sessions.inbox!.read(options.sessionId)).data, [])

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
assert.ok((await restart().queue("查明天")).ok)
assert.ok((await restart().steer("用元显示")).ok)
assert.equal((await restart().resume("city", [{ questionId: "q", text: "上海" }])).data?.status, "done")
assert.deepEqual(resumedInputs, [["电价", "用元显示"], ["电价", "用元显示", "查明天"]])

// A worker was interrupted between the external commit and the tool result checkpoint.
const call = { id: "write-1", name: "write_note", args: {} }
const snapshot = (): Session => ({ prompt: "notes", history: [
  { role: "user", content: "保存" }, { role: "assistant", content: "", calls: [call] }
], inFlight: call, operationId: "receipt-1", active: true, rounds: 1, remaining: [], pending: null, expanded: [] })
const recovery = new Smith({ currentModel: () => binding({ async generate() { return success({ role: "assistant", content: "ok" }) } }) })
let writes = 0, checks = 0
recovery.registry.register("write_note", "save a note", z.object({}), async () => { writes++; return success("written") })
recovery.registry.registerOutcomeCheck("write_note", async (_args, operationId) => {
  assert.equal(operationId, "receipt-1"); checks++
  return success({ status: "completed", result: success("stored note") })
})
const recover = recovery.open({ ...options, grants: new Map([["write_note", "resident"]]) })
await recovery.sessions.save(options.sessionId, snapshot())
assert.ok((await recover.run("核实之后再继续")).ok)
assert.equal(writes, 0)
assert.equal(checks, 1)
const record = (await recovery.sessions.load(options.sessionId)).data!
assert.equal(record.history.filter(msg => msg.role === "tool" && msg.result.data === "stored note").length, 1)
assert.equal(record.pendingOperations?.length, 0)

await recovery.sessions.save(options.sessionId, snapshot())
recovery.registry.registerOutcomeCheck("write_note", async () => success({ status: "unknown" }))
// The host may withhold the grant from reconciliation after a revocation.
const restricted = recovery.open(options)
assert.equal((await restricted.checkOperation("receipt-1")).ok, false)
assert.equal((await recovery.sessions.load(options.sessionId)).data?.pendingOperations?.length, 1)
assert.ok((await recover.retryOperation("receipt-1")).ok)
assert.equal(writes, 1)
assert.equal((await recover.retryOperation("receipt-1")).ok, false)
console.log("通过：跨实例 steer 和 queue、等待期间重启、操作核实与显式重试。")
