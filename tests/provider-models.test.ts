import test from "node:test"
import assert from "node:assert/strict"
import {
  createOpenAIAdapter, failure, MemoryLock, MemoryStorage, ProviderManager, SessionManager, Smith, StoredSessions, success,
  type ModelSelection, type ProviderConfig, type Result
} from "../src/index.js"

const signal = new AbortController().signal
const budget = { window: 4096, reserve: 128, count: () => 10 }
const selected = { providerId: "personal", modelId: "deepseek-chat" }
const config: ProviderConfig = {
  id: selected.providerId, name: "Personal", baseUrl: "https://example.org/v1", credentialRef: "vault-ref",
  protocol: "responses", models: [{ id: selected.modelId, name: "DeepSeek-My", protocol: "chat-completions",
    capabilities: { tools: false, vision: true } }]
}
function data<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("renaming never changes the wire ID, route, default or pinned chat, even after rediscovery", async () => {
  const storage = new MemoryStorage()
  const providers = new ProviderManager(storage, async () => success("private-key"), async () => success(undefined))
  const sessions = new StoredSessions(storage, undefined, new MemoryLock())
  const chats = new SessionManager(storage, sessions)
  const { id } = data(await chats.create(selected))
  data(await providers.save(config, signal))
  data(await providers.setDefault(selected.providerId, selected.modelId))
  const calls: { path: string; model: string }[] = []
  const resolve = (selection: ModelSelection, active: AbortSignal) => providers.bind(selection, (info, model, key) => {
    assert.equal(key, "private-key")
    assert.ok(!("credentialRef" in info))
    return { budget, adapter: createOpenAIAdapter({ baseUrl: info.baseUrl, getApiKey: () => key, stream: false,
      fetch: async (url, init) => {
        calls.push({ path: new URL(String(url)).pathname, model: JSON.parse(String(init?.body)).model })
        return Response.json({ choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }] })
      }
    }, model.protocol) }
  }, active)
  const smith = new Smith({ sessions, currentModel() { throw Error("unexpected fallback") },
    sessionModels: { directory: chats, resolve, getDefault: () => providers.getDefault() } })
  const before = data(await smith.resolveSessionModel(id, signal))
  assert.deepEqual(before.capabilities, { tools: false, vision: true })
  const agent = smith.open({ sessionId: id, systemPrompt: "" })
  assert.equal(data(await agent.send("first")).status, "done")
  const remote = await providers.discoverModels({ ...config, models: [] }, (info, key) => {
    assert.equal(info.models.length, 0)
    assert.equal(key, "private-key")
    return { async listModels() { return success([{ id: selected.modelId, displayName: "Remote" }]) } }
  }, signal)
  assert.equal(data(remote)[0].displayName, "Remote")
  assert.equal(data(await providers.get(config.id))?.models[0].name, "DeepSeek-My")
  for (const name of [" 改名 ", "   "]) {
    const info = data(await providers.save({ ...config, models: [{ ...config.models[0], name }] }, signal))
    assert.equal(info.models[0].name, name.trim() || undefined)
    assert.deepEqual(data(await providers.getDefault()), selected)
    assert.deepEqual(data(await chats.getModel(id)), selected)
    assert.equal(data(await smith.resolveSessionModel(id, signal)).routeKey, before.routeKey)
  }
  assert.equal(data(await agent.send("second")).status, "done")
  assert.deepEqual(calls, Array(2).fill({ path: "/v1/chat/completions", model: "deepseek-chat" }))
  assert.ok(!JSON.stringify(data(await storage.get("smith:providers"))).includes("private-key"))

  const other = { ...config, id: "company", models: [{ id: selected.modelId }] }
  data(await providers.save(other, signal))
  const inherited = data(await resolve({ ...selected, providerId: other.id }, signal))
  assert.deepEqual(inherited.capabilities, { tools: true, vision: false })
  assert.notEqual(inherited.routeKey, before.routeKey)
  const unpinned = data(await chats.create())
  assert.deepEqual(data(await smith.resolveSessionModel(unpinned.id, signal)).model, selected)
  data(await providers.setDefault(other.id, selected.modelId))
  assert.equal(data(await smith.resolveSessionModel(unpinned.id, signal)).model.providerId, other.id)
  data(await providers.remove(config.id))
  assert.equal((await agent.send("private")).code, 404)
  assert.equal(calls.length, 2)
})

