import test from "node:test"
import assert from "node:assert/strict"
import { MemorySessions, Smith, success } from "../src/index.js"
import { testBinding } from "./fixtures/binding.js"
import { gate, harness, must, say } from "./fixtures/runtime.js"

const options = { sessionId: "s", systemPrompt: "" }

test("batch queue rejects a stale route, survives reopening, and drains each turn once on its bound route", async () => {
  const sessions = new MemorySessions()
  let routeKey = "one"
  const seen: string[] = []
  const model = { providerId: "local", modelName: "test" }
  const open = () => new Smith({ sessions, currentModel: () => testBinding({ async generate(request) {
    const last = request.messages.at(-1)
    assert.ok(last?.role === "user")
    seen.push(last.content)
    return success({ role: "assistant", content: "ok" })
  } }, { model, routeKey }) }).open(options)
  assert.equal((await open().send("stale", { ...model, routeKey: "two" })).code, 409)
  assert.equal((await open().enqueue(["first", " "])).code, 400)
  must(await open().enqueue(["one", "two"], { ...model, routeKey }))
  routeKey = "two"
  assert.equal((await open().drain()).code, 409)
  assert.deepEqual(seen, [])
  assert.equal(must(await sessions.inputQueue.list("s")).length, 2)
  routeKey = "one"
  must(await open().drain())
  assert.deepEqual(seen, ["one", "two"])
  assert.deepEqual(must(await sessions.inputQueue.list("s")), [])
})

test("editing a queued message during task preparation wins before consumption", async () => {
  const entered = gate(), release = gate()
  const smith = new Smith({ currentModel: () => testBinding({ async generate({ messages }) {
    const last = messages.at(-1)
    return success({ role: "assistant", content: last?.role === "user" ? last.content : "wrong" })
  } }) })
  const runtime = smith.open({ ...options, async captureToolScope() {
    entered.open()
    await release.opened
    return success({ id: "s", version: 1 })
  } })
  must(await runtime.enqueue(["before"]))
  const draining = runtime.drain()
  await entered.opened
  const [item] = must(await smith.sessions.inputQueue.list("s"))
  must(await smith.sessions.inputQueue.edit("s", item.id, "after"))
  release.open()
  assert.deepEqual(must(await draining), { status: "done", text: "after" })
})

test("a queued receipt can steer an active task exactly once", { timeout: 4000 }, async () => {
  const entered = gate()
  const h = harness({ steps: [
    (_, signal) => new Promise((_resolve, reject) => {
      entered.open()
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    }),
    request => {
      const last = request.messages.at(-1)
      assert.ok(last?.role === "user" && last.content === "follow up")
      return say("ok")
    }
  ] })
  const runtime = h.open()
  const running = runtime.send("start")
  await entered.opened
  must(await runtime.enqueue(["follow up"]))
  const [item] = must(await h.sessions.inputQueue.list(runtime.sessionId))
  must(await runtime.steer(item.id))
  assert.equal((await runtime.steer(item.id)).code, 404)
  assert.deepEqual(must(await running), { status: "done", text: "ok" })
  assert.deepEqual(must(await h.sessions.inputQueue.list(runtime.sessionId)), [])
})
