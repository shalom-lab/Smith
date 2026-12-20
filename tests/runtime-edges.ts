import assert from "node:assert/strict"
import { MemorySessions, Smith, buildContext, failure, success, type LLMAdapter, type Reply, type Session,
  type ToolSpec } from "../src/index.js"

function fixture(adapter: LLMAdapter) {
  const smith = new Smith({ currentModel: () => ({ model: { providerId: "test", modelId: "edge" }, adapter,
    capabilities: { tools: true, vision: false }, budget: { window: 100_000, reserve: 1000, count: request => JSON.stringify(request).length } }) })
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
  assert.ok((await open().inputQueue.add("second")).ok)
  assert.ok((await runtime.stop()).ok)
  assert.ok((await runtime.inputQueue.drain()).ok)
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
  assert.ok((await open().send("accepted input")).ok)
  release()
  assert.equal((await pending).ok, false)
  assert.ok((await open().run("another task")).ok)
  const state = (await smith.sessions.load("edge")).data!
  assert.equal(state.history.filter(item => item.role === "user" && item.content === "accepted input").length, 1,
    "模型失败时，已接收的用户补充仍应保留")
}

async function cancelUncooperativeHost(stage: "model" | "context") {
  let started!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const blocked = new Promise<void>(resolve => { release = resolve })
  const deltas: string[] = []
  const { smith } = fixture({ async generate(request, _signal, onText) {
    const last = request.messages.at(-1)
    if (stage === "model" && last?.role === "user" && last.content === "first") {
      started()
      await blocked
      onText?.("obsolete")
      return success(ask("obsolete question"))
    }
    return success({ role: "assistant", content: "ready" })
  } })
  smith.events.subscribe(event => { if (event.type === "model_delta") deltas.push(event.detail) })
  const runtime = smith.open({ sessionId: "edge", systemPrompt: "test", async buildContext(prompt, history, tools, model) {
    if (stage === "context" && history.length === 1) { started(); await blocked }
    return buildContext(prompt, history, tools, model)
  } })
  const first = runtime.run("first")
  await entered
  assert.ok((await runtime.stop()).ok)
  // The fallback prevents a regression from hanging the test process.
  let fallback = false
  const watchdog = setTimeout(() => { fallback = true; release() }, 1000)
  try {
    assert.equal((await first).ok, false)
    assert.equal(fallback, false, "stop must release the session before the host callback returns")
    assert.equal((await runtime.send("second")).data?.status, "done")
    release()
    await new Promise<void>(resolve => setTimeout(resolve, 0))
    const snapshot = (await smith.sessions.load("edge")).data!
    assert.equal(snapshot.pending, null)
    assert.equal(snapshot.active, false)
    assert.deepEqual(deltas, [])
  } finally { clearTimeout(watchdog); release() }
}

async function continueQueueAfterFailedTurn() {
  const turns: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const { smith, open } = fixture({ async generate(request) {
    const user = request.messages.filter(row => row.role === "user").at(-1)!.content
    turns.push(user)
    if (user === "first") return success(ask("城市？"))
    if (user === "broken") await gate
    return user === "broken" ? failure("failed job") : success({ role: "assistant", content: user })
  } })
  const runtime = open()
  assert.equal((await runtime.run("first")).data?.status, "waiting_user_reply")
  for (const text of ["broken", "last"]) assert.ok((await runtime.inputQueue.add(text)).ok)
  // Stopping the waiting question unblocks both queued tasks.
  const watchdog = setTimeout(release, 3000)
  try { assert.ok((await runtime.stop()).ok) }
  finally { clearTimeout(watchdog); release() }
  const outcome = await runtime.inputQueue.drain()
  assert.equal(outcome.ok, false)
  assert.equal(outcome.msg, "failed job")
  assert.deepEqual(turns, ["first", "broken", "last"])
  assert.deepEqual((await smith.sessions.inputQueue!.read("edge")).data, [])
}

