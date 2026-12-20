import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import {
  SessionManager, EventBus, MemorySessions, MemoryStorage, Smith, createSummarizingContextBuilder,
  success, type Grant, type ModelBinding, type Result, type Session
} from "../src/index.js"

function value<T>(result: Result<T>) { assert.ok(result.ok, result.msg); return result.data }
function binding(name: string, window: number, generate: ModelBinding["adapter"]["generate"]): ModelBinding {
  return { model: { providerId: "fixture", modelId: name }, adapter: { generate }, capabilities: { tools: true, vision: false },
    budget: { window, reserve: 1000, unit: "bytes", monotonic: true,
      count: request => Buffer.byteLength(JSON.stringify(request), "utf8") } }
}

test("local draft previews use the projected request and freshly granted tools without creating a session", async () => {
  const events = new EventBus(), sessions = new MemorySessions(events)
  let modelCalls = 0, toolCalls = 0, summaries = 0
  const smith = new Smith({ sessions, events, currentModel: () => binding("one", 32_768, async () => {
    modelCalls++
    return success({ role: "assistant", content: "ok" })
  }) })
  value(smith.registry.register("inspect", "Inspect a fixture", z.object({}), async () => { toolCalls++; return success(null) }))
  const grants = new Map<string, Grant>([["inspect", "resident"]])
  const options = { sessionId: "new", systemPrompt: "隐藏提示", grants,
    contextSections: [{ kind: "memory" as const, content: "仅注入请求" }] }
  const agent = smith.open(options), observed: string[] = []
  events.subscribe(event => { observed.push(event.type) })
  const empty = value(await agent.context.previewUsage())
  const before = value(await agent.context.previewUsage("草稿🙂"))
  assert.ok(before.used > empty.used)
  grants.delete("inspect")
  const preview = value(await agent.context.previewUsage("草稿🙂"))
  assert.ok(preview.used < before.used)
  assert.ok(preview.breakdown.some(row => row.category === "memory" && row.amount > 0))
  const custom = smith.open({ ...options, buildContext: createSummarizingContextBuilder(async () => {
    summaries++
    return success("never")
  }) })
  assert.equal((await custom.context.previewUsage("draft")).code, 501)
  assert.ok(!(await agent.context.previewUsage("长".repeat(20_000))).ok)
  assert.equal((await agent.context.previewUsage("draft", AbortSignal.abort())).code, 499)
  assert.deepEqual(observed, [])
  assert.equal(value(await sessions.load("new")), null)
  assert.deepEqual([modelCalls, toolCalls, summaries], [0, 0, 0])
  value(await agent.run("草稿🙂"))
  assert.deepEqual(value(await agent.context.getUsage())?.usage, preview)
  assert.equal(modelCalls, 1)
})

test("previewing a paged conversation reads the needed pages and leaves the persisted transcript and checkpoint intact", async () => {
  const sessions = new class extends MemorySessions {
    prepends = 0
    override prependHistory(id: string, state: Session, pages = 1) {
      this.prepends++
      return super.prependHistory(id, state, pages)
    }
  }()
  const history: Session["history"] = Array.from({ length: 60 }, (_, i) => [
    { role: "user" as const, content: "question " + i }, { role: "assistant" as const, content: "answer " + i }
  ]).flat()
  value(await sessions.save("paged", { history, prompt: "stored", expanded: [], remaining: [], pending: null, active: false, rounds: 0 }))
  const original = value(await sessions.load("paged"))
  const model = binding("one", 100_000, async () => success({ role: "assistant", content: "ok" }))
  const smith = new Smith({ sessions, currentModel: () => model })
  const agent = smith.open({ sessionId: "paged", systemPrompt: "unused" })
  const projected = value(await agent.context.previewUsage("next"))
  assert.ok(sessions.prepends > 0)
  assert.deepEqual(value(await sessions.load("paged")), original)
  assert.equal(value(await agent.context.getUsage()), null)
  value(await agent.run("next"))
  assert.deepEqual(value(await agent.context.getUsage())?.usage, projected)
})

test("managed previews honor model changes, read cancellation, and deleted sessions", async () => {
  const sessions = new MemorySessions(), chats = new SessionManager(new MemoryStorage(), sessions)
  const chat = value(await chats.create({ providerId: "fixture", modelId: "alpha" }))
  const model = (name: string) => binding(name, name === "alpha" ? 16_000 : 64_000, async () => { throw Error("unexpected generate") })
  let entered!: () => void, unblock!: () => void, blocking = false
  const started = new Promise<void>(r => { entered = r }), gate = new Promise<void>(r => { unblock = r })
  const smith = new Smith({ sessions, currentModel: () => model("alpha"), sessionModels: {
    directory: chats, resolve: async selection => {
      if (blocking) { entered(); await gate }
      return success(model(selection.modelId))
    }
  } })
  const options = { sessionId: chat.id, systemPrompt: "" }
  const regular = smith.open(options)
  const fixed = smith.open({ ...options, expectedModel: model("alpha").model })
  assert.equal(value(await fixed.context.previewUsage()).window, 16_000)
  value(await chats.setModel(chat.id, "fixture", "beta"))
  assert.equal((await fixed.context.previewUsage()).code, 409)
  assert.equal(value(await regular.context.previewUsage()).window, 64_000)
  const controller = new AbortController()
  blocking = true
  const pending = regular.context.previewUsage("old draft", controller.signal)
  await started
  controller.abort()
  try { assert.equal((await pending).code, 499) } finally { unblock() }
  value(await chats.delete(chat.id))
  assert.equal((await regular.context.previewUsage()).code, 404)
})
