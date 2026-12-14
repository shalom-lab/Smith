import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { Smith, MemoryStorage, MemoryOwnership, PlanStore, registerPlanTool, StoredSessions, getSessionStatus, failure, success,
  type JsonValue, type Result } from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

function value<T>(result: Result<T>) {
  assert.ok(result.ok, result.msg)
  return result.data
}

const options = { sessionId: "s", systemPrompt: "", grants: new Map([["append",
  { visibility: "resident", permission: "ask" } as const]]) }
const call = { id: "call", name: "append", args: {} }

test("checking an empty queue skips archived history even with an unresolved operation", async t => {
  const storage = new MemoryStorage()
  const smith = host(storage, new MemoryOwnership(), [])
  value(await smith.sessions.save("s", { active: false, prompt: "", pending: null, remaining: [], expanded: [], rounds: 0,
    history: [{ role: "assistant", content: "", calls: [call] }, { role: "tool", callId: call.id, result: failure("unknown") },
      ...Array.from({ length: 128 }, () => ({ role: "user" as const, content: "history" }))],
    pendingOperations: [{ operationId: "receipt", call, historyIndex: 1 }] }))
  const pages = new Set(value(await storage.keys('["smith:history",')))
  assert.ok(pages.size > 0)
  const reads = t.mock.method(storage, "get")
  value(await smith.open(options).inputQueue.drain())
  assert.equal(reads.mock.calls.filter(read => pages.has(read.arguments[0])).length, 0)
})

function host(storage: MemoryStorage, owner: MemoryOwnership, ledger: string[],
  capture?: (phase: string) => Promise<void>) {
  const smith = new Smith({ sessions: new StoredSessions(storage, undefined, owner),
    ...currentTestModel({ async generate(request) {
      if (request.messages.at(-1)?.role === "user") return success({ role: "assistant", content: "", calls: [call] })
      await capture?.("receipt")
      return success({ role: "assistant", content: "done" })
    } }) })
  value(smith.registry.registerGuarded("append", "Append once", z.object({}), {
    revision: "v1", async prepare() { return success({ preview: "Append", preconditionToken: "v1" }) },
    async executeApproved(_args, _token, _signal, _progress, context) {
      await capture?.("dispatch")
      ledger.push(context.operationId)
      await capture?.("commit")
      return success("saved")
    }
  }))
  value(smith.registry.registerOutcomeCheck("append", async (_args, id) => ledger.includes(id)
    ? success({ status: "completed", result: success("saved") }) : success({ status: "not_completed" })))
  return smith
}

test("restore actual storage images on either side of a guarded external write", async () => {
  const storage = new MemoryStorage(), ledger: string[] = []
  const images = new Map<string, { entries: [string, JsonValue][]; writes: string[] }>()
  async function capture(phase: string) {
    const entries: [string, JsonValue][] = []
    for (const key of value(await storage.keys(""))) entries.push([key, value(await storage.get(key))])
    images.set(phase, { entries, writes: [...ledger] })
  }
  const live = host(storage, new MemoryOwnership(), ledger, capture).open(options)
  const wait = value(await live.run("save"))
  assert.ok(wait.status === "waiting_approval")
  await capture("approval")
  value(await live.approvals.approve(wait.pending.approvalId))
  assert.equal(ledger.length, 1)
  for (const phase of ["approval", "dispatch", "commit", "receipt"]) {
    const image = images.get(phase)!
    const restored = new MemoryStorage()
    for (const [key, record] of image.entries) value(await restored.set(key, record))
    const writes = [...image.writes]
    const smith = host(restored, new MemoryOwnership(), writes)
    const runtime = smith.open(options)
    const state = value(await smith.sessions.load("s"))!
    if (phase === "approval") {
      assert.equal(value(await getSessionStatus(smith.sessions, "s"))?.status, "waiting_approval")
      value(await runtime.approvals.approve(wait.pending.approvalId))
    } else if (phase === "receipt") {
      assert.ok(state.history.some(m => m.role === "tool" && m.result.data === "saved"))
      assert.ok(!state.inFlight)
      value(await runtime.stop())
    } else {
      assert.equal(state.operationId, ledger[0])
      if (phase === "commit") {
        // The external ledger may be temporarily unavailable after a restart.
        value(smith.registry.registerOutcomeCheck("append", async () => success({ status: "unknown" })))
        assert.equal(value(await runtime.operations.check(ledger[0])).status, "unknown")
        assert.equal((await runtime.operations.retry(ledger[0], { requireNotCompleted: true })).code, 409)
        assert.deepEqual(writes, [ledger[0]])
        value(smith.registry.registerOutcomeCheck("append", async (_args, id) => writes.includes(id)
          ? success({ status: "completed", result: success("saved") }) : success({ status: "not_completed" })))
      }
      const outcome = value(await runtime.operations.check(ledger[0]))
      assert.equal(outcome.status, phase === "commit" ? "completed" : "not_completed")
      if (phase === "dispatch") {
        assert.equal(writes.length, 0)
        const retry = value(await runtime.operations.retry(ledger[0], { requireNotCompleted: true }))
        assert.ok(retry.status === "waiting_approval")
        value(await runtime.approvals.approve(retry.pending.approvalId))
      } else assert.equal((await runtime.operations.retry(ledger[0])).ok, false)
    }
    assert.equal(writes.length, 1, phase)
  }
})

