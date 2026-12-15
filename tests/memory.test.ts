import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import { Smith, SessionMemory, MemoryStorage, ToolRegistry, standardToolGrants, ToolPermissions,
  success, failure, type AgentEvent, type ModelRequest, type Result } from "../src/index.js"
import { testBinding } from "./fixtures/binding.js"

const scope = { sessionId: "one", executionId: "task" }
const signal = new AbortController().signal
const fact = { key: "语言", value: "TypeScript" }
const binding = testBinding({ async generate() { return success({ role: "assistant", content: "ok" }) } })
function value<T>(result: Result<T>) { assert.ok(result.ok, result.msg); return result.data }
const enabled = (store: SessionMemory) => new Smith({ currentModel: () => binding, memory: { store, approvalScope: "db" } })

test("session facts survive reopen, upsert by exact key and match keys or values, newest first", async () => {
  const storage = new MemoryStorage(), store = new SessionMemory(storage), peer = new SessionMemory(storage)
  const writes = await Promise.all(Array.from({ length: 30 }, (_, i) =>
    (i % 2 ? peer : store).change("one", { key: "fact-" + i, value: "Value " + i })))
  assert.ok(writes.every(row => row.ok))
  value(await store.change("one", fact))
  value(await peer.change("one", { ...fact, value: "Rust" }))
  const first = value(await store.search("one", { limit: 2 }))
  assert.equal(first.items[0].value, "Rust")
  assert.equal(first.nextCursor, 2)
  assert.equal(value(await peer.search("one", { query: "FACT-", cursor: 16, limit: 16 })).items.length, 14)
  assert.deepEqual(value(await store.search("one", { query: "rust" })).items, [{ key: "语言", value: "Rust" }])
  assert.equal(value(await store.search("one", { query: "TypeScript" })).items.length, 0)
  assert.equal(value(await peer.search("two")).items.length, 0)
  assert.equal((await store.change("one", { key: "  ", value: null })).ok, false)
  assert.equal((await store.change("one", { ...fact, value: " " })).ok, false)
  assert.equal((await store.change("one", fact, { signal: AbortSignal.abort() })).ok, false)
  assert.equal((await store.search("one", { limit: 0 })).ok, false)
  value(await store.removeSession("one"))
  value(await store.removeSession("one"))
  assert.deepEqual(value(await storage.keys("")), [])
})

test("lost acknowledgements, deduplication after forgetting, and notifications without plaintext", async () => {
  const backing = new MemoryStorage(), events: AgentEvent[] = []
  const store = new SessionMemory({
    get: key => backing.get(key), remove: key => backing.remove(key),
    async set(key, data) { await backing.set(key, data); throw Error("ack lost") }
  }, undefined, { emit(event) { events.push(event) } })
  const options = { operationId: "save" }
  value(await store.change("one", fact, options))
  value(await store.change("one", { key: fact.key, value: null }))
  value(await store.change("one", fact, options))
  assert.equal((await store.change("one", { ...fact, value: "changed" }, options)).ok, false)
  assert.equal(value(await store.search("one")).items.length, 0)
  assert.equal(value(await store.committed("one", "save", fact)), true)
  assert.equal(value(await store.committed("two", "save", fact)), false)
  assert.deepEqual(events.map(e => e.detail), ["saved", "deleted"])
  assert.ok(!JSON.stringify(events).includes(fact.value))
  assert.ok(!JSON.stringify(value(await backing.get(value(await backing.keys(""))[0]))).includes(fact.value))
})

test("optional assembly, atomic registration, Plan read-only and delete policy", () => {
  const memory = new SessionMemory(new MemoryStorage())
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
  const memory = new SessionMemory(new MemoryStorage())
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
  value(await memory.change("one", { ...fact, value: "revised" }))
  assert.equal((await del(stale)).code, 409)
  const removed = await del(value(await forget()).preconditionToken)
  value(removed)
  for (const [name, args, id, result] of [["save_memory", fact, "op", saved], ["delete_memory", remove, "del", removed]] as const) {
    assert.deepEqual(value(await tools().checkOutcome(name, args, id, signal, scope)), { status: "completed", result })
    assert.deepEqual(value(await tools().checkOutcome(name, args, id, signal, { ...scope, sessionId: "two" })), { status: "unknown" })
  }
  assert.equal(value(await memory.search("one")).items.length, 0)
})

test("recall uses only three recent facts, never system instructions, and honors live read permissions", async () => {
  const store = new SessionMemory(new MemoryStorage())
  const requests: ModelRequest[] = []
  const smith = new Smith({ memory: { store }, currentModel: () => testBinding({ async generate(request) {
    requests.push(request)
    return success({ role: "assistant", content: "done" })
  } }) })
  for (const key of ["oldest", "second", "third", "newest"]) value(await store.change("one", { key, value: "remember-" + key }))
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
  const store = new SessionMemory({ async get() { return failure("unavailable") },
    async set() { throw Error("unexpected write") }, async remove() { return failure("unavailable") } })
  assert.equal((await store.change("one", fact)).ok, false)
  const agent = enabled(store).open({ sessionId: "one", systemPrompt: "", grants: standardToolGrants() })
  assert.equal(value(await agent.run("hello")).status, "done")
})
