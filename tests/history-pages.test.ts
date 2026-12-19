import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStorage, StoredSessions, SessionManager, success, type StoredMessage } from "../src/index.js"
import { must as value } from "./fixtures/runtime.js"

test("history windows skip older pages and preserve totals and tool pairs across the boundary", async t => {
  const storage = new MemoryStorage()
  const sessions = new StoredSessions(storage)
  const manager = new SessionManager(storage, sessions)
  const messages: StoredMessage[] = Array.from({ length: 129 }, (_, i) => ({ role: "user", content: String(i), id: "id-" + i }))
  messages[95] = { id: "id-95", role: "assistant", content: "", calls: [{ id: "c", name: "read", args: {} }] }
  messages[96] = { id: "id-96", role: "tool", callId: "c", result: success("ok") }
  value(await sessions.replace("window", { conversation: { prompt: "", messages, offset: 0 }, task: null, unverified: [], approvalRules: [] }))
  const reads = t.mock.method(storage, "get")
  const page = value(await manager.getHistoryWindow("window"))
  assert.equal(page.offset, 64)
  assert.equal(page.history[31].id, "id-95")
  assert.deepEqual(page.progress, { turns: 127, steps: 1 })
  assert.equal(reads.mock.calls.filter(r => r.arguments[0].startsWith('["smith:history",')).length, 2)
  const next = value(await manager.getHistoryWindow("window", page.history.length + 1))
  assert.equal(next.offset, 32)
  assert.deepEqual(next.history.slice(32), page.history)
  value(await sessions.commit("window", { append: messages.slice(0, 32).map(m => ({ ...m, id: crypto.randomUUID() })) }))
  assert.deepEqual(value(await manager.getHistoryWindow("window")).progress, { turns: 159, steps: 1 })
})

test("idle v1 migration is atomic, preserves sealed pages and IDs and refuses unresolved work", async () => {
  const storage = new MemoryStorage()
  const sessions = new StoredSessions(storage)
  const key = "smith:session:old"
  const page = JSON.stringify(["smith:history", "old", "v1", 0])
  const state = { prompt: "prior", history: [{ role: "user", content: "end" }], messageIds: ["tail"],
    active: false, pending: null, remaining: [], updatedAt: 123 }
  const prior = { historyFormat: 1, manifest: { generation: "v1", pages: 1 }, state }
  value(await storage.set(key, prior))
  assert.equal((await sessions.read("old")).code, 409)
  assert.equal((await sessions.replace("old", { conversation: { prompt: "", messages: [], offset: 0 },
    task: null, approvalRules: [], unverified: [] })).code, 409)
  assert.equal((await sessions.migrateIdleSession("old")).code, 422)
  assert.deepEqual(value(await storage.get(key)), prior)
  value(await storage.set(page, { history: Array.from({ length: 32 }, () => ({ role: "assistant", content: "ok" })),
    messageIds: Array.from({ length: 32 }, (_, i) => "m" + i) }))
  value(await storage.set("smith:inbox:old", [{ text: "pending" }]))
  assert.equal((await sessions.migrateIdleSession("old")).code, 409)
  value(await storage.remove("smith:inbox:old"))
  value(await sessions.migrateIdleSession("old"))
  value(await sessions.migrateIdleSession("old"))
  const upgraded = value(await sessions.read("old"))!
  assert.equal(upgraded.snapshot.conversation.prompt, "prior")
  assert.equal(upgraded.snapshot.updatedAt, 123)
  assert.equal(upgraded.snapshot.conversation.messages[0].id, "tail")
  assert.equal(value(await sessions.readHistory("old", 32, 32)).messages[31].id, "m31")
  assert.equal(value(await storage.get(page)), null)
  for (const outstanding of [{ active: true }, { pendingOperations: [{}] }, { approval: {} }, { inFlight: {} }]) {
    const pending = JSON.parse(JSON.stringify({ ...state, ...outstanding }))
    value(await storage.set("smith:session:pending", pending))
    assert.equal((await sessions.migrateIdleSession("pending")).code, 409)
    assert.deepEqual(value(await storage.get("smith:session:pending")), pending)
  }
})
