import assert from "node:assert/strict"
import test from "node:test"
import { MemoryOwnership, MemoryStorage, Smith, StoredSessions, success, type ModelBinding, type Result } from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

const route = (routeKey: string) => ({ providerId: "test", modelId: "same-model", routeKey })
const good = <T>(r: Result<T>) => { assert.ok(r.ok, r.msg); return r.data }
function gate() {
  let release!: () => void
  return { promise: new Promise<void>(r => { release = r }), release }
}
function hosts() {
  const db = new MemoryStorage(), lock = new MemoryOwnership()
  const calls: { key: string; text: string[] }[] = []
  const store = () => new StoredSessions(db, undefined, lock)
  const open = (key: string, expected?: string, before?: () => Promise<void>) => {
    const binding: ModelBinding = { model: route(key), routeKey: key, capabilities: { tools: true, vision: false },
      budget: { window: 10000, reserve: 100, count: () => 10 }, adapter: {
        async generate(request) {
          const text = request.messages.flatMap(m => m.role === "user" ? [m.content] : [])
          calls.push({ key, text })
          await before?.()
          return success({ role: "assistant", content: "ok" })
        }
      } }
    return new Smith({ sessions: store(), currentModel: () => binding })
      .open({ sessionId: "shared", systemPrompt: "", ...(expected && { expectedModel: route(expected) }) })
  }
  return { calls, store, open }
}

test("stale model selection cannot enqueue or steer, and another host cannot drain a differently routed receipt", async () => {
  const { calls, store, open } = hosts()
  const entered = gate(), finish = gate()
  const running = open("B", undefined, async () => { entered.release(); await finish.promise }).run("first")
  await entered.promise
  const stale = open("B", "A")
  try {
    assert.equal((await stale.send("not authorized")).code, 409)
    assert.equal((await stale.inputQueue.add("not authorized")).code, 409)
    assert.deepEqual(good(await store().inputQueue.read("shared")), [])
    good(await open("A", "A").send("only for A"))
    good(await open("A", "A").inputQueue.add("queued for A"))
  } finally { finish.release() }
  good(await running)
  assert.ok(calls.filter(c => c.key === "B").every(c => c.text.length === 1 && c.text[0] === "first"))
  good(await open("A").inputQueue.drain())
  const sent = calls.filter(c => c.key === "A").flatMap(c => c.text.at(-1))
  assert.ok(sent.includes("only for A") && sent.includes("queued for A"))
  assert.deepEqual(good(await store().inputQueue.read("shared")), [])
})

test("update, delete and steer act on existing receipts while generation is blocked", { timeout: 5000 }, async () => {
  const { calls, store, open } = hosts()
  const entered = gate(), finish = gate()
  const agent = open("A", "A", async () => {
    if (calls.length === 1) { entered.release(); await finish.promise }
  })
  const first = agent.run("first")
  try {
    await entered.promise
    const queue = agent.inputQueue
    good(await queue.add(["next", "discard", "change me"]))
    const [next, discard, change] = good(await queue.list())
    const taskId = good(await store().load("shared"))!.taskId!
    good(await queue.update(change.id, "shorter"))
    good(await queue.delete(discard.id))
    assert.equal((await queue.steer(change.id, "previous-task")).code, 409)
    assert.deepEqual(good(await queue.list()).map(i => [i.id, i.text]), [[next.id, "next"], [change.id, "shorter"]])
    const results = await Promise.all([queue.steer(change.id, taskId), queue.steer(change.id, taskId)])
    assert.equal(results.filter(r => r.ok).length, 1)
    good(await first)
    good(await queue.drain())
    assert.deepEqual(calls.map(c => c.text), [["first"], ["first", "shorter"], ["first", "shorter", "next"]])
    const state = good(await store().load("shared"))!
    assert.notEqual(state.taskId, taskId)
    assert.equal(state.history.filter(m => m.role === "user" && m.steer).length, 1)
    assert.deepEqual(good(await queue.list()), [])
  } finally { finish.release() }
})

