import assert from "node:assert/strict"
import test from "node:test"
import { ProviderManager } from "../src/host/config/providers.js"
import { OPENAI_COMPATIBLE_PRESETS } from "../src/host/config/provider-presets.js"
import { failure, success } from "../src/kernel/result.js"
import { testModel } from "../src/kernel/model/test-model.js"
import { MemoryStorage } from "../src/kernel/storage/storage.js"

const signal = new AbortController().signal

test("legacy provider entries resolve protocols on read and explicit overrides survive reopening", async () => {
  const store = new MemoryStorage()
  const official = { id: "my-account", name: "Company", baseUrl: "https://api.openai.com/v1", models: ["fixture"] }
  const proxy = { ...official, id: "openai", baseUrl: "https://private.example/v1" }
  const legacy = { providers: [official, proxy], selection: { providerId: proxy.id, modelName: "fixture" } }
  assert.ok((await store.set("smith:providers", legacy)).ok)
  const probed: string[] = []
  const open = () => new ProviderManager(store, async () => failure("no credential"), async info => {
    probed.push(info.protocol)
    return success(undefined)
  })
  const providers = open()
  assert.deepEqual((await providers.list()).data?.map(info => info.protocol), ["responses", "chat-completions"])
  assert.deepEqual((await providers.get(proxy.id)).data?.textOnlyModels, [])
  assert.deepEqual((await store.get("smith:providers")).data, legacy)
  assert.ok((await providers.saveAfterTest({ ...official, protocol: "chat-completions" }, signal)).ok)
  assert.ok((await providers.saveAfterTest({ ...proxy, protocol: "responses", textOnlyModels: ["fixture"] }, signal)).ok)
  assert.deepEqual(probed, ["chat-completions", "responses"])
  const reopened = open()
  assert.deepEqual((await reopened.list()).data?.map(info => info.protocol), probed)
  assert.deepEqual((await reopened.getDefault()).data, legacy.selection)
  assert.deepEqual((await reopened.get(proxy.id)).data?.textOnlyModels, ["fixture"])
  assert.equal((await reopened.connect(proxy.id, async info => success(info.protocol))).data, "responses")
  // Simulate an untyped JS consumer. Invalid protocols must not trigger a credential or connection probe.
  assert.equal((await reopened.saveAfterTest({ ...proxy, protocol: "bogus" as never }, signal)).ok, false)
  for (const textOnlyModels of [["unknown"], ["fixture", "fixture"]])
    assert.equal((await reopened.saveAfterTest({ ...proxy, textOnlyModels }, signal)).ok, false)
  assert.equal(probed.length, 2)
  assert.deepEqual(OPENAI_COMPATIBLE_PRESETS.map(p => [p.id, p.protocol]), [
    ["openai", "responses"], ["deepseek", "chat-completions"], ["openrouter", "chat-completions"]
  ])
})

test("explicit text probe requests only the chosen model and returns its adapter's diagnostic", async () => {
  const model = { providerId: "p", modelName: "fixture" }
  let calls = 0
  const result = await testModel({ model, adapter: { async generate(request, active, onDelta) {
    calls++
    assert.equal(request.model, model)
    assert.equal(active, signal)
    assert.equal(onDelta, undefined)
    assert.deepEqual(request.tools, [])
    assert.equal(request.messages.length, 1)
    assert.equal(request.messages[0].role, "user")
    return success({ role: "assistant", content: "OK" })
  } } }, signal)
  assert.ok(result.ok)
  assert.equal(calls, 1)
  const error = failure("model_not_found", 404)
  assert.deepEqual(await testModel({ model, adapter: { generate: async () => error } }, signal), error)
  assert.equal((await testModel({ model, adapter: {
    generate: async () => success({ role: "assistant", content: " " })
  } }, signal)).ok, false)
  assert.equal((await testModel({ model, adapter: {
    generate: async () => success({ role: "assistant", content: "O", stopReason: "length" })
  } }, signal)).ok, false)
  assert.equal((await testModel({ model, adapter: {
    generate: async () => success({ role: "assistant", content: "OK", calls: [{ id: "1", name: "unexpected", args: {} }] })
  } }, signal)).ok, false)
})

test("model probe cancellation interrupts an adapter even when it ignores its signal", async () => {
  const model = { providerId: "p", modelName: "m" }
  const stop = new AbortController()
  let start!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const run = testModel({ model, adapter: { generate: () => { start(); return new Promise(() => {}) } } }, stop.signal)
  await started
  stop.abort()
  assert.match((await run).msg, /取消/)
})
