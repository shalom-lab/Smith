import assert from "node:assert/strict"
import test from "node:test"
import { DatabaseSync } from "node:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { IDBFactory } from "fake-indexeddb"
import {
  EventBus, IndexedDBStorage, MemoryOwnership, MemoryStorage, ProviderManager, SQLiteStorage,
  failure, success, type IStorage, type ProviderConfig, type Result
} from "../src/index.js"

const signal = new AbortController().signal
const config = {
  id: "local", name: "local", baseUrl: "https://example.org/v1", credentialRef: "private-ref",
  models: [{ id: "m", name: "Daily" }]
}
function value<T>(result: Result<T>): T {
  assert.ok(result.ok, result.msg)
  return result.data
}

test("offline renaming from a redacted view preserves credentials, selection and protocol inheritance", async () => {
  const storage = new MemoryStorage()
  let keys = 0, probes = 0
  const manager = new ProviderManager(storage, async () => { keys++; return success("private-key") },
    async () => ++probes === 1 ? success(undefined) : failure("offline"))
  const saved = value(await manager.save(config, signal))
  value(await manager.setDefault("local", "m"))
  const current = value(await manager.get("local"))!
  assert.ok(current.revision)
  assert.equal(current.revision, saved.revision)
  assert.deepEqual(value(await manager.save(current, signal)), current)
  assert.equal(value(await manager.list())[0].revision, current.revision)
  const edited = value(await manager.save({ ...current, name: "Company", models: [{ id: "m", name: "Pro" }] }, signal))
  assert.notEqual(edited.revision, current.revision)
  assert.equal(edited.hasCredential, true)
  assert.doesNotMatch(JSON.stringify(edited), /private-ref|private-key/)
  assert.deepEqual(value(await manager.getDefault()), { providerId: "local", modelId: "m" })
  assert.deepEqual(value(await storage.get("smith:providers")), {
    providers: [{ ...config, name: "Company", models: [{ id: "m", name: "Pro" }] }],
    selection: { providerId: "local", modelId: "m" }, revisions: { "id:local": edited.revision }
  })
  const reset = value(await manager.save({ ...config, models: [{ id: "m", name: "  " }] }, signal,
    { expectedRevision: edited.revision }))
  assert.equal(reset.models[0].name, undefined)
  assert.equal((await manager.save({ ...reset, baseUrl: "https://other.invalid" }, signal)).ok, false)
  assert.equal((await manager.save({ ...reset, name: "cancelled" }, AbortSignal.abort())).ok, false)
  assert.deepEqual([keys, probes], [1, 1])
  assert.equal((await manager.test(config, signal)).ok, false)
  assert.deepEqual([keys, probes], [2, 2])
})

test("edits to connection, credentials, protocol, model IDs and overrides still require a probe", async () => {
  let probes = 0
  const manager = new ProviderManager(new MemoryStorage(), async () => success("key"), async () => {
    probes++
    return failure("offline")
  })
  const original = value(await manager.importExisting(config))
  const patches: Partial<ProviderConfig>[] = [
    { baseUrl: "https://other.invalid" }, { credentialRef: undefined }, { credentialRef: "new" },
    { timeoutMs: 500 }, { protocol: "responses" }, { models: [{ id: "other" }] },
    { models: [{ id: "m", protocol: "responses" }] }, { models: [{ id: "m", capabilities: { tools: false } }] }
  ]
  for (const patch of patches) {
    const result = await manager.save({ ...config, ...patch, name: "renamed" }, signal)
    assert.equal(result.ok, false)
  }
  assert.equal(probes, patches.length)
  assert.deepEqual(value(await manager.get(config.id)), original)
})