test("explicit recovery preserves the task and verifies a dispatched write before advancing", async () => {
  const storage = new MemoryStorage(), ledger: string[] = []
  const smith = host(storage, new MemoryOwnership(), ledger)
  const runtime = smith.open(options)
  const taskId = "original", operationId = "write-receipt"
  const origin = { agentId: "s", traceId: "original-trace" }
  value(await smith.sessions.save("s", { taskId, operationId, origin, inFlight: call, active: true,
    prompt: "", pending: null, remaining: [], expanded: [], rounds: 2,
    history: [{ role: "user", content: "save" }, { role: "assistant", content: "", calls: [call] }] }))
  const before = value(await smith.sessions.load("s"))
  assert.equal((await runtime.resumeTask("stale")).code, 409)
  value(smith.registry.registerOutcomeCheck("append", async () => success({ status: "unknown" })))
  assert.equal((await runtime.resumeTask(taskId)).code, 409)
  assert.deepEqual(value(await smith.sessions.load("s")), before)
  value(smith.registry.registerOutcomeCheck("append", async (_args, id) => {
    assert.equal(id, operationId)
    return success({ status: "completed", result: success("already saved") })
  }))
  const recovered = await Promise.all([runtime.resumeTask(taskId), smith.open(options).resumeTask(taskId)])
  assert.equal(recovered.filter(reply => reply.ok && reply.data.status === "done").length, 1)
  assert.equal(recovered.filter(reply => reply.code === 409).length, 1)
  const final = value(await smith.sessions.load("s"))
  assert.ok(final && !final.active)
  assert.equal(final.taskId, taskId)
  assert.equal(final.rounds, 3)
  assert.deepEqual(final.origin, origin)
  assert.deepEqual(final.history.slice(2), [{ role: "tool", callId: call.id, result: success("already saved") },
    { role: "assistant", content: "done" }])
  assert.deepEqual(ledger, [])
})

test("a reopened task updates the existing plan using its pre-crash version", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership()
  const taskId = "planned", steps = [{ description: "验收产物", status: "pending" as const }]
  const signal = new AbortController().signal
  const original = value(await new PlanStore(storage, owner).execute("s", taskId,
    { action: "replace", expectedVersion: 0, steps }, signal))
  value(await new StoredSessions(storage, undefined, owner).save("s", { taskId, active: true,
    prompt: "", pending: null, remaining: [], expanded: [], rounds: 1, history: [{ role: "user", content: "交付" }] }))
  const completed = [{ description: "验收产物", status: "completed" as const }]
  const smith = new Smith({ sessions: new StoredSessions(storage, undefined, owner),
    ...currentTestModel({ async generate({ messages }) {
      const last = messages.at(-1)
      if (last?.role === "user") return success({ role: "assistant", content: "", calls: [{ id: "read", name: "plan", args: { action: "read" } }] })
      assert.ok(last?.role === "tool" && last.result.ok)
      if (last.callId === "read") {
        assert.deepEqual(last.result.data, original)
        return success({ role: "assistant", content: "", calls: [{ id: "update", name: "plan",
          args: { action: "replace", expectedVersion: original.version, steps: completed } }] })
      }
      return success({ role: "assistant", content: "完成" })
    } }) })
  const reopened = new PlanStore(storage, owner)
  value(registerPlanTool(smith.registry, reopened))
  const runtime = smith.open({ ...options, grants: new Map([["plan", "resident"]]) })
  assert.equal(value(await runtime.resumeTask(taskId)).status, "done")
  assert.deepEqual(value(await reopened.execute("s", taskId, { action: "read" }, signal)), { version: 2, steps: completed })
})

test("two independent hosts claiming the same approval commit one write", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership(), ledger: string[] = []
  const hosts = [host(storage, owner, ledger), host(storage, owner, ledger)]
  const waiting = value(await hosts[0].open(options).run("save"))
  assert.ok(waiting.status === "waiting_approval")
  const claims = await Promise.all(hosts.map(h => h.open(options).approvals.approve(waiting.pending.approvalId)))
  assert.equal(claims.filter(r => r.ok).length, 1)
  assert.equal(ledger.length, 1)
  const states = await Promise.all(hosts.map(h => h.sessions.load("s").then(value)))
  assert.deepEqual(states[0], states[1])
  assert.equal(states[0]?.history.filter(m => m.role === "tool").length, 1)
})

