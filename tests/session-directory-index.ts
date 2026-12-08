import assert from "node:assert/strict"
import test from "node:test"
import { IDBFactory } from "fake-indexeddb"
import { SessionManager, EventBus, IndexedDBStorage, MemoryLock, MemoryStorage, PromptManager, StoredSessions,
  type AgentEvent, type IStorage, type Result } from "../src/index.js"

function value<T>(r: Result<T>): T { assert.ok(r.ok, r.msg); return r.data }

class CountPageReads extends MemoryStorage {
  pageReads = 0
  override async get(key: string) {
    if (key.startsWith('["smith:history",')) this.pageReads++
    return super.get(key)
  }
}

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
  const sessions = new StoredSessions(store, undefined, new MemoryLock())
  const chats = new SessionManager(store, sessions)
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

test("IndexedDB directories list activity from the index and remove it together with the head", async () => {
  const factory = new IDBFactory()
  const db = value(await IndexedDBStorage.open({ factory, name: "directory" }))
  const rows = [{ id: "old", title: "Old", workspaces: [], createdAt: 1, updatedAt: 2 },
    { id: "bad", title: "Unreadable", workspaces: [], createdAt: 1, updatedAt: 1 }]
  try {
    value(await db.set("smith:session-directory", rows))
    const writer = new StoredSessions(db, undefined, new MemoryLock())
    value(await writer.replace("old", { conversation: { prompt: "", messages: [], offset: 0 }, task: null, unverified: [], approvalRules: [] }))
    const updatedAt = value(await writer.read("old"))?.snapshot.updatedAt
    value(await db.set("smith:session:bad", { historyFormat: -1 }))
    const open = () => new SessionManager(db, new StoredSessions(db, undefined, new MemoryLock()))
    assert.deepEqual(value(await open().list()), [{ ...rows[0], updatedAt, workspaces: [] },
      { ...rows[1], unreadable: true, workspaces: [] }])
    const index = value(await db.keys("smith:session-activity:"))
    assert.equal(index.length, 1)
    value(await open().delete("old"))
    assert.deepEqual(value(await db.keys("smith:session-activity:")), [])
    assert.deepEqual(value(await open().list()), [{ ...rows[1], unreadable: true, workspaces: [] }])
  } finally { db.close() }
})

test("appending and changing the prompt preserve sealed pages and existing message IDs", async () => {
  const store = new CountPageReads(), sessions = new StoredSessions(store, undefined, new MemoryLock())
  const prompts = new PromptManager(store)
  const chats = new SessionManager(store, sessions, prompts)
  const { id } = value(await chats.create())
  const template = value(await prompts.create({ name: "Review", content: "Review this." }))
  value(await chats.addMessages(id, Array.from({ length: 96 }, (_, i) => ({ role: "user", content: String(i) }))))
  const initial = value(await chats.getHistory(id))
  const prefix = '["smith:history","' + id + '",'
  const pages = value(await store.keys(prefix))
  store.pageReads = 0
  value(await chats.applyPrompt(id, template.id))
  value(await chats.addMessage(id, { role: "assistant", content: "reviewed" }))
  assert.equal(store.pageReads, 0)
  const currentPages = value(await store.keys(prefix))
  assert.equal(currentPages.length, pages.length + 1)
  assert.ok(pages.every(key => currentPages.includes(key)))
  assert.equal(value(await sessions.read(id))?.snapshot.conversation.prompt, "Review this.")
  const all = value(await chats.getHistory(id))
  assert.deepEqual(all.slice(0, -1), initial)
  assert.equal(all.length, 97)
})

test("clearing or deleting a paged chat needs only a healthy idle checkpoint, even when an older page is unreadable", async () => {
  const store = new CountPageReads()
  const sessions = new StoredSessions(store, undefined, new MemoryLock())
  const chats = new SessionManager(store, sessions)
  for (const action of ["clear", "delete"]) {
    const { id } = value(await chats.create({ title: "研究记录", providerId: "p", modelName: "m", systemPrompt: "记录出处" }))
    value(await chats.addMessages(id, Array.from({ length: 80 }, (_, i) => ({ role: "user", content: String(i) }))))
    const prefix = '["smith:history","' + id + '",'
    const pages = value(await store.keys(prefix))
    assert.equal(pages.length, 2)
    value(await store.set(pages[0], { unreadable: true }))
    assert.equal((await chats.getHistory(id)).ok, false)
    assert.ok(value(await chats.list())[0].unreadable)
    store.pageReads = 0
    value(await chats.addMessage(id, { role: "user", content: "最新消息" }))
    assert.ok(value(await chats.list())[0].unreadable)
    if (action === "clear") {
      value(await chats.clearMessages(id))
      const [entry] = value(await chats.list())
      assert.equal(entry.unreadable, undefined)
      assert.equal(entry.title, "研究记录")
      assert.deepEqual(value(await chats.getModel(id)), { providerId: "p", modelName: "m" })
      assert.deepEqual(value(await chats.getHistory(id)), [])
      assert.equal(value(await sessions.read(id))?.snapshot.conversation.prompt, "记录出处")
      value(await chats.delete(id))
    } else {
      value(await chats.delete(id))
      assert.equal(value(await sessions.read(id)), null)
    }
    assert.equal(store.pageReads, 0)
    assert.deepEqual(value(await store.keys(prefix)), [])
    assert.deepEqual(value(await chats.list()), [])
  }
})

test("a throwing persistence observer cannot change a committed Result; lifecycle events identify their session", async () => {
  const store: IStorage = new MemoryStorage()
  const events = new EventBus()
  const observed: AgentEvent[] = []
  events.subscribe(e => observed.push(e))
  const sessions = new StoredSessions(store, { emit() { throw Error("unavailable observer") } }, new MemoryLock())
  const chats = new SessionManager(store, sessions, undefined, [], events)
  const { id } = value(await chats.create())
  value(await chats.rename(id, "new name"))
  value(await chats.clearMessages(id))
  value(await chats.delete(id))
  assert.deepEqual(observed.map(e => e.type), ["session_created", "session_renamed", "session_cleared", "session_deleted"])
  assert.ok(observed.every(e => "sessionId" in e && e.sessionId === id))
})