test("stale snapshots cannot edit, delete or resurrect a connection, even after ID reuse", async () => {
  const storage = new MemoryStorage()
  let probes = 0
  const open = () => new ProviderManager(storage, async () => success("key"), async () => {
    probes++
    return success(undefined)
  })
  const a = open(), b = open()
  const original = value(await a.save(config, signal, { expectedRevision: null }))
  const stale = { expectedRevision: original.revision }
  const newer = value(await b.save({ ...original, name: "new" }, signal))
  assert.equal((await a.save(config, signal, { expectedRevision: null })).code, 409)
  assert.equal((await a.save({ ...config, baseUrl: "https://other.invalid" }, signal, stale)).code, 409)
  assert.equal((await a.save(original, signal)).code, 409)
  assert.equal((await a.remove(config.id, stale)).code, 409)
  value(await b.remove(config.id, { expectedRevision: newer.revision }))
  assert.equal((await a.save(config, signal, stale)).code, 409)
  assert.equal((await a.save(config, signal)).code, 409)
  assert.equal((await a.save(original, signal)).code, 409)
  assert.equal(value(await a.get(config.id)), null)
  assert.equal(probes, 1)
  const recreated = value(await b.save(config, signal, { expectedRevision: null }))
  assert.equal((await a.save(config, signal, stale)).code, 409)
  assert.equal((await a.remove(config.id, stale)).code, 409)
  assert.deepEqual(value(await b.get(config.id)), recreated)
  assert.equal(probes, 2)
})

test("legacy revision never discloses the credential reference or the serialized connection", async () => {
  const storage = new MemoryStorage()
  value(await storage.set("smith:providers", { providers: [config], selection: null }))
  const manager = new ProviderManager(storage, async () => failure("unused"), async () => failure("offline"))
  const legacy = value(await manager.get(config.id))!
  assert.ok(legacy.revision)
  assert.doesNotMatch(JSON.stringify(legacy), /private-ref/)
  const next = value(await manager.save({ ...legacy, name: "edited" }, signal))
  assert.notEqual(next.revision, legacy.revision)
  assert.equal((await manager.save(legacy, signal)).code, 409)
})

// Deliberately interleave commits AFTER the final JS read. No shared JS owner can hide a driver race.
async function race(first: IStorage, second: IStorage) {
  const write = first.compareAndSet!.bind(first)
  const peer = new ProviderManager(second, async () => success("key"), async () => success(undefined), new MemoryOwnership())
  const bus = new EventBus()
  const events: string[] = []
  bus.subscribeStandard(e => { events.push(e.phase) })
  const manager = new ProviderManager(first, async () => success("key"), async () => success(undefined), new MemoryOwnership(), bus)
  const saved = value(await manager.save(config, signal))
  events.length = 0
  first.compareAndSet = async (key, expected, updated) => {
    value(await peer.remove(config.id))
    return write(key, expected, updated)
  }
  const lost = await manager.save({ ...saved, name: "stale" }, signal)
  assert.equal(lost.code, 409)
  assert.equal(value(await manager.get(config.id)), null)
  assert.deepEqual(events, [])

  const key = "conditional"
  value(await write(key, null, { value: 1 }))
  assert.equal((await second.compareAndSet!(key, null, 2)).code, 409)
  value(await second.remove(key))
  assert.equal((await write(key, { value: 1 }, 2)).code, 409)
  assert.equal(value(await first.get(key)), null)
}

test("SQLite conditional commit survives two independent connections and separate owners", async () => {
  const dir = mkdtempSync(join(tmpdir(), "smith-provider-cas-"))
  const path = join(dir, "catalog.db")
  const first = new DatabaseSync(path), second = new DatabaseSync(path)
  try { await race(value(SQLiteStorage.open(first)), value(SQLiteStorage.open(second))) }
  finally { first.close(); second.close(); rmSync(dir, { recursive: true, force: true }) }
})

test("IndexedDB conditional commit compares and writes inside a single readwrite transaction", async () => {
  const factory = new IDBFactory()
  const first = value(await IndexedDBStorage.open({ factory })), second = value(await IndexedDBStorage.open({ factory }))
  try { await race(first, second) }
  finally { first.close(); second.close() }
})
