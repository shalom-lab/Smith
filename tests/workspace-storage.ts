import assert from "node:assert/strict"
import test from "node:test"
import { IDBFactory } from "fake-indexeddb"
import { failure, type Result } from "../src/kernel/result.js"
import { MemoryLock } from "../src/kernel/session/lock.js"
import { IndexedDBStorage } from "../src/adapters/browser/indexeddb.js"
import { MemoryStorage, type JsonValue } from "../src/kernel/storage/storage.js"
import { StorageWorkspaceFiles } from "../src/adapters/browser/storage-workspace.js"

const signal = new AbortController().signal
const path = "docs/README.md"
function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("virtual file keys isolate workspaces and internal storage; stale writes preserve the published text", async () => {
  const storage = new MemoryStorage()
  value(await storage.set(path, "host data"))
  const files = new StorageWorkspaceFiles(storage, "one")
  const peer = new StorageWorkspaceFiles(storage, "one")
  const other = new StorageWorkspaceFiles(storage, "two")
  assert.equal((await files.readText(path, signal)).code, 404)
  const initial = value(await files.writeText(path, "", null, signal))
  assert.deepEqual(value(await peer.readText(path, signal)), { ...initial, text: "" })
  assert.equal((await other.readText(path, signal)).code, 404)
  value(await other.writeText(path, "other workspace", null, signal))
  const competing = await Promise.all(["A", "B"].map((text, index) =>
    [files, peer][index].writeText(path, text, initial.revision, signal)))
  assert.deepEqual(competing.map(result => result.code).sort(), [0, 409])
  const committed = value(await peer.readText(path, signal))
  assert.notEqual(committed.revision, initial.revision)
  assert.equal(committed.text, competing[0].ok ? "A" : "B")
  assert.equal((await files.writeText(path, "blocked", null, signal)).code, 409)
  assert.equal((await files.writeText("missing", "blocked", initial.revision, signal)).code, 409)
  assert.equal(value(await other.readText(path, signal)).text, "other workspace")
  assert.equal(value(await storage.get(path)), "host data")
  assert.equal((await files.writeText("../docs/README.md", "bad path", null, signal)).ok, false)
  assert.equal((await files.writeText(path, "aborted", committed.revision, AbortSignal.abort())).ok, false)
  assert.deepEqual(value(await peer.readText(path, signal)), committed)
})

test("listing uses the complete workspace identity and only reads keys", async () => {
  const storage = new MemoryStorage()
  const files = new StorageWorkspaceFiles(storage, 'team,"雪"')
  const sibling = new StorageWorkspaceFiles(storage, 'team,"雪"2')
  for (const name of ["z.md", "a/note.md"]) value(await files.writeText(name, name, null, signal))
  value(await sibling.writeText("secret.md", "private", null, signal))
  storage.get = async () => { throw new Error("unexpected file read") }
  assert.deepEqual(value(await files.listPaths(signal)), ["a/note.md", "z.md"])
  assert.equal((await files.listPaths(AbortSignal.abort())).code, 499)
  const legacy = new StorageWorkspaceFiles({ get: storage.get, set: storage.set, remove: storage.remove, applyBatch: storage.applyBatch.bind(storage) }, "legacy")
  assert.equal((await legacy.listPaths(signal)).code, 501)
})

test("virtual file changes persist across independent IndexedDB connections", async () => {
  const factory = new IDBFactory(), owner = new MemoryLock()
  const open = async () => value(await IndexedDBStorage.open({ name: "workspace-files", factory }))
  const first = await open(), second = await open()
  try {
    const attempts = await Promise.all([first, second].map((store, index) =>
      new StorageWorkspaceFiles(store, "id", owner).writeText(path, String(index), null, signal)))
    assert.deepEqual(attempts.map(result => result.code).sort(), [0, 409])
    const winner = attempts.findIndex(result => result.ok)
    first.close()
    second.close()
    const reopened = await open()
    try {
      const result = await new StorageWorkspaceFiles(reopened, "id", owner).readText(path, signal)
      assert.deepEqual(value(result), { ...value(attempts[winner]), text: String(winner) })
    } finally { reopened.close() }
  } finally { first.close(); second.close() }
})

test("an ambiguous storage commit is acknowledged only when its new revision was published", async () => {
  class InterruptedStorage extends MemoryStorage {
    commit = false
    override async set(key: string, data: JsonValue) {
      if (this.commit) await super.set(key, data)
      return failure("interrupted")
    }
  }
  const storage = new InterruptedStorage()
  const files = new StorageWorkspaceFiles(storage, "id")
  assert.equal((await files.writeText(path, "first", null, signal)).ok, false)
  assert.equal((await files.readText(path, signal)).code, 404)
  storage.commit = true
  const saved = value(await files.writeText(path, "first", null, signal))
  assert.deepEqual(value(await files.readText(path, signal)), { ...saved, text: "first" })
  storage.commit = false
  assert.equal((await files.writeText(path, "lost", saved.revision, signal)).ok, false)
  assert.equal(value(await files.readText(path, signal)).text, "first")
})
