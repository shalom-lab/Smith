import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { SessionManager, MemorySessions, MemoryStorage, ProviderManager, Smith, defineTool, failure, success,
  type LLMAdapter, type ModelBinding, type Result } from "../src/index.js"

function value<T>(result: Result<T>): T {
  if (!result.ok) throw Error(result.msg)
  return result.data
}

function binding(modelId: string, generate: LLMAdapter["generate"], supportsTools = true): ModelBinding {
  return { model: { providerId: "fixture", modelId }, adapter: { generate }, capabilities: { tools: supportsTools, vision: false },
    budget: { window: 16000, reserve: 1024, count: r => JSON.stringify(r).length } }
}

test("a switch during a task applies to the next task; the running task keeps its model", { timeout: 5000 }, async () => {
  const sessions = new MemorySessions()
  const chats = new SessionManager(new MemoryStorage(), sessions)
  const { id } = value(await chats.create())
  const requests: string[] = []
  let executions = 0
  const first = binding("first", async req => {
    requests.push("first")
    if (requests.length > 1) {
      assert.match(JSON.stringify(req.messages), /tool-output/)
      return success({ role: "assistant", content: "first done" })
    }
    value(await chats.setModel(id, { providerId: "fixture", modelId: "second" }))
    return success({ role: "assistant", content: "", calls: [{ id: "one", name: "read", args: {} }] })
  })
  const second = binding("second", async req => {
    requests.push(req.model!.modelId)
    assert.equal(req.tools.length, 0)
    assert.ok(req.messages.some(m => m.role === "user" && m.content === "begin"))
    return success({ role: "assistant", content: "finished" })
  }, false)
  const smith = new Smith({ sessions, currentModel: () => first, sessionModels: {
    directory: chats, resolve: async selected => {
      assert.deepEqual(selected, second.model)
      return success(second)
    }
  } })
  value(smith.registry.register(defineTool({ name: "read", description: "read", readOnly: true, inputSchema: z.object({}),
    execute: async () => { executions++; return success("tool-output") } })))
  const agent = smith.open({ sessionId: id, systemPrompt: "", tools: value(smith.registry.access({ tools: { read: "resident" } })) })
  assert.deepEqual(value(await agent.send("begin")), { status: "done", text: "first done" })
  assert.deepEqual(value(await agent.send("next")), { status: "done", text: "finished" })
  assert.deepEqual(requests, ["first", "first", "second"])
  assert.equal(executions, 1)
})

test("failure to resolve the selected model does not send history to a fallback", async () => {
  const sessions = new MemorySessions(), chats = new SessionManager(new MemoryStorage(), sessions)
  const { id } = value(await chats.create({ providerId: "fixture", modelId: "selected" }))
  let generated = 0
  const other = binding("other", async () => { generated++; return success({ role: "assistant", content: "ok" }) })
  let missing = true
  const smith = new Smith({ sessions, currentModel: () => other, sessionModels: { directory: chats,
    resolve: () => missing ? failure("Model unavailable", 404) : success(other) } })
  const agent = smith.open({ sessionId: id, systemPrompt: "" })
  assert.equal((await agent.send("first")).code, 404)
  missing = false
  assert.match((await agent.send("second")).msg, /绑定/)
  assert.equal(generated, 0)
  value(await chats.setModel(id, null))
  assert.equal(value(await agent.send("third")).status, "done")
  value(await chats.setModel(id, { providerId: "fixture", modelId: "selected" }))
  const fixed = smith.open({ sessionId: id, systemPrompt: "", currentModel: () => other })
  assert.equal(value(await fixed.send("fourth")).status, "done")
  assert.equal(generated, 2)
})

test("stopping during credential resolution prevents a late adapter from receiving the conversation", { timeout: 5000 }, async () => {
  const storage = new MemoryStorage(), sessions = new MemorySessions()
  const chats = new SessionManager(storage, sessions)
  let started!: () => void, release!: () => void
  const waiting = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let held = false, created = 0
  let credentialSignal: AbortSignal | undefined
  const providers = new ProviderManager(storage, async (_ref, _id, signal) => {
    if (held) { credentialSignal = signal; started(); await gate }
    return success("fixture-key")
  }, async () => success(undefined))
  value(await providers.save({ id: "fixture", name: "Fixture", baseUrl: "https://example.org/v1",
    models: [{ id: "selected" }], credentialRef: "test" }, new AbortController().signal))
  const { id } = value(await chats.create({ providerId: "fixture", modelId: "selected" }))
  const smith = new Smith({ sessions, currentModel() { throw Error("unexpected fallback") },
    sessionModels: { directory: chats, resolve: (selected, signal) => providers.bind(selected, () => {
      created++
      return binding(selected.modelId, async () => { throw Error("unexpected model request") })
    }, signal) } })
  const agent = smith.open({ sessionId: id, systemPrompt: "" })
  held = true
  const running = agent.send("private")
  try {
    await waiting
    assert.deepEqual(value(await agent.command({ kind: "stop" })), { status: "stopped", drafts: ["private"] })
    assert.equal(value(await running).status, "stopped")
    assert.ok(credentialSignal?.aborted)
  } finally { release() }
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(created, 0)
})
