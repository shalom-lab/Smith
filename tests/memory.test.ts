import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { Smith, OpenAICompatibleEmbeddings, localMemoryExtractor, StoredMemory, MemoryStorage, ToolRegistry, standardToolGrants, ToolPermissions,
  success, failure, type AgentEvent, type ModelRequest, type Result } from "../src/index.js"
import { testBinding } from "./fixtures/binding.js"

const one = { scope: "session", id: "one" } as const
const scope = { sessionId: "one", executionId: "task" }
const signal = new AbortController().signal
const fact = { key: "语言", value: "TypeScript" }
const binding = testBinding({ async generate() { return success({ role: "assistant", content: "ok" }) } })
function value<T>(result: Result<T>) { assert.ok(result.ok, result.msg); return result.data }
const enabled = (store: StoredMemory) => new Smith({ currentModel: () => binding, memory: { store, approvalScope: "db" } })

test("session facts survive reopen, upsert by exact key and match keys or values, newest first", async () => {
  const storage = new MemoryStorage(), store = new StoredMemory(storage), peer = new StoredMemory(storage)
  const writes = await Promise.all(Array.from({ length: 30 }, (_, i) =>
    (i % 2 ? peer : store).change(one, { key: "fact-" + i, value: "Value " + i })))
  assert.ok(writes.every(row => row.ok))
  value(await store.change(one, fact))
  value(await peer.change(one, { ...fact, value: "Rust" }))
  const first = value(await store.search(one, { limit: 2 }))
  assert.equal(first.items[0].value, "Rust")
  assert.equal(first.nextCursor, 2)
  assert.equal(value(await peer.search(one, { query: "FACT-", cursor: 16, limit: 16 })).items.length, 14)
  assert.deepEqual(value(await store.search(one, { query: "rust" })).items, [{ key: "语言", value: "Rust" }])
  assert.equal(value(await store.search(one, { query: "TypeScript" })).items.length, 0)
  assert.equal(value(await peer.search({ scope: "session", id: "two" })).items.length, 0)
  assert.equal((await store.change(one, { key: "  ", value: null })).ok, false)
  assert.equal((await store.change(one, { ...fact, value: " " })).ok, false)
  assert.equal((await store.change(one, fact, { signal: AbortSignal.abort() })).ok, false)
  assert.equal((await store.search(one, { limit: 0 })).ok, false)
  value(await store.removeSession("one"))
  value(await store.removeSession("one"))
  assert.deepEqual(value(await storage.keys("")), [])
})

test("lost acknowledgements, deduplication after forgetting, and notifications without plaintext", async () => {
  const backing = new MemoryStorage(), events: AgentEvent[] = []
  const store = new StoredMemory({
    get: key => backing.get(key), remove: key => backing.remove(key),
    async set(key, data) { await backing.set(key, data); throw Error("ack lost") }
  }, undefined, { emit(event) { events.push(event) } })
  const options = { operationId: "save" }
  value(await store.change(one, fact, options))
  value(await store.change(one, { key: fact.key, value: null }))
  value(await store.change(one, fact, options))
  assert.equal((await store.change(one, { ...fact, value: "changed" }, options)).ok, false)
  assert.equal(value(await store.search(one)).items.length, 0)
  assert.equal(value(await store.committed(one, "save", fact)), true)
  assert.equal(value(await store.committed({ scope: "session", id: "two" }, "save", fact)), false)
  assert.deepEqual(events.map(e => e.detail), ["saved", "deleted"])
  assert.ok(!JSON.stringify(events).includes(fact.value))
  assert.ok(!JSON.stringify(value(await backing.get(value(await backing.keys(""))[0]))).includes(fact.value))
})

test("optional assembly, atomic registration, Plan read-only and delete policy", () => {
  const memory = new StoredMemory(new MemoryStorage())
  const bare = new Smith({ currentModel: () => binding })
  assert.deepEqual(bare.registry.list("memory"), [])
  const registry = new ToolRegistry()
  value(registry.register("delete_memory", "conflict", z.object({}), async () => success(null)))
  assert.throws(() => new Smith({ currentModel: () => binding, registry, memory: { store: memory } }))
  assert.equal(registry.describe("save_memory"), undefined)
  assert.equal(registry.describe("search_memory"), undefined)
  const all = enabled(memory).registry
  const tools = all.scope(standardToolGrants())
  assert.equal(tools.permission("save_memory"), "ask")
  assert.equal(tools.permission("delete_memory"), "ask")
  assert.equal(all.scope(standardToolGrants(), { allowDelete: false }).permission("delete_memory"), "deny")
  assert.deepEqual(tools.forPlan().list!("memory").map(t => t.name), ["search_memory"])
})