test("an edit or deletion during task preparation wins before the receipt is claimed", async () => {
  const entered = gate(), go = gate()
  const sent: string[] = []
  const agent = new Smith(currentTestModel({ async generate(request) {
    const last = request.messages.at(-1)
    if (last?.role === "user") sent.push(last.content)
    return success({ role: "assistant", content: "ok" })
  } })).open({ sessionId: "claim", systemPrompt: "", async captureToolScope() {
    entered.release()
    await go.promise
    return success({ id: "scope", version: 1 })
  } })
  const queue = agent.inputQueue
  good(await queue.add(["original", "second"]))
  await entered.promise
  const [first, second] = good(await queue.list())
  try {
    good(await queue.delete(first.id))
    good(await queue.update(second.id, "edited"))
  } finally { go.release() }
  good(await queue.drain())
  assert.deepEqual(sent, ["edited"])
})

test("a queued receipt retains its expected route after the accepting process disappears", async () => {
  const { calls, store, open } = hosts()
  good(await store().inputQueue.appendRouted("shared", "retained", null, route("A")))
  assert.equal((await open("B").inputQueue.drain()).code, 409)
  assert.equal(calls.length, 0)
  assert.equal(good(await store().load("shared")), null)
  assert.deepEqual(good(await store().inputQueue.read("shared"))[0].expectedModel, route("A"))
  good(await open("A").inputQueue.drain())
  assert.deepEqual(calls, [{ key: "A", text: ["retained"] }])
})

test("the original queued route survives a pending question and a fresh runtime with no displayed route", async () => {
  const db = new MemoryStorage(), lock = new MemoryOwnership(), calls: string[] = []
  const open = (key: string) => new Smith({ sessions: new StoredSessions(db, undefined, lock), currentModel: () => ({
    routeKey: key, model: route(key), capabilities: { tools: true, vision: false }, budget: { window: 5000, reserve: 50, count: () => 10 },
    adapter: { async generate(request) {
      calls.push(key)
      return success(request.messages.at(-1)?.role === "user" ? { role: "assistant", content: "", calls: [
        { id: "q", name: "ask_user", args: { questions: [{ id: "q", kind: "text", prompt: "Which?" }] } }
      ] } : { role: "assistant", content: "received" })
    } }
  }) }).open({ sessionId: "s", systemPrompt: "" })
  const sessions = new StoredSessions(db, undefined, lock)
  good(await sessions.inputQueue.appendRouted("s", "ask me", null, route("A")))
  good(await open("A").inputQueue.drain())
  const answers = [{ questionId: "q", text: "answer for A" }]
  assert.equal((await open("B").resume("q", answers)).code, 409)
  assert.equal(good(await sessions.load("s"))?.pending?.callId, "q")
  assert.equal(good(await open("A").resume("q", answers)).status, "done")
  assert.deepEqual(calls, ["A", "A"])
})

test("a committed receipt awaiting queue cleanup is neither pending nor replayed", async () => {
  const { store, open, calls } = hosts()
  const db = store(), session = open("A")
  good(await db.inputQueue.append("shared", "already saved", null))
  const [receipt] = good(await db.inputQueue.read("shared"))
  good(await db.save("shared", { history: [{ role: "user", content: receipt.text }], consumedInputIds: [receipt.id],
    active: false, prompt: "", pending: null, rounds: 0, remaining: [], expanded: [] }))
  assert.deepEqual(good(await session.inputQueue.list()), [])
  good(await session.inputQueue.drain())
  assert.deepEqual(good(await db.inputQueue.read("shared")), [])
  assert.deepEqual(calls, [])
})

test("all durable queue entry points reject empty text without damaging existing messages", async () => {
  const { inputQueue } = hosts().store()
  good(await inputQueue.append("s", "first", null))
  const before = good(await inputQueue.read("s"))
  const results = await Promise.all([
    inputQueue.append("s", "   ", null),
    inputQueue.appendRouted("s", "", null, route("A")),
    inputQueue.updatePending("s", before[0].id, async () => success({ text: " ", taskId: null }))
  ])
  assert.deepEqual(results.map(row => row.ok), [false, false, false])
  assert.deepEqual(good(await inputQueue.read("s")), before)
})