test("input accepted by a peer survives stopping the current host", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership()
  let entered!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  const hosts = [0, 1].map(() => new Smith({ sessions: new StoredSessions(storage, undefined, owner),
    ...currentTestModel({ async generate(request, signal) {
      const last = request.messages.at(-1)
      if (last?.role === "user" && last.content === "first") {
        entered()
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
      }
      return success({ role: "assistant", content: "done" })
    } }) }))
  const first = hosts[0].open(options), peer = hosts[1].open(options)
  const running = first.run("first")
  await ready
  const [queued, stopped] = await Promise.all([peer.inputQueue.add("next"), first.stop()])
  value(queued)
  value(stopped)
  assert.equal((await running).ok, false)
  await peer.inputQueue.drain().then(value)
  const states = await Promise.all(hosts.map(h => h.sessions.load("s").then(value)))
  assert.deepEqual(states[0], states[1])
  assert.deepEqual(states[0]?.history.flatMap(m => m.role === "user" ? [m.content] : []), ["first", "next"])
  assert.deepEqual(value(await hosts[1].sessions.inputQueue!.read("s")), [])
})

test("queue acknowledges durable receipt even if the next host read throws", async () => {
  const sessions = new StoredSessions(new MemoryStorage(), undefined, new MemoryOwnership())
  const smith = new Smith({ sessions, ...currentTestModel({ async generate() { return success({ role: "assistant", content: "done" }) } }) })
  const runtime = smith.open(options)
  const errors: string[] = []
  smith.events.subscribe(e => { if (e.type === "error") errors.push(e.detail) })
  const load = sessions.loadRecent.bind(sessions)
  sessions.loadRecent = async () => { throw Error("read unavailable") }
  assert.equal((await runtime.send("direct")).msg, "read unavailable")
  value(await runtime.inputQueue.add("accepted"))
  assert.equal((await runtime.inputQueue.drain()).msg, "read unavailable")
  assert.deepEqual(errors, ["read unavailable"])
  assert.equal(value(await sessions.inputQueue.read("s")).length, 1)
  sessions.loadRecent = load
  value(await runtime.inputQueue.drain())
  assert.equal(value(await sessions.load("s"))?.history.filter(m => m.role === "user").length, 1)
})

test("peer stop cancels a reachable controller and reports an unreachable busy owner", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership()
  let enter!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const model = currentTestModel({ async generate(_request, signal) {
    enter()
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
    return success({ role: "assistant", content: "late" })
  } })
  const remoteOwner = { runExclusive: owner.runExclusive.bind(owner), tryRunExclusive: owner.tryRunExclusive.bind(owner) }
  const open = (lock: typeof remoteOwner) => new Smith({ ...model, sessions: new StoredSessions(storage, undefined, lock) }).open(options)
  const live = open(owner)
  const running = live.run("work")
  await entered
  try {
    assert.equal((await open(remoteOwner).stop()).code, 409)
    value(await open(owner).stop())
  } finally { await live.stop() }
  assert.equal((await running).ok, false)
})

test("queue reports each failed task exactly once, including identical provider errors", async () => {
  const smith = new Smith(currentTestModel({ async generate() { return failure("model unavailable", 503) } }))
  const runtime = smith.open(options)
  const errors: string[] = []
  smith.events.subscribe(e => { if (e.type === "error") errors.push(e.detail) })
  value(await runtime.inputQueue.add("first"))
  assert.equal((await runtime.inputQueue.drain()).code, 503)
  assert.deepEqual(errors, ["model unavailable"])
  const inputQueue = smith.sessions.inputQueue!
  value(await inputQueue.append(options.sessionId, "second", null))
  value(await inputQueue.append(options.sessionId, "third", null))
  assert.equal((await runtime.inputQueue.drain()).code, 503)
  assert.deepEqual(errors, Array(3).fill("model unavailable"))
  assert.deepEqual(value(await inputQueue.read(options.sessionId)), [])
})

