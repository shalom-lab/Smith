import assert from "node:assert/strict"
import test from "node:test"
import { failure, success, type Result } from "../src/core/result.js"
import { SessionManager } from "../src/session/manager.js"
import { StoredSessions, type Session } from "../src/session/store.js"
import { MemoryStorage, toJsonValue, type JsonValue } from "../src/storage/storage.js"

function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

function fixture(length: number): Session {
  return { prompt: "plan", active: false, rounds: 0, pending: null, remaining: [], expanded: [],
    history: Array.from({ length }, (_, index) => ({ role: "user", content: "message-" + index })),
    messageIds: Array.from({ length }, (_, index) => "id-" + index) }
}

test("recent reads and append checkpoints skip archived bodies and retain message IDs across pages", async () => {
  const marker = "archive-only-payload"
  const storage = new class extends MemoryStorage {
    watch = false
    touchedArchive = false
    override async set(key: string, data: JsonValue) {
      if (this.watch && JSON.stringify(data).includes(marker)) this.touchedArchive = true
      return super.set(key, data)
    }
    override async get(key: string) {
      const read = await super.get(key)
      if (this.watch && JSON.stringify(read.data).includes(marker)) this.touchedArchive = true
      return read
    }
  }()
  const source = fixture(173)
  source.history[0] = { role: "user", content: marker }
  value(await new StoredSessions(storage).save("example", source))
  storage.watch = true
  const reopened = new StoredSessions(storage)
  const recent = value(await reopened.loadRecent("example"))
  assert.ok(recent && (recent.historyOffset ?? 0) > 0)
  assert.deepEqual(recent.history, source.history.slice(recent.historyOffset))
  assert.deepEqual(recent.messageIds, source.messageIds?.slice(recent.historyOffset))
  const appended = { role: "assistant", content: "new reply" } as const
  recent.history.push(appended)
  value(await reopened.saveRecent("example", recent))
  assert.equal(storage.touchedArchive, false)
  storage.watch = false

  const reader = new StoredSessions(storage)
  const state = value(await reader.loadRecent("example"))
  assert.ok(state)
  while ((state.historyOffset ?? 0) > 0) {
    const previous = state.historyOffset!
    value(await reader.prependHistory("example", state))
    assert.ok((state.historyOffset ?? 0) < previous, "each successful read must advance toward the beginning")
  }
  assert.deepEqual(state.history, [...source.history, appended])
  assert.deepEqual(state.messageIds?.slice(0, -1), source.messageIds)
  assert.equal(new Set(state.messageIds).size, state.history.length)
})

test("a failed checkpoint cannot commit new messages or their execution metadata", async () => {
  const id = "session:with/punctuation"
  const storage = new class extends MemoryStorage {
    failHead = false
    override async set(key: string, data: JsonValue) {
      if (this.failHead && key === "smith:session:" + id) return failure("interrupted head write")
      return super.set(key, data)
    }
  }()
  const original = fixture(101)
  const store = new StoredSessions(storage)
  value(await store.save(id, original))
  const recent = value(await store.loadRecent(id))
  assert.ok(recent)
  const appended = fixture(95).history
  recent.history.push(...appended)
  recent.taskId = "task-with-new-messages"
  recent.active = true
  storage.failHead = true
  assert.equal((await store.saveRecent(id, recent)).ok, false)
  storage.failHead = false

  const restarted = new StoredSessions(storage)
  const persisted = value(await restarted.load(id))
  assert.ok(persisted)
  assert.deepEqual(persisted.history, original.history)
  assert.deepEqual(persisted.messageIds, original.messageIds)
  assert.equal(persisted.taskId, undefined)
  assert.equal(persisted.active, false)
  const retry = value(await restarted.loadRecent(id))
  assert.ok(retry)
  retry.history.push(...appended)
  retry.taskId = "retried-task"
  value(await restarted.saveRecent(id, retry))
  const committed = value(await new StoredSessions(storage).load(id))
  assert.ok(committed)
  assert.equal(committed.taskId, "retried-task")
  assert.deepEqual(committed.history, [...original.history, ...appended])
  assert.equal(new Set(committed.messageIds).size, committed.history.length)
  value(await restarted.remove(id))
  assert.deepEqual(value(await storage.keys("")), [])
})