test("guarded changes bind arguments, scope and revision, and recover across registry reopen", async () => {
  const memory = new StoredMemory(new MemoryStorage())
  const expanded = ["save_memory", "search_memory", "delete_memory"]
  const tools = () => enabled(memory).registry.scope(standardToolGrants())
  const prepare = () => tools().prepare("save_memory", fact, expanded, signal, undefined, scope)
  assert.equal((await tools().execute("save_memory", fact, expanded, signal, undefined, "op", scope)).ok, false)
  assert.equal((await tools().execute("search_memory", { sessionId: "two" }, expanded, signal, undefined, "op", scope)).ok, false)
  assert.equal((await tools().execute("search_memory", {}, expanded, signal)).ok, false)
  const token = value(await prepare()).preconditionToken
  const save = (input = fact, execution = scope) =>
    tools().executeApproved("save_memory", input, token, expanded, signal, undefined, "op", execution)
  assert.equal((await save({ ...fact, value: "modified" })).ok, false)
  assert.equal((await save(fact, { ...scope, sessionId: "two" })).ok, false)
  const saved = await save()
  value(saved)
  const remove = { key: fact.key }
  const forget = () => tools().prepare("delete_memory", remove, expanded, signal, undefined, scope)
  const del = (token: string) => tools().executeApproved("delete_memory", remove, token, expanded, signal, undefined, "del", scope)
  const stale = value(await forget()).preconditionToken
  value(await memory.change(one, { ...fact, value: "revised" }))
  assert.equal((await del(stale)).code, 409)
  const removed = await del(value(await forget()).preconditionToken)
  value(removed)
  for (const [name, args, id, result] of [["save_memory", fact, "op", saved], ["delete_memory", remove, "del", removed]] as const) {
    assert.deepEqual(value(await tools().checkOutcome(name, args, id, signal, scope)), { status: "completed", result })
    assert.deepEqual(value(await tools().checkOutcome(name, args, id, signal, { ...scope, sessionId: "two" })), { status: "unknown" })
  }
  assert.equal(value(await memory.search(one)).items.length, 0)
})

test("recall uses only three recent facts, never system instructions, and honors live read permissions", async () => {
  const store = new StoredMemory(new MemoryStorage())
  const requests: ModelRequest[] = []
  const smith = new Smith({ memory: { store }, currentModel: () => testBinding({ async generate(request) {
    requests.push(request)
    return success({ role: "assistant", content: "done" })
  } }) })
  for (const key of ["oldest", "second", "third", "newest"]) value(await store.change(one, { key, value: "remember-" + key }))
  const grants = new ToolPermissions(standardToolGrants())
  const agent = smith.open({ sessionId: "one", systemPrompt: "base", grants, contextSections: [{ kind: "workspace", content: "workspace" }] })
  const preview = async () => value(await agent.context.previewUsage("hello")).breakdown.some(p => p.category === "memory" && p.amount > 0)
  assert.equal(await preview(), true)
  value(await agent.run("one"))
  const messages = requests[0].messages
  assert.equal(messages.filter(m => m.role === "user" && m.content.includes("remember-")).length, 3)
  assert.ok(!JSON.stringify(messages).includes("remember-oldest"))
  assert.ok(JSON.stringify(messages).includes("workspace"))
  assert.ok(!JSON.stringify(messages.filter(m => m.role === "system")).includes("remember-"))
  for (const permission of ["ask", "deny"] as const) {
    value(grants.set("search_memory", permission))
    assert.equal(await preview(), false)
    value(await agent.run("again"))
    assert.ok(!JSON.stringify(requests.at(-1)).includes("remember-"))
  }
})

test("storage errors do not turn a write into success or block an unrelated conversation", async () => {
  const store = new StoredMemory({ async get() { return failure("unavailable") },
    async set() { throw Error("unexpected write") }, async remove() { return failure("unavailable") } })
  assert.equal((await store.change(one, fact)).ok, false)
  const agent = enabled(store).open({ sessionId: "one", systemPrompt: "", grants: standardToolGrants() })
  assert.equal(value(await agent.run("hello")).status, "done")
})