for (const peer of [false, true]) {
  test(`run returns before queued work finishes on ${peer ? "another" : "the same"} controller`, { timeout: 5000 }, async () => {
    let unblock!: () => void, notify!: () => void, finish!: () => void
    const gate = new Promise<void>(resolve => { unblock = resolve })
    const started = new Promise<void>(resolve => { notify = resolve })
    const second = new Promise<void>(resolve => { finish = resolve })
    let calls = 0
    const smith = new Smith(currentTestModel({ async generate() {
      if (++calls === 1) {
        notify()
        await gate
        return success({ role: "assistant", content: "first" })
      }
      await second
      return success({ role: "assistant", content: "second" })
    } }))
    const runtime = smith.open(options)
    const queue = peer ? smith.open(options).inputQueue : runtime.inputQueue
    const first = runtime.run("first")
    await started
    value(await queue.add("second"))
    unblock()
    try {
      assert.deepEqual(value(await first), { status: "done", text: "first" })
    } finally { finish() }
    value(await queue.drain())
    assert.equal(calls, 2)
  })
}

test("queue acknowledges while the model is blocked and drain joins the active consumer", { timeout: 5000 }, async () => {
  let enter!: () => void, release!: () => void
  const entered = new Promise<void>(resolve => { enter = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let calls = 0
  const runtime = new Smith(currentTestModel({ async generate() {
    calls++
    enter()
    await gate
    return success({ role: "assistant", content: "ok" })
  } })).open(options)
  try {
    value(await runtime.inputQueue.add("first"))
    await entered
    const drained = runtime.inputQueue.drain()
    assert.equal(drained, runtime.inputQueue.drain())
    let finished = false
    void drained.then(() => { finished = true })
    value(await runtime.inputQueue.add("second"))
    assert.equal(finished, false)
    release()
    value(await drained)
    assert.equal(calls, 2)
  } finally { release() }
})

test("batch queue commits once, survives restart and consumes independent turns in order", async () => {
  const storage = new MemoryStorage(), owner = new MemoryOwnership()
  const calls: string[] = []
  const open = () => new Smith({ sessions: new StoredSessions(storage, undefined, owner),
    ...currentTestModel({ async generate(request) {
      const last = request.messages.at(-1)
      if (last?.role === "user") calls.push(last.content)
      return success({ role: "assistant", content: "ok" })
    } }) })
  const smith = open()
  const route = smith.model().model
  const runtime = smith.open({ ...options, expectedModel: route })
  value(await smith.sessions.save("s", { active: true, prompt: "", history: [], expanded: [],
    remaining: [], rounds: 0, taskId: "old", pending: { callId: "q", questions: [{ id: "q", kind: "text", prompt: "?" }] } }))
  const put = storage.set.bind(storage)
  let writes = 0, reject = false
  storage.set = async (key, record) => {
    if (key === "smith:inbox:s") {
      writes++
      if (reject) return failure("disk full")
    }
    return put(key, record)
  }
  assert.equal((await runtime.inputQueue.add(["one", " "])).ok, false)
  assert.equal(writes, 0)
  reject = true
  assert.equal((await runtime.inputQueue.add(["one", "two"])).msg, "disk full")
  assert.deepEqual(value(await smith.sessions.inputQueue!.read("s")), [])
  reject = false
  const inputs = ["one", "two", "three"]
  const accepted = runtime.inputQueue.add(inputs)
  inputs.reverse()
  value(await accepted)
  assert.equal(writes, 2, "one rejected write and one committed batch")
  const restarted = open()
  const inputQueue = restarted.sessions.inputQueue!
  const records = value(await inputQueue.read("s"))
  assert.deepEqual(records.map(row => row.text), ["one", "two", "three"])
  assert.equal(new Set(records.map(row => row.id)).size, 3)
  assert.ok(records.every(row => row.expectedModel?.modelName === route.modelName && row.taskId === null))
  value(await inputQueue.acknowledge("s", ["absent"]))
  value(await inputQueue.defer!("s", records.map(row => row.id)))
  assert.equal(writes, 2, "repeated maintenance must not rewrite identical records")
  const controller = restarted.open(options)
  value(await controller.stop())
  value(await controller.inputQueue.drain())
  assert.deepEqual(calls, ["one", "two", "three"])
  assert.deepEqual(value(await inputQueue.read("s")), [])
})

test("a legacy input queue accepts single inputs and rejects unsupported batches before writing", async () => {
  const sessions = new StoredSessions(new MemoryStorage(), undefined, new MemoryOwnership())
  Object.defineProperty(sessions.inputQueue, "appendBatch", { value: undefined })
  const smith = new Smith({ sessions, ...currentTestModel({ async generate() {
    return success({ role: "assistant", content: "ok" })
  } }) })
  const runtime = smith.open(options)
  assert.equal((await runtime.inputQueue.add(["first", "second"])).code, 501)
  assert.deepEqual(value(await sessions.inputQueue.read("s")), [])
  value(await runtime.inputQueue.add(["first"]))
  value(await runtime.inputQueue.drain())
  assert.deepEqual(value(await sessions.load("s"))?.history.flatMap(row => row.role === "user" ? [row.content] : []), ["first"])
})
