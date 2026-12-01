import assert from "node:assert/strict"
import test from "node:test"
import { IDBFactory } from "fake-indexeddb"
import { ChatSessionManager, EventBus, IndexedDBStorage, MemoryOwnership, MemoryStorage, StoredSessions,
  type AgentEvent, type IStorage, type Result } from "../src/index.js"

function value<T>(r: Result<T>): T { assert.ok(r.ok, r.msg); return r.data }

test("checkpoint and index mutations commit together; rejected data leaves all keys unchanged", async () => {
  const indexed = value(await IndexedDBStorage.open({ factory: new IDBFactory(), name: "atomic" }))
  try {
    for (const store of [new MemoryStorage(), indexed]) {
      value(await store.set("old", 1))
      const apply = store.applyBatch!.bind(store)
      const rejected = await apply([{ key: "old", remove: true }, { key: "new", value: NaN }])
      assert.equal(rejected.ok, false)
      assert.equal(value(await store.get("old")), 1)
      assert.deepEqual(value(await store.keys("")), ["old"])
      value(await apply([{ key: "old", remove: true }, { key: "new", value: 2 }]))
      assert.deepEqual(value(await store.keys("")), ["new"])
      assert.equal(value(await store.get("new")), 2)
    }
  } finally { indexed.close() }
})

test("the sidebar loads only metadata, isolates broken snapshots, and recovers after repair", async () => {
  class CountReads extends MemoryStorage {
    heads = 0
    override async get(key: string) {
      if (key.startsWith("smith:session:")) this.heads++
      return super.get(key)
    }
  }
  const store = new CountReads()
  const sessions = new StoredSessions(store, undefined, new MemoryOwnership())
  const chats = new ChatSessionManager(store, sessions)
  const rows = []
  for (let i = 0; i < 40; i++) rows.push(value(await chats.create({ title: String(i) })))
  const id = rows[0].id
  value(await chats.addMessage(id, { role: "user", content: "most recent" }))
  const before = store.heads
  assert.equal(value(await chats.list())[0].id, id)
  assert.equal(store.heads, before)
  const key = "smith:session:" + id
  const prior = value(await store.get(key))
  value(await store.set(key, { historyFormat: 9 }))
  assert.equal((await chats.getHistory(id)).ok, false)
  let listed = value(await chats.list())
  assert.equal(listed.length, 40)
  assert.equal(listed.filter(row => row.unreadable).length, 1)
  assert.equal(listed.find(row => row.unreadable)?.id, id)
  assert.deepEqual(value(await chats.getHistory(rows[1].id)), [])
  value(await store.set(key, prior))
  assert.equal(value(await chats.getHistory(id)).length, 1)
  listed = value(await chats.list())
  assert.ok(listed.every(row => !row.unreadable))
})

test("existing IndexedDB directories backfill activity once and remove the index together with the head", async () => {
  const factory = new IDBFactory()
  const db = value(await IndexedDBStorage.open({ factory, name: "directory" }))
  const rows = [{ id: "old", title: "Old", createdAt: 1, updatedAt: 2 },
    { id: "bad", title: "Unreadable", createdAt: 1, updatedAt: 1 }]
  try {
    value(await db.set("smith:session-directory", rows))
    value(await db.set("smith:session:old", {
      history: [], expanded: [], active: false, rounds: 0, pending: null, prompt: "", remaining: [], updatedAt: 12
    }))
    value(await db.set("smith:session:bad", { historyFormat: -1 }))
    const open = () => new ChatSessionManager(db, new StoredSessions(db, undefined, new MemoryOwnership()))
    assert.deepEqual(value(await open().list()), [{ ...rows[0], updatedAt: 12 }, { ...rows[1], unreadable: true }])
    const index = value(await db.keys("smith:session-activity:"))
    assert.equal(index.length, 1)
    value(await open().delete("old"))
    assert.deepEqual(value(await db.keys("smith:session-activity:")), [])
    assert.deepEqual(value(await open().list()), [{ ...rows[1], unreadable: true }])
  } finally { db.close() }
})

test("a throwing persistence observer cannot change a committed Result; lifecycle events identify their session", async () => {
  const store: IStorage = new MemoryStorage()
  const events = new EventBus()
  const observed: AgentEvent[] = []
  events.subscribe(e => observed.push(e))
  const sessions = new StoredSessions(store, { emit() { throw Error("unavailable observer") } }, new MemoryOwnership())
  const chats = new ChatSessionManager(store, sessions, undefined, [], events)
  const { id } = value(await chats.create())
  value(await chats.rename(id, "new name"))
  value(await chats.clearMessages(id))
  value(await chats.delete(id))
  assert.deepEqual(observed.map(e => e.type), ["session_created", "session_renamed", "session_cleared", "session_deleted"])
  assert.ok(observed.every(e => "sessionId" in e && e.sessionId === id))
})
