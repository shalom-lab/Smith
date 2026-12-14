import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { AgentRuntime, MemoryOwnership, MemoryStorage, StoredSessions, ToolRegistry, failure, getSessionContextUsage, getSessionStatus, success,
  type LLMAdapter, type Session } from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

test("a host can recover questions and approval previews and act on their persisted IDs", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership(), registry = new ToolRegistry()
  let requests = 0, writes = 0
  const model: LLMAdapter = { async generate(request) {
    requests++
    const last = request.messages.at(-1)
    if (last?.role === "user") return success({ role: "assistant", content: "", calls: [{
      id: "ask", name: "ask_user", args: { questions: [{ id: "text", kind: "text", prompt: "What should we save?" }] }
    }] })
    if (last?.role === "tool" && last.callId === "ask") return success({ role: "assistant", content: "",
      calls: [{ id: "append", name: "append", args: { text: "example" } }] })
    return success({ role: "assistant", content: "done" })
  } }
  assert.ok(registry.registerGuarded("append", "Append a note", z.object({ text: z.string() }), {
    async prepare() { return success({ preview: "Append one note", preconditionToken: "version-123" }) },
    async executeApproved() { writes++; return success(null) }
  }).ok)
  const openStore = () => new StoredSessions(storage, undefined, owner)
  const open = () => new AgentRuntime({ sessions: openStore(), sessionId: "s", systemPrompt: "",
    ...currentTestModel(model, { budget: { window: 10000, reserve: 500, count: r => JSON.stringify(r).length } }),
    maxModelRequests: 5,
    tools: registry.scope(new Map([["append", { visibility: "resident", permission: "ask" }]])) })

  assert.deepEqual(await getSessionStatus(openStore(), "s"), success(null))
  const awaitingQuestion = await open().run("save")
  assert.equal(awaitingQuestion.data?.status, "waiting_user_reply")
  const question = (await getSessionStatus(openStore(), "s")).data
  assert.ok(question?.status === "waiting_user_reply")
  assert.ok(question.taskId)
  assert.deepEqual(await open().resumeTask(question.taskId), awaitingQuestion)
  assert.deepEqual(question.pending.questions, [{ id: "text", kind: "text", prompt: "What should we save?" }])
  assert.equal(requests, 1)
  const answer = await open().resume(question.pending.callId, [{ questionId: "text", text: "example" }])
  assert.equal(answer.data?.status, "waiting_approval")
  const approval = (await getSessionStatus(openStore(), "s")).data
  assert.ok(approval?.status === "waiting_approval")
  assert.deepEqual(approval.pending, { approvalId: approval.pending.approvalId, preview: "Append one note",
    call: { id: "append", name: "append" } })
  assert.equal(approval.taskId, question.taskId)
  assert.deepEqual(await open().resumeTask(question.taskId), answer)
  assert.equal(writes, 0)
  assert.equal(requests, 2)
  const done = await open().approvals.approve(approval.pending.approvalId)
  assert.equal(done.data?.status, "done")
  assert.equal(writes, 1)
  const latest = await getSessionContextUsage(openStore(), "s")
  assert.ok(latest.ok && latest.data)
  assert.deepEqual((await getSessionStatus(openStore(), "s")).data,
    { status: "idle", taskId: question.taskId, contextUsage: latest.data })
})

test("reading an unfinished checkpoint uses a recent snapshot without recovering or editing it", async () => {
  const state: Session = { active: true, prompt: "", history: [], pending: null, remaining: [], expanded: [], rounds: 1 }
  const expected = structuredClone(state)
  const recent = {
    async load(): Promise<never> { throw Error("unexpected full read") },
    async loadRecent() { return success(state) }
  }
  assert.deepEqual(await getSessionStatus(recent, "old"), success({ status: "unfinished" }))
  assert.deepEqual(state, expected)
  assert.deepEqual(await getSessionStatus({ load: recent.loadRecent }, "old"), success({ status: "unfinished" }))
  const refused = failure("unavailable", 503)
  assert.deepEqual(await getSessionStatus({ ...recent, loadRecent: async () => refused }, "old"), refused)
  assert.deepEqual(await getSessionStatus({ load: recent.load }, "old"), failure("unexpected full read"))
})

