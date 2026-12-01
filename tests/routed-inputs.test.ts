import assert from "node:assert/strict"
import test from "node:test"
import { MemoryOwnership, MemoryStorage, Smith, StoredSessions, success, type ModelBinding, type Result } from "../src/index.js"

const route = (routeKey: string) => ({ providerId: "test", modelName: "same-model", routeKey })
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
    const binding: ModelBinding = { model: route(key), routeKey: key, supportsTools: true,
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
    assert.equal((await stale.queue("not authorized")).code, 409)
    assert.deepEqual(good(await store().inbox.read("shared")), [])
    good(await open("A", "A").steer("only for A"))
    good(await open("A", "A").queue("queued for A"))
  } finally { finish.release() }
  good(await running)
  assert.ok(calls.filter(c => c.key === "B").every(c => c.text.length === 1 && c.text[0] === "first"))
  good(await open("A").runQueued())
  const sent = calls.filter(c => c.key === "A").flatMap(c => c.text.at(-1))
  assert.ok(sent.includes("only for A") && sent.includes("queued for A"))
  assert.deepEqual(good(await store().inbox.read("shared")), [])
})

test("a queued receipt retains its expected route after the accepting process disappears", async () => {
  const { calls, store, open } = hosts()
  good(await store().inbox.appendRouted("shared", "retained", null, route("A")))
  assert.equal((await open("B").runQueued()).code, 409)
  assert.equal(calls.length, 0)
  assert.equal(good(await store().load("shared")), null)
  assert.deepEqual(good(await store().inbox.read("shared"))[0].expectedModel, route("A"))
  good(await open("A").runQueued())
  assert.deepEqual(calls, [{ key: "A", text: ["retained"] }])
})

test("the original queued route survives a pending question and a fresh runtime with no displayed route", async () => {
  const db = new MemoryStorage(), lock = new MemoryOwnership(), calls: string[] = []
  const open = (key: string) => new Smith({ sessions: new StoredSessions(db, undefined, lock), currentModel: () => ({
    routeKey: key, model: route(key), supportsTools: true, budget: { window: 5000, reserve: 50, count: () => 10 },
    adapter: { async generate(request) {
      calls.push(key)
      return success(request.messages.at(-1)?.role === "user" ? { role: "assistant", content: "", calls: [
        { id: "q", name: "ask_user", args: { questions: [{ id: "q", kind: "text", prompt: "Which?" }] } }
      ] } : { role: "assistant", content: "received" })
    } }
  }) }).open({ sessionId: "s", systemPrompt: "" })
  const sessions = new StoredSessions(db, undefined, lock)
  good(await sessions.inbox.appendRouted("s", "ask me", null, route("A")))
  good(await open("A").runQueued())
  const answers = [{ questionId: "q", text: "answer for A" }]
  assert.equal((await open("B").resume("q", answers)).code, 409)
  assert.equal(good(await sessions.load("s"))?.pending?.callId, "q")
  assert.equal(good(await open("A").resume("q", answers)).status, "done")
  assert.deepEqual(calls, ["A", "A"])
})