test("shared memory scopes are host-bound and approvals cannot follow a project move", async () => {
  const store = new StoredMemory(new MemoryStorage())
  let projectId = "one"
  const smith = new Smith({ currentModel: () => binding, memory: { store,
    resolve: async () => ({ userId: "one", projectId }), approvalScope: "test" } })
  const tools = smith.registry.scope(standardToolGrants())
  const expanded = ["save_memory", "search_memory"]
  const input = { scope: "project", ...fact }
  const prepare = () => tools.prepare("save_memory", input, expanded, signal, undefined, scope)
  const write = (token: string) => tools.executeApproved("save_memory", input, token, expanded, signal, undefined, "op", scope)
  const token = value(await prepare()).preconditionToken
  projectId = "different"
  assert.equal((await write(token)).code, 409)
  projectId = "one"
  value(await write(token))
  const search = (query: object) => tools.execute("search_memory", query, expanded, signal, undefined, "read", scope)
  assert.deepEqual(value(await search({ scope: "project" })), { items: [fact], nextCursor: null })
  assert.deepEqual(value(await search({ scope: "user" })), { items: [], nextCursor: null })
  assert.equal((await search({ scope: "project", id: "different" })).ok, false)
  value(await store.removeSession("one"))
  assert.equal(value(await store.snapshot({ scope: "project", id: "one" })).items.length, 1)
  value(await store.removeProject("one"))
  assert.equal(value(await store.snapshot({ scope: "project", id: "one" })).items.length, 0)
})

test("keyword, pin and semantic recall share one ranking per task, with no preview traffic", async () => {
  const store = new StoredMemory(new MemoryStorage())
  const requests: ModelRequest[] = []
  let batches = 0
  const smith = new Smith({ currentModel: () => testBinding({ async generate(request) {
    requests.push(request)
    if (requests.length === 1) return success({ role: "assistant", content: "", calls: [{ id: "lookup", name: "search_tools", args: {} }] })
    return success({ role: "assistant", content: "done" })
  } }), memory: { store, resolve: async () => ({ userId: "a", projectId: "p" }),
    embedding: { async embed(texts) {
      batches++
      return texts.map((text, i) => i === 0 || text.includes("音量") ? [1,0] : [0,1])
    } } } })
  value(await store.change({ scope: "user", id: "a" }, { key: "音量", value: "轻声", kind: "preference" }))
  value(await store.change({ scope: "project", id: "p" }, { key: "目录", value: "项目资料", pinned: true }))
  value(await store.change(one, fact))
  for (let i = 0; i < 4; i++) value(await store.change(one, { key: "other" + i, value: "filler" }))
  const runtime = smith.open({ sessionId: "one", systemPrompt: "", grants: standardToolGrants() })
  value(await runtime.context.previewUsage("草稿"))
  assert.equal(batches, 0)
  value(await runtime.run("语言如何设置？"))
  assert.equal(requests.length, 2)
  assert.equal(batches, 1)
  for (const req of requests) {
    const content = JSON.stringify(req.messages)
    for (const item of ["TypeScript","项目资料","轻声"]) assert.ok(content.includes(item))
    assert.ok(!content.includes("filler"))
  }
  value(await runtime.run("new task"))
  assert.equal(batches, 2)
})

test("embedding adapter restores order, fails closed on malformed batches and falls back to local matches", async () => {
  let broken = false
  const embedding = new OpenAICompatibleEmbeddings({ baseUrl: "https://fixture.invalid", modelName: "vector",
    fetch: async (url, init) => {
      assert.equal(String(url), "https://fixture.invalid/embeddings")
      assert.equal(JSON.parse(String(init?.body)).model, "vector")
      return Response.json({ data: [{ index: 1, embedding: [1,0] }, { index: broken ? 1 : 0, embedding: [0,1] }] })
    } })
  assert.deepEqual(await embedding.embed(["a","b"], signal), [[0,1],[1,0]])
  broken = true
  await assert.rejects(embedding.embed(["a","b"], signal))
  const store = new StoredMemory(new MemoryStorage())
  value(await store.change(one, fact))
  const smith = new Smith({ currentModel: () => binding, memory: { store, embedding } })
  const tools = smith.registry.scope(standardToolGrants())
  const found = value(await tools.execute("search_memory", { query: "typescript" }, ["search_memory"], signal, undefined, "read", scope))
  assert.ok(JSON.stringify(found).includes("TypeScript"))
})

