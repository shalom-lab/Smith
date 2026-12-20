import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { MemorySessions, Smith, buildContext, failure, success, type LLMAdapter, type Message,
  type Session } from "../src/index.js"

const sessionId = "long-conversation"
const originalCall = { id: "reused", name: "check", args: {} }
function history(): Session {
  const messages: Message[] = [
    { role: "user", content: "oldest" },
    { role: "assistant", content: "", calls: [originalCall] },
    { role: "tool", callId: originalCall.id, result: failure("unknown") }
  ]
  for (let turn = 0; turn < 160; turn++) {
    messages.push({ role: "user", content: "question " + turn }, { role: "assistant", content: "x".repeat(256) })
  }
  return { prompt: "Smith", history: messages, expanded: [], pending: null, remaining: [], rounds: 0, active: false }
}

function host(sessions: MemorySessions, adapter: LLMAdapter) {
  return new Smith({ sessions, currentModel: () => ({ model: { providerId: "test", modelId: "test" },
    adapter, capabilities: { tools: true, vision: false }, budget: { window: 6000, reserve: 1000, monotonic: true,
      count: r => JSON.stringify(r).length } }) })
}

test("a normal send reads recent context and keeps archived provider call IDs reserved across resume", async () => {
  const sessions = new MemorySessions()
  assert.ok((await sessions.saveRecent(sessionId, history())).ok)
  const suffix = (await sessions.loadRecent(sessionId)).data
  assert.ok(suffix?.historyOffset && suffix.historyOffset > 3)
  let requests = 0
  const smith = host(sessions, { async generate(req) {
    assert.ok(!req.messages.some(row => row.role === "user" && row.content === "oldest"))
    if (requests++ === 0) return success({ role: "assistant", content: "", calls: [
      { id: originalCall.id, name: "ask_user", args: { questions: [{ id: "q", kind: "text", prompt: "City?" }] } }
    ] })
    return success({ role: "assistant", content: "done" })
  } })
  const open = () => smith.open({ sessionId, systemPrompt: "" })
  const waiting = (await open().send("continue")).data
  assert.ok(waiting?.status === "waiting_user_reply")
  assert.notEqual(waiting.pending.callId, originalCall.id)
  assert.equal((await open().resume(waiting.pending.callId, [{ questionId: "q", text: "Paris" }])).data?.status, "done")
  const restored = (await sessions.load(sessionId)).data!
  assert.equal(restored.history.length, history().history.length + 4)
  assert.deepEqual(restored.history.slice(0, 3), history().history.slice(0, 3))
})

test("host context builders see all pages and can modify their own copy", async () => {
  const sessions = new MemorySessions(), seed = history()
  assert.ok((await sessions.saveRecent(sessionId, seed)).ok)
  const smith = host(sessions, { async generate() { return success({ role: "assistant", content: "done" }) } })
  const agent = smith.open({ sessionId, systemPrompt: "", buildContext(prompt, rows, tools, selection) {
    assert.equal(rows.length, seed.history.length + 1)
    const first = rows[0]
    assert.ok(first.role === "user")
    assert.equal(first.content, "oldest")
    first.content = "builder copy"
    return buildContext(prompt, rows, tools, selection)
  } })
  assert.equal((await agent.run("continue")).data?.status, "done")
  assert.deepEqual((await sessions.load(sessionId)).data?.history[0], seed.history[0])
})

test("recovery replaces the original archived result at its absolute index", async () => {
  const sessions = new MemorySessions(), seed = history()
  seed.pendingOperations = [{ operationId: "op", call: originalCall, historyIndex: 2 }]
  assert.ok((await sessions.saveRecent(sessionId, seed)).ok)
  const smith = host(sessions, { async generate() { throw Error("unexpected model request") } })
  smith.registry.register("check", "test", z.object({}), async () => { throw Error("unexpected retry") })
  smith.registry.registerOutcomeCheck("check", async () => success({ status: "completed", result: success("confirmed") }))
  const agent = smith.open({ sessionId, systemPrompt: "", grants: new Map([["check", "resident"]]) })
  assert.equal((await agent.operations.check("op")).data?.status, "completed")
  const restored = (await sessions.load(sessionId)).data!
  assert.equal(restored.history.length, seed.history.length)
  assert.deepEqual(restored.history[2], { role: "tool", callId: originalCall.id, result: success("confirmed") })
  assert.deepEqual(restored.messageIds, seed.messageIds)
})

test("an unknown archived operation reads only the recent head and performs no saves", async () => {
  const sessions = new MemorySessions(), state = history()
  state.pendingOperations = [{ operationId: "op", call: originalCall, historyIndex: 2 }]
  assert.ok((await sessions.save(sessionId, state)).ok)
  let fullReads = 0, recentReads = 0, writes = 0
  const load = sessions.load.bind(sessions), save = sessions.save.bind(sessions)
  sessions.load = (id, origin, recent) => {
    if (recent) recentReads++
    else fullReads++
    return load(id, origin, recent)
  }
  sessions.save = (id, snapshot) => { writes++; return save(id, snapshot) }
  const smith = host(sessions, { async generate() { throw Error("unexpected generation") } })
  smith.registry.register("check", "test", z.object({}), async () => failure("unexpected retry"))
  smith.registry.registerOutcomeCheck("check", async () => success({ status: "unknown" }))
  const runtime = smith.open({ sessionId, systemPrompt: "", grants: new Map([["check", "resident"]]) })
  assert.equal((await runtime.operations.check("op")).data?.status, "unknown")
  assert.deepEqual({ fullReads, recentReads, writes }, { fullReads: 0, recentReads: 1, writes: 0 })
})