test("0.1 provider settings, chat and queued input upgrade on write without a second catalog", async () => {
  const storage = new MemoryStorage()
  const sessions = new StoredSessions(storage, undefined, new MemoryLock())
  const chats = new SessionManager(storage, sessions)
  const meta = data(await chats.create())
  const legacy = { providerId: config.id, modelName: selected.modelId }
  const old = { providers: [{ id: config.id, name: config.name, baseUrl: config.baseUrl, models: [selected.modelId],
    textOnlyModels: [selected.modelId], modelProtocols: { [selected.modelId]: "responses" } }], selection: legacy }
  data(await storage.set("smith:providers", old))
  data(await storage.set("smith:session-directory", [{ ...meta, ...legacy }]))
  const key = "smith:session:" + meta.id
  const head = data(await storage.get(key))
  assert.ok(head && typeof head === "object")
  data(await storage.set(key, { ...head, queue: [{ id: "input", text: "queued", taskId: null, createdAt: 1, route: legacy }] }))
  const providers = new ProviderManager(storage, async () => failure("unused"), async () => success(undefined))
  assert.deepEqual(data(await providers.getDefault()), selected)
  assert.deepEqual(data(await chats.getModel(meta.id)), selected)
  assert.deepEqual(data(await sessions.inputQueue.list(meta.id))[0].route, selected)
  assert.deepEqual(data(await providers.get(config.id))?.models, [
    { id: selected.modelId, capabilities: { tools: false }, protocol: "responses" }
  ])
  assert.deepEqual(data(await storage.get("smith:providers")), old)
  data(await providers.setDefault(config.id, selected.modelId))
  data(await chats.rename(meta.id, "new title"))
  data(await sessions.inputQueue.edit(meta.id, "input", "next"))
  for (const key of ["smith:providers", "smith:session-directory", "smith:session:" + meta.id]) {
    const json = JSON.stringify(data(await storage.get(key)))
    assert.doesNotMatch(json, /modelName|modelProtocols|textOnlyModels/)
    assert.match(json, /modelId/)
  }
})

test("invalid overrides fail before credential access and callbacks cannot edit the saved models", async () => {
  let keys = 0
  const providers = new ProviderManager(new MemoryStorage(), async () => { keys++; return success("key") }, async info => {
    if (info.models[0].capabilities) info.models[0].capabilities.tools = true
    return success(undefined)
  })
  for (const models of [[], [{ id: "m", protocol: "invalid" }], [{ id: "m", capabilities: { vision: "yes" } }],
    [{ id: "m", capabilities: { typo: true } }], [{ id: "m" }, { id: " m" }]]) {
    assert.equal((await providers.save({ ...config, models } as ProviderConfig, signal)).ok, false)
  }
  assert.equal(keys, 0)
  data(await providers.save(config, signal))
  assert.equal(data(await providers.get(config.id))?.models[0].capabilities?.tools, false)
  assert.equal((await providers.setDefault(config.id, "DeepSeek-My")).ok, false)
})

test("custom context cannot enable tools on a disabled model or send a partial selection", async () => {
  const sessions = new StoredSessions(new MemoryStorage(), undefined, new MemoryLock())
  const chats = new SessionManager(new MemoryStorage(), sessions)
  assert.equal((await chats.create({ providerId: "personal" })).ok, false)
  assert.equal((await chats.create({ modelId: "deepseek-chat" })).ok, false)
  const { id } = data(await chats.create())
  let sent = false
  const smith = new Smith({ sessions, currentModel: () => ({
    model: selected, capabilities: { tools: false, vision: false }, budget,
    adapter: { generate: async request => {
      assert.deepEqual(request.tools, [])
      sent = true
      return success({ role: "assistant", content: "OK" })
    } }
  }) })
  const chat = smith.open({ sessionId: id, systemPrompt: "", buildContext: (_prompt, messages, tools) => {
    assert.deepEqual(tools, [])
    return success({ model: selected, messages, tools: [{ name: "unavailable", description: "", inputSchema: {} }] })
  } })
  data(await chat.send("hello"))
  assert.ok(sent)
})