test("legacy snapshots migrate without changing IDs and full saves can edit or truncate archived messages", async () => {
  const storage = new MemoryStorage()
  const id = "legacy"
  const original = fixture(141)
  value(await storage.set("smith:session:" + id, value(toJsonValue(original))))
  const sessions = new StoredSessions(storage)
  const legacy = value(await sessions.loadRecent(id))
  assert.ok(legacy)
  legacy.history.push({ role: "assistant", content: "after upgrade" })
  value(await sessions.saveRecent(id, legacy))
  const recent = value(await new StoredSessions(storage).loadRecent(id))
  assert.ok(recent && (recent.historyOffset ?? 0) > 0)
  const full = value(await sessions.load(id))
  assert.ok(full)
  assert.deepEqual(full.history.slice(0, -1), original.history)
  assert.deepEqual(full.messageIds?.slice(0, -1), original.messageIds)
  const survivingIds = full.messageIds!.slice(0, 6)
  full.history.splice(6)
  full.messageIds = survivingIds
  full.history[0] = { role: "user", content: "edited archived message" }
  value(await sessions.save(id, full))
  const replaced = value(await new StoredSessions(storage).load(id))
  assert.ok(replaced)
  assert.deepEqual(replaced.history, full.history)
  assert.deepEqual(replaced.messageIds, survivingIds)
  value(await sessions.remove(id))
  assert.deepEqual(value(await storage.keys("")), [])
})

test("only one of two writers can publish a checkpoint from the same paged revision", async () => {
  const storage = new MemoryStorage()
  const first = new StoredSessions(storage), second = new StoredSessions(storage)
  const id = "concurrent"
  const source = fixture(124)
  value(await first.save(id, source))
  const left = value(await first.loadRecent(id)), right = value(await second.loadRecent(id))
  assert.ok(left && right)
  left.history.push({ role: "user", content: "left" })
  right.history.push({ role: "user", content: "right" })
  const writes = await Promise.all([first.saveRecent(id, left), second.saveRecent(id, right)])
  assert.deepEqual(writes.map(result => result.code).sort((a, b) => a - b), [0, 409])
  const committed = value(await new StoredSessions(storage).load(id))
  assert.ok(committed)
  assert.deepEqual(committed.history.slice(0, -1), source.history)
  assert.deepEqual(committed.history.at(-1), { role: "user", content: writes[0].ok ? "left" : "right" })
})

test("interrupted page reclamation can resume after a deleted session disappears from reads", async () => {
  const storage = new class extends MemoryStorage {
    failOnce = false
    override async remove(key: string) {
      if (this.failOnce) {
        this.failOnce = false
        return failure("page removal interrupted")
      }
      return super.remove(key)
    }
  }()
  const sessions = new StoredSessions(storage)
  value(await sessions.save("delete", fixture(105)))
  storage.failOnce = true
  assert.equal((await sessions.remove("delete")).ok, false)
  const restarted = new StoredSessions(storage)
  assert.equal(value(await restarted.load("delete")), null)
  value(await restarted.remove("delete"))
  assert.deepEqual(value(await storage.keys("")), [])
})

test("history windows skip older pages and preserve totals and tool pairs across the boundary", async t => {
  const storage = new MemoryStorage()
  const sessions = new StoredSessions(storage)
  const manager = new SessionManager(storage, sessions)
  const state = fixture(129)
  state.history[95] = { role: "assistant", content: "", calls: [{ id: "c", name: "read", args: {} }] }
  state.history[96] = { role: "tool", callId: "c", result: success("ok") }
  value(await sessions.save("window", state))
  const reads = t.mock.method(storage, "get")
  const page = value(await manager.getHistoryWindow("window"))
  assert.equal(page.offset, 64)
  assert.equal(page.history[31].id, "id-95")
  assert.deepEqual(page.progress, { turns: 127, steps: 1 })
  assert.equal(reads.mock.calls.filter(r => r.arguments[0].startsWith('["smith:history",')).length, 2)
  const next = value(await manager.getHistoryWindow("window", page.history.length + 1))
  assert.equal(next.offset, 32)
  assert.deepEqual(next.history.slice(32), page.history)
  const recent = value(await sessions.loadRecent("window"))!
  recent.history.push(...fixture(32).history)
  value(await sessions.saveRecent("window", recent))
  assert.deepEqual(value(await manager.getHistoryWindow("window")).progress, { turns: 159, steps: 1 })
})
