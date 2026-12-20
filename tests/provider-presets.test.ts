import assert from "node:assert/strict"
import test from "node:test"
import { createOpenAIAdapter, getProviderPresets, OPENAI_COMPATIBLE_PRESETS, type ProviderPreset } from "../src/index.js"

test("hosts can order, extend and discard presets without modifying defaults", () => {
  const custom: ProviderPreset = { id: "lab", name: "Lab", baseUrl: "https://example.org/v1",
    protocol: "chat-completions", requiresApiKey: true }
  const first = getProviderPresets(["deepseek", custom, "openai", "ollama"])
  assert.deepEqual(first.map(p => p.id), ["deepseek", "lab", "openai", "ollama"])
  assert.notEqual(first[1], custom)
  assert.ok(first.every(Object.isFrozen))
  first.reverse().pop()
  assert.deepEqual(getProviderPresets().map(p => p.id), ["openai", "deepseek", "openrouter", "ollama"])
  assert.deepEqual(OPENAI_COMPATIBLE_PRESETS.map(p => p.id), ["openai", "deepseek", "openrouter"])
  assert.deepEqual(getProviderPresets([]), [])
  assert.throws(() => getProviderPresets(["ollama", "ollama"]), RangeError)
  assert.throws(() => getProviderPresets([{ ...custom, id: "openai" }]), RangeError)
  assert.throws(() => getProviderPresets([{ ...custom, baseUrl: "invalid" }]))
  // @ts-expect-error Reject misspelled built-ins at compile time and for JavaScript callers.
  assert.throws(() => getProviderPresets(["ollma"]), RangeError)
})

test("Ollama preset uses the local Chat Completions endpoint without authorization", async () => {
  const [preset] = getProviderPresets(["ollama"])
  assert.equal(preset.requiresApiKey, false)
  assert.equal(preset.protocol, "chat-completions")
  const urls: string[] = []
  const adapter = createOpenAIAdapter({ baseUrl: preset.baseUrl, modelId: "fixture", fetch: async (url, init) => {
    urls.push(String(url))
    assert.equal(new Headers(init?.headers).has("authorization"), false)
    return init?.method === "GET" ? Response.json({ data: [{ id: "fixture" }] })
      : Response.json({ choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] })
  } }, preset.protocol)
  const signal = new AbortController().signal
  assert.ok((await adapter.listModels(signal)).ok)
  assert.ok((await adapter.generate({ messages: [], tools: [] }, signal)).ok)
  assert.deepEqual(urls, ["http://127.0.0.1:11434/v1/models", "http://127.0.0.1:11434/v1/chat/completions"])
})