test("get and remove use the saved connection ID even when two connections share one model", async () => {
  const providers = new ProviderManager(new MemoryStorage(), async () => success("key"), async () => success(undefined))
  const personal = "deepseek-my", company = "deepseek-work"
  for (const providerId of [personal, company]) data(await providers.save({ ...config, id: providerId }, signal))
  data(await providers.setDefault(company, selected.modelId))
  for (const unrelated of ["deepseek", selected.modelId, "DeepSeek-My"]) {
    assert.equal(data(await providers.get(unrelated)), null)
    data(await providers.remove(unrelated))
  }
  assert.equal(data(await providers.get(personal))?.id, personal)
  data(await providers.remove(personal))
  assert.equal(data(await providers.get(personal)), null)
  assert.deepEqual(data(await providers.list()).map(p => p.id), [company])
  assert.deepEqual(data(await providers.getDefault()), { providerId: company, modelId: selected.modelId })
})

test("provider token limits constrain both protocols without changing the host budget", async () => {
  const manager = new ProviderManager(new MemoryStorage(), async () => success("key"), async () => success(undefined))
  const hostBudget = { unit: "tokens" as const, window: 1024, reserve: 120, count: () => 12 }
  const capabilities = { contextWindowTokens: 512, maxOutputTokens: 80 }
  for (const protocol of ["chat-completions", "responses"] as const) {
    const provider = { ...config, models: [{ id: selected.modelId, protocol, capabilities }] }
    data(await manager.save(provider, signal))
    let body: Record<string, unknown> | undefined
    const binding = data(await manager.bind(selected, (info, model) => ({
      budget: hostBudget,
      adapter: createOpenAIAdapter({ baseUrl: info.baseUrl, stream: false, fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body))
        return Response.json(protocol === "responses"
          ? { status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] }
          : { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })
      } }, model.protocol)
    }), signal))
    assert.equal(binding.budget.window, 512)
    assert.equal(hostBudget.window, 1024)
    assert.equal(binding.model.maxTokens, 80)
    assert.equal(binding.capabilities.tools, true)
    assert.equal(binding.capabilities.vision, false)
    const smith = new Smith({ currentModel: () => binding })
    data(await smith.open({ sessionId: protocol, systemPrompt: "" }).send("hello"))
    assert.equal(body?.[protocol === "responses" ? "max_output_tokens" : "max_completion_tokens"], 80)
  }
  const adapter = { async generate() { return failure("unused") } }
  for (const unit of ["tokens", "bytes", "units"] as const) {
    const window = unit === "tokens" ? 250 : 2000
    const binding = data(await manager.bind(selected, () => ({
      adapter, budget: { ...hostBudget, unit, window, reserve: 40 }
    }), signal))
    assert.equal(binding.budget.window, window)
    assert.equal(binding.model.maxTokens, unit === "tokens" ? 40 : 80)
  }
})

test("invalid token limits never reach a probe, and a custom context cannot exceed either limit", async () => {
  const manager = new ProviderManager(new MemoryStorage(), async () => success("key"), async () => success(undefined))
  for (const caps of [{ contextWindowTokens: 0 }, { maxOutputTokens: -1 }, { maxOutputTokens: 1.5 },
    { contextWindowTokens: 100, maxOutputTokens: 120 }]) {
    assert.equal((await manager.save({ ...config, models: [{ id: "m", capabilities: caps }] }, signal)).ok, false)
  }
  const sent: (number | undefined)[] = []
  let size = 16
  const smith = new Smith({ currentModel: () => ({
    model: selected, capabilities: { tools: true, vision: false, contextWindowTokens: 100, maxOutputTokens: 32 },
    budget: { unit: "tokens", window: 2000, reserve: 40, count: () => size },
    adapter: { async generate(request) {
      sent.push(request.model?.maxTokens)
      return success({ role: "assistant", content: "ok" })
    } }
  }) })
  const chat = smith.open({ sessionId: "bounded", systemPrompt: "", buildContext: (_prompt, messages) =>
    success({ model: { ...selected, maxTokens: 500 }, messages, tools: [] }) })
  data(await chat.send("hello"))
  size = 61
  const suspended = data(await chat.send("too long"))
  assert.ok(suspended.status === "suspended" && suspended.suspension.reason === "error")
  assert.equal(suspended.suspension.code, 413)
  assert.deepEqual(sent, [32])
})