test("an idle checkpoint exposes just the handles for verifying unresolved tool operations", async () => {
  const sessions = new StoredSessions(new MemoryStorage())
  const call = { id: "call", name: "append", args: { privateNote: "private text" } }
  const operationId = "receipt-1"
  const saved = await sessions.save("s", { active: false, prompt: "", pending: null, remaining: [], expanded: [], rounds: 0,
    history: [{ role: "assistant", content: "", calls: [call] }, { role: "tool", callId: call.id, result: failure("unknown") }],
    pendingOperations: [{ operationId, call, historyIndex: 1, retryCallId: "retry" }] })
  assert.ok(saved.ok)
  const checkpoint = await getSessionStatus(sessions, "s")
  assert.deepEqual(checkpoint, success({ status: "idle", unresolvedOperations: [{ operationId, toolName: "append" }] }))
})

test("conflicting checkpoints cannot replace a valid head or be resumed after restart", async () => {
  const storage = new MemoryStorage()
  const sessions = new StoredSessions(storage)
  const idle = { active: false, prompt: "", history: [], pending: null, remaining: [], expanded: [], rounds: 0 }
  const pending = { callId: "q", questions: [{ id: "q1", kind: "text" as const, prompt: "Which?" }] }
  const call = { id: "write", name: "append", args: {} }
  const approval = { approvalId: "a", call, preview: "Append", preconditionToken: "v1" }
  assert.ok((await sessions.save("s", idle)).ok)
  const good = await storage.get("smith:session:s")
  for (const fields of [{ pending, approval, inFlight: null }, { pending, approval: null, inFlight: call }, { pending: null, approval, inFlight: call }]) {
    const invalid = { ...idle, active: true, ...fields }
    // A JS host or an older database can supply records outside the TypeScript contract.
    // @ts-expect-error The public Session type must reject every conflicting pair.
    const unchecked: Session = invalid
    assert.equal((await sessions.save("s", unchecked)).code, 409)
    assert.deepEqual(await storage.get("smith:session:s"), good)
    assert.ok((await storage.set("smith:session:legacy", invalid)).ok)
    assert.equal((await new StoredSessions(storage).loadRecent("legacy")).code, 409)

    let saves = 0, requests = 0
    const custom = { load: async () => success(unchecked), save: async () => { saves++; return success(undefined) } }
    const runtime = new AgentRuntime({ sessions: custom, sessionId: "custom", systemPrompt: "",
      ...currentTestModel({ async generate() { requests++; return failure("unexpected model request") } }),
      tools: new ToolRegistry().scope(new Map()), maxModelRequests: 1 })
    assert.equal((await getSessionStatus(custom, "custom")).code, 409)
    assert.equal((await runtime.resume("q", [{ questionId: "q1", text: "x" }])).code, 409)
    assert.equal((await runtime.approvals.approve("a")).code, 409)
    assert.equal(requests, 0)
    assert.equal(saves, 0)
  }
})

test("idle snapshots reject outstanding questions, approvals and in-flight calls", async () => {
  const storage = new MemoryStorage()
  const sessions = new StoredSessions(storage)
  const idle = { active: false, prompt: "", history: [], pending: null, remaining: [], expanded: [], rounds: 0 }
  const call = { id: "c", name: "append", args: {} }
  const pending = { callId: "q", questions: [{ id: "q", kind: "text" as const, prompt: "Which?" }] }
  const approval = { approvalId: "a", call, preview: "Append", preconditionToken: "v1" }
  assert.ok((await sessions.save("s", idle)).ok)
  const original = await storage.get("smith:session:s")
  const runtime = new AgentRuntime({ sessions, sessionId: "legacy", systemPrompt: "",
    ...currentTestModel({ async generate() { throw Error("unexpected model request") } }),
    tools: new ToolRegistry().scope(new Map()), maxModelRequests: 1 })
  for (const fields of [{ remaining: [call] }, { operationId: "orphan" }, { pending, approval: null, inFlight: null }, { pending: null, approval, inFlight: null },
    { pending: null, approval: null, inFlight: call }]) {
    const invalid = JSON.parse(JSON.stringify({ ...idle, ...fields }))
    assert.equal((await sessions.save("s", invalid)).code, 409)
    assert.deepEqual(await storage.get("smith:session:s"), original)
    assert.ok((await storage.set("smith:session:legacy", invalid)).ok)
    assert.equal((await getSessionStatus(sessions, "legacy")).code, 409)
    assert.equal((await runtime.stop()).code, 409)
    assert.deepEqual(await storage.get("smith:session:legacy"), success(invalid))
  }
})