async function preserveUncommittedReceipt() {
  class FailsOnce extends MemorySessions {
    writes = 0
    override async save(id: string, state: Session) {
      if (++this.writes === 1) return failure("disk unavailable")
      return super.save(id, state)
    }
  }
  const sessions = new FailsOnce()
  const { smith } = fixture({ async generate() { return success({ role: "assistant", content: "done" }) } })
  const runtime = new Smith({ sessions, currentModel: () => smith.model() }).open({ sessionId: "edge", systemPrompt: "" })
  assert.ok((await runtime.inputQueue.add("retry later")).ok, "durably accepted input must not invite resubmission")
  assert.equal((await runtime.inputQueue.drain()).msg, "disk unavailable")
  assert.equal(sessions.writes, 1, "failed initial checkpoint must not spin or silently retry")
  assert.equal((await sessions.inputQueue.read("edge")).data?.length, 1)
  assert.ok((await runtime.inputQueue.drain()).ok)
  assert.deepEqual((await sessions.inputQueue.read("edge")).data, [])
}

async function revokedHostCannotEnqueue() {
  const { smith, open } = fixture({ async generate() { return success(ask("停在哪个城市？")) } })
  assert.equal((await open().run("first")).data?.status, "waiting_user_reply")
  const revoked = smith.open({ sessionId: "edge", systemPrompt: "", abortSignal: AbortSignal.abort() })
  assert.equal((await revoked.send("late steer")).ok, false)
  assert.equal((await revoked.inputQueue.add("late queue")).ok, false)
  assert.deepEqual((await smith.sessions.inputQueue!.read("edge")).data, [])
}

async function isolateModelInput() {
  const { smith } = fixture({ async generate(request) {
    const last = request.messages.at(-1)
    assert.ok(last?.role === "user")
    assert.equal(last.content, "context copy")
    last.content = "adapter copy"
    return success({ role: "assistant", content: "done" })
  } })
  const runtime = smith.open({ sessionId: "edge", systemPrompt: "", buildContext(prompt, history, tools, model) {
    const last = history.at(-1)
    assert.ok(last?.role === "user")
    last.content = "context copy"
    return buildContext(prompt, history, tools, model)
  } })
  assert.equal((await runtime.run("original")).data?.status, "done")
  assert.deepEqual((await smith.sessions.load("edge")).data?.history[0], { role: "user", content: "original" })

  const plain = new Smith({ currentModel: () => ({ ...smith.model(), capabilities: { tools: false, vision: false }, adapter: {
    async generate(request) {
      assert.equal(request.tools.length, 0)
      const mutableTools = request.tools as ToolSpec[]
      mutableTools.push({ name: "ask_user", description: "", inputSchema: {} })
      return success(ask("unauthorized question"))
    }
  } }) })
  assert.equal((await plain.open({ sessionId: "plain", systemPrompt: "" }).run("hello")).ok, false)
  assert.equal((await plain.sessions.load("plain")).data?.pending, null)
}

const results = await Promise.allSettled([stopWaitingWithQueuedInput(), stopLiveRequestFromPeer(),
  repeatedProviderCallId(), failureAfterAcceptedSteer(), cancelUncooperativeHost("model"),
  cancelUncooperativeHost("context"), continueQueueAfterFailedTurn(), preserveUncommittedReceipt(),
  revokedHostCannotEnqueue(), isolateModelInput()])
for (const result of results) if (result.status === "rejected") console.error(result.reason)
assert.ok(results.every(result => result.status === "fulfilled"))

const invalidHost = fixture({ async generate() { throw new Error("unexpected model call") } }).open()
const invalidText = null as unknown as string
for (const result of await Promise.all([invalidHost.send(invalidText), invalidHost.inputQueue.update("missing", invalidText),
  invalidHost.inputQueue.add(invalidText), invalidHost.run(invalidText)])) assert.equal(result.ok, false)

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
