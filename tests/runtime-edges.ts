import assert from "node:assert/strict"
import { Smith, failure, success, type LLMAdapter, type Reply } from "../src/index.js"

function fixture(adapter: LLMAdapter) {
  const smith = new Smith({ currentModel: () => ({ model: { providerId: "test", modelName: "edge" }, adapter,
    supportsTools: true, budget: { window: 100_000, reserve: 1000, count: request => JSON.stringify(request).length } }) })
  const open = () => smith.open({ sessionId: "edge", systemPrompt: "Test" })
  return { smith, open }
}

function ask(prompt: string): Reply {
  return { role: "assistant", content: "", calls: [{ id: "same-provider-id", name: "ask_user",
    args: { questions: [{ id: "city", kind: "text", prompt }] } }] }
}

async function stopWaitingWithQueuedInput() {
  const inputs: string[] = []
  const { open } = fixture({ async generate(request) {
    const users = request.messages.flatMap(m => m.role === "user" ? [m.content] : [])
    inputs.push(users.at(-1)!)
    return success(inputs.length === 1 ? ask("城市？") : { role: "assistant", content: "已处理" })
  } })
  const runtime = open()
  assert.equal((await runtime.run("first")).data?.status, "waiting_user_reply")
  assert.ok((await open().queue("second")).ok)
  assert.ok((await open().stop()).ok)
  assert.deepEqual(inputs, ["first", "second"], "停止当前等待应唤醒独立排队任务")
}

async function stopLiveRequestFromPeer() {
  let started!: (signal: AbortSignal) => void, finish!: () => void
  const entered = new Promise<AbortSignal>(resolve => { started = resolve })
  const blocked = new Promise<void>(resolve => { finish = resolve })
  const { smith, open } = fixture({ async generate(_request, signal) {
    signal.addEventListener("abort", finish, { once: true })
    started(signal)
    await blocked
    return success({ role: "assistant", content: "已完成" })
  } })
  const running = open().run("cancel this")
  const signal = await entered
  // A different session in the same store must never cancel this request.
  const other = smith.open({ sessionId: "other", systemPrompt: "test" })
  assert.ok((await other.stop()).ok)
  assert.equal(signal.aborted, false)
  // Release the adapter on a regression so that a peer blocked on the owner lock fails cleanly.
  const watchdog = setTimeout(finish, 2000)
  try {
    const [stopped, result] = await Promise.all([open().stop(), running])
    assert.ok(stopped.ok)
    assert.ok(signal.aborted, "同仓库同会话的第二个控制器应取消活跃请求")
    assert.equal(result.ok, false)
    assert.equal((await smith.sessions.load("edge")).data?.active, false)
  } finally { clearTimeout(watchdog) }
}

async function repeatedProviderCallId() {
  let step = 0
  const { open } = fixture({ async generate() {
    step++
    return success(step <= 2 ? ask("城市" + step) : { role: "assistant", content: "完成" })
  } })
  const runtime = open()
  const first = (await runtime.run("first")).data
  assert.ok(first?.status === "waiting_user_reply")
  const original = [{ questionId: "city", text: "上海" }]
  const second = (await runtime.resume(first.pending.callId, original)).data
  const duplicate = await open().resume(first.pending.callId, original)
  assert.equal(duplicate.ok, false, "旧回答凭据只能消费一次")
  if (second?.status === "waiting_user_reply") {
    assert.ok((await open().resume(second.pending.callId, [{ questionId: "city", text: "北京" }])).ok)
  }
}

async function failureAfterAcceptedSteer() {
  let start!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { start = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  let first = true
  const { smith, open } = fixture({ async generate() {
    if (first) { first = false; start(); await blocked; return failure("model failed") }
    return success({ role: "assistant", content: "ok" })
  } })
  const pending = open().run("first")
  await entered
  assert.ok((await open().steer("accepted input")).ok)
  release()
  assert.equal((await pending).ok, false)
  assert.ok((await open().run("another task")).ok)
  const state = (await smith.sessions.load("edge")).data!
  assert.equal(state.history.filter(item => item.role === "user" && item.content === "accepted input").length, 1,
    "模型失败时，已接收的用户补充仍应保留")
}

const results = await Promise.allSettled([stopWaitingWithQueuedInput(), stopLiveRequestFromPeer(),
  repeatedProviderCallId(), failureAfterAcceptedSteer()])
for (const result of results) if (result.status === "rejected") console.error(result.reason)
assert.ok(results.every(result => result.status === "fulfilled"))

// Third-party adapters are a runtime boundary, including adapters written in plain JS.
const malformed = fixture({ async generate() {
  return success({ role: "assistant", content: 17 } as unknown as Reply)
} })
assert.equal((await malformed.open().run("preserve my history")).ok, false)
const state = (await malformed.smith.sessions.load("edge")).data!
assert.ok(!state.active)
assert.deepEqual(state.history.map(m => m.role), ["user"])
assert.equal((await malformed.smith.sessions.save("edge", { ...state, history: [
  { role: "tool", callId: "bad", result: { ok: false, code: 0, data: null, msg: "broken", notifyType: "toast" } }
]})).ok, false)
assert.deepEqual((await malformed.smith.sessions.load("edge")).data?.history, state.history)
console.log("通过：跨控制器取消、停止后执行队列、不可重放回答凭据、出错时保留用户补充。")
