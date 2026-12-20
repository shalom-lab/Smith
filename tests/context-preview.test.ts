import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import {
  SessionManager, EventBus, MemorySessions, MemoryStorage, Smith, createSummarizingContextBuilder,
  defineTool, success, type HistoryPage, type ModelBinding, type Result, type StoredMessage
} from "../src/index.js"

function value<T>(result: Result<T>) { assert.ok(result.ok, result.msg); return result.data }
function binding(name: string, window: number, generate: ModelBinding["adapter"]["generate"]): ModelBinding {
  return { model: { providerId: "fixture", modelId: name }, adapter: { generate }, capabilities: { tools: true, vision: false },
    budget: { window, reserve: 1000, unit: "bytes", monotonic: true,
      count: request => Buffer.byteLength(JSON.stringify(request), "utf8") } }
}

test("local draft previews use the projected request and the granted tools without creating a session", async () => {
  const events = new EventBus(), sessions = new MemorySessions(events)
  let modelCalls = 0, toolCalls = 0, summaries = 0
  const smith = new Smith({ sessions, events, currentModel: () => binding("one", 32_768, async () => {
    modelCalls++
    return success({ role: "assistant", content: "ok" })
  }) })
  value(smith.registry.register(defineTool({ name: "inspect", description: "Inspect a fixture", readOnly: true, inputSchema: z.object({}),
    execute: async () => { toolCalls++; return success(null) } })))
  const options = { sessionId: "new", systemPrompt: "隐藏提示", tools: value(smith.registry.access({ tools: { inspect: "resident" } })),
    contextSections: [{ kind: "memory" as const, content: "仅注入请求" }] }
  const agent = smith.open(options), observed: string[] = []
  events.subscribe(event => { observed.push(event.type) })
  const empty = value(await agent.context.previewUsage())
  const before = value(await agent.context.previewUsage("草稿🙂"))
  assert.ok(before.used > empty.used)
  const lean = smith.open({ ...options, tools: value(smith.registry.access({})) })
  const preview = value(await lean.context.previewUsage("草稿🙂"))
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
  assert.equal(value(await sessions.read("new")), null)
  assert.deepEqual([modelCalls, toolCalls, summaries], [0, 0, 0])
  value(await lean.send("草稿🙂"))
  assert.deepEqual(value(await lean.context.getUsage())?.usage, preview)
  assert.equal(modelCalls, 1)
})

test("previewing a paged conversation reads the needed pages and leaves the persisted transcript and checkpoint intact", async () => {
  const sessions = new class extends MemorySessions {
    pages = 0
    override readHistory(id: string, before: number, limit: number): Promise<Result<HistoryPage>> {
      this.pages++
      return super.readHistory(id, before, limit)
    }
  }()
  const messages: StoredMessage[] = Array.from({ length: 60 }, (_, i) => [
    { id: "q" + i, role: "user" as const, content: "question " + i }, { id: "a" + i, role: "assistant" as const, content: "answer " + i }
  ]).flat()
  value(await sessions.replace("paged", { conversation: { prompt: "stored", messages, offset: 0 }, task: null, unverified: [], approvalRules: [] }))
  const original = value(await sessions.read("paged"))
  const model = binding("one", 100_000, async () => success({ role: "assistant", content: "ok" }))
  const smith = new Smith({ sessions, currentModel: () => model })
  const agent = smith.open({ sessionId: "paged", systemPrompt: "unused" })
  const projected = value(await agent.context.previewUsage("next"))
  assert.ok(sessions.pages > 0)
  assert.deepEqual(value(await sessions.read("paged")), original)
  assert.equal(value(await agent.context.getUsage()), null)
  value(await agent.send("next"))
  assert.deepEqual(value(await agent.context.getUsage())?.usage, projected)
})

test("managed previews follow model changes, honor cancellation, and deleted sessions", async () => {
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
  assert.equal(value(await regular.context.previewUsage()).window, 16_000)
  value(await chats.setModel(chat.id, { providerId: "fixture", modelId: "beta" }))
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