test("background extraction never stalls the answer, retries once and honors opt-in, scope and Plan", async () => {
  const store = new StoredMemory(new MemoryStorage())
  let calls = 0
  const smith = new Smith({ currentModel: () => binding, memory: { store, extractor: {
    async extract(input, signal) {
      if (++calls === 1) throw Error("temporary")
      return localMemoryExtractor.extract(input, signal)
    }
  } } })
  const grants = standardToolGrants()
  const open = (mode: "plan" | "execute") => smith.open({ sessionId: "one", systemPrompt: "", grants, mode })
  value(await open("execute").run("我偏好简单"))
  grants.set("save_memory", "discoverable")
  value(await open("plan").run("我喜欢分析"))
  await smith.flushMemory()
  assert.equal(calls, 0)
  value(await open("execute").run("我的语言是中文。我偏好简洁。我的密码是不可保存"))
  assert.equal(calls, 0)
  await smith.flushMemory()
  assert.equal(calls, 2)
  const entries = value(await store.snapshot(one)).items
  assert.equal(entries.length, 2)
  assert.ok(!JSON.stringify(entries).includes("不可保存"))
  value(await open("execute").run("我的语言是英语。我偏好简洁"))
  await smith.flushMemory()
  assert.deepEqual(value(await store.snapshot(one)).items, entries)
})

test("slow extraction cannot resurrect deleted facts, write after permission revocation or recreate a session", async () => {
  for (const action of ["forget","revoke","remove","close"]) {
    const store = new StoredMemory(new MemoryStorage())
    let finish!: () => void, started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const wait = new Promise<void>(resolve => { finish = resolve })
    const grants = standardToolGrants()
    grants.set("save_memory", "discoverable")
    const smith = new Smith({ currentModel: () => binding, memory: { store, extractor: {
      async extract() { started(); await wait; return [fact] }
    } } })
    if (action === "forget") value(await store.change(one, fact))
    value(await smith.open({ sessionId: "one", systemPrompt: "", grants }).run("go"))
    await ready
    if (action === "forget") value(await store.change(one, { key: fact.key, value: null }))
    if (action === "revoke") grants.delete("save_memory")
    if (action === "remove") {
      await (smith.sessions as import("../src/session/store.js").MemorySessions).remove("one")
      value(await store.removeSession("one"))
    }
    if (action === "close") smith.close()
    finish()
    await smith.flushMemory()
    assert.equal(value(await store.snapshot(one)).items.length, 0, action)
  }
})

test("changing a fact or revoking access invalidates a cached task without sending previews or blocked traffic", async () => {
  const store = new StoredMemory(new MemoryStorage())
  value(await store.change(one, fact))
  const grants = standardToolGrants()
  let batches = 0
  const messages: string[] = []
  const smith = new Smith({ memory: { store, embedding: { async embed(texts) {
    batches++
    return texts.map(() => [1])
  } } }, currentModel: () => testBinding({ async generate(request) {
    messages.push(JSON.stringify(request.messages))
    if (messages.length === 1) value(await store.change(one, { ...fact, value: "updated" }))
    if (messages.length === 2) grants.delete("search_memory")
    if (messages.length < 3) return success({ role: "assistant", content: "", calls: [{ id: "call-" + messages.length, name: "search_tools", args: {} }] })
    return success({ role: "assistant", content: "done" })
  } }) })
  value(await smith.open({ sessionId: "one", systemPrompt: "", grants }).run("语言"))
  assert.match(messages[0], /TypeScript/)
  assert.match(messages[1], /updated/)
  assert.doesNotMatch(messages[2], /updated|TypeScript/)
  assert.equal(batches, 2)
  value(await smith.open({ sessionId: "one", systemPrompt: "", grants: standardToolGrants(), allowNetwork: false }).run("语言"))
  assert.equal(batches, 2)
})

test("a slow semantic query drops a result deleted during embedding", async () => {
  const store = new StoredMemory(new MemoryStorage())
  value(await store.change(one, fact))
  const smith = new Smith({ currentModel: () => binding, memory: { store, embedding: { async embed(texts) {
    value(await store.change(one, { key: fact.key, value: null }))
    return texts.map(() => [1])
  } } } })
  const result = await smith.registry.scope(standardToolGrants()).execute("search_memory", { query: "language" }, ["search_memory"], signal, undefined, "query", scope)
  assert.equal(result.code, 409)
  assert.ok(!JSON.stringify(result).includes("TypeScript"))
})
