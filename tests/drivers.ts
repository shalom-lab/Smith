import { IDBFactory as TestIDBFactory } from "fake-indexeddb"
import { existsSync, mkdtempSync, rmSync, rmdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { IndexedDBStorage } from "../src/adapters/browser/indexeddb.js"
import { SQLiteStorage, type SQLiteDatabase } from "../src/adapters/sqlite.js"
import type { IStorage, JsonValue } from "../src/kernel/storage/storage.js"
import { openHostStorage } from "../src/adapters/open-storage.js"
import { StoredLogs } from "../src/host/logging/logger.js"

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const sqliteModule = "node:sqlite"
const { DatabaseSync } = await import(sqliteModule) as {
  DatabaseSync: new (path: string) => SQLiteDatabase & { close(): void }
}
const db = new DatabaseSync(":memory:")
const sqlite = SQLiteStorage.open(db)
check(sqlite.ok, sqlite.msg)
const factory = new TestIDBFactory()
const autoDatabase = await openHostStorage({ sqlite: db, indexedDB: factory })
check(autoDatabase.ok && autoDatabase.data.backend === "sqlite", "显式 SQLite 应优先于环境自动选择")
const autoBrowser = await openHostStorage({ indexedDB: factory, databaseName: "smith-host" })
check(autoBrowser.ok && autoBrowser.data.backend === "indexeddb", "提供 IndexedDB 时使用持久化存储")
autoBrowser.data.close()
const indexed = await IndexedDBStorage.open({ name: "smith-test", factory })
check(indexed.ok, indexed.msg)

const key = "sample'); DROP TABLE smith_kv; --"
for (const store of [sqlite.data, indexed.data] as IStorage[]) {
  await store.set("prefix%_a", 1)
  await store.set("PREFIX%_b", 2)
  check(JSON.stringify((await store.keys!("prefix%_")).data) === '["prefix%_a"]', "只枚举字面前缀")
  check((await store.get(key)).data === null, "新库应当为空")
  const dto = { x: ["a", "b"], count: 2 }
  const pending = store.set(key, dto)
  dto.x.push("after call")
  check((await pending).ok, "写入")
  const invalid = await store.set(key, { notJson: NaN } as JsonValue)
  check(!invalid.ok, "拒绝无法无损存储的值")
  const stored = await store.get(key)
  check(stored.ok && JSON.stringify(stored.data) === '{"x":["a","b"],"count":2}', "数据快照及写入回滚")
  check((await store.set(key, false)).ok, "覆盖")
  check((await store.get(key)).data === false, "保留 false")
  check((await store.remove(key)).ok && (await store.remove(key)).ok, "幂等删除")
  const absent = await store.get(key)
  check(absent.ok && absent.data === null, "空键契约")
  check((await store.set("persist", "survives")).ok, "最后一次写入")
}

indexed.data.close()
check(!(await indexed.data.set(key, true)).ok, "关闭的 IndexedDB 使用 Result 返回失败")
const reopened = await IndexedDBStorage.open({ name: "smith-test", factory })
check(reopened.ok && (await reopened.data.get("persist")).data === "survives", "实际事务提交后可重新打开")
reopened.data.close()

const sqlitePeer = SQLiteStorage.open(db)
check(sqlitePeer.ok && (await sqlitePeer.data.get("persist")).data === "survives", "共享数据库连接")
const writers = [new StoredLogs(sqlite.data), new StoredLogs(sqlitePeer.data)]
const writes = await Promise.all(Array.from({ length: 16 }, (_, i) => writers[i % 2].append(
  { id: String(i), timestamp: i, level: "info", message: "test", traceId: "shared" })))
check(writes.every(result => result.ok) && (await writers[0].list()).data?.length === 16,
  "同一 SQLite 连接上的独立驱动应协调日志计数和页写入")
db.prepare("UPDATE smith_kv SET value = ? WHERE key = ?").run("{bad", "persist")
check(!(await sqlite.data.get("persist")).ok, "SQLite 无效 JSON 使用 Result 返回")
db.close()
check(!(await sqlite.data.get(key)).ok && !SQLiteStorage.open(db).ok, "关闭的 SQLite 使用 Result 返回失败")
console.log("通过：IndexedDB 与 SQLite 的 JSON 契约、重开持久性和错误传播。")

const bridge = SQLiteStorage.open({ exec() {}, prepare() {
  return { async get() { return { value: "12" } }, async run() { throw Error("write refused") } }
} })
check(bridge.ok && (await bridge.data.get(key)).data === 12 && !(await bridge.data.set(key, 1)).ok &&
  !(await bridge.data.remove(key)).ok, "异步语句的写入结果必须等待确认")
const asyncSetup = { async exec() { throw Error("setup refused") }, prepare() { throw Error("not ready") } }
// A plain JavaScript host can pass a bridge that TypeScript would reject.
check(!SQLiteStorage.open(asyncSetup as unknown as SQLiteDatabase).ok, "异步初始化须明确失败")

const directory = mkdtempSync(join(tmpdir(), "smith-sqlite-lock-"))
const file = join(directory, "shared.sqlite")
try {
  const connections = [new DatabaseSync(file)]
  const otherPath = process.platform === "win32" && existsSync(file.toUpperCase()) ? file.toUpperCase() : file
  connections.push(new DatabaseSync(otherPath))
  try {
    const logs = connections.map(connection => {
      const store = SQLiteStorage.open(connection)
      check(store.ok, store.msg)
      return new StoredLogs(store.data)
    })
    const writes = await Promise.all(Array.from({ length: 32 }, (_, i) => logs[i % 2].append(
      { id: String(i), timestamp: i, level: "info", message: "test", traceId: "two-connections" })))
    const entries = await logs[0].list()
    check(writes.every(r => r.ok) && entries.ok && new Set(entries.data.map(e => e.id)).size === 32,
      "同一文件的两条 SQLite 连接丢失并发写入")
  } finally { for (const connection of connections) connection.close() }
} finally {
  rmSync(file, { force: true })
  rmdirSync(directory)
}

for (const encoding of ["UTF-8", "UTF-16le", "UTF-16be"]) {
  const database = new DatabaseSync(":memory:")
  try {
    database.exec("PRAGMA encoding = '" + encoding + "'")
    const open = SQLiteStorage.open(database)
    check(open.ok, open.msg)
    const legacy = "legacy\0旧"
    database.prepare("INSERT INTO smith_kv (key, value) VALUES (?, ?)").run(legacy, "0")
    const keys = [legacy, "", "\ud800", "\ud801", "\ufffd", "\ud800\udc00", '"\\ud800"', "\ufeffhead\0tail", "x\0\udfff"]
    for (const [i, key] of keys.entries()) {
      if (key !== legacy) check((await open.data.set(key, i)).ok, "无法写入特殊键")
    }
    const peer = SQLiteStorage.open(database)
    check(peer.ok, peer.msg)
    for (const [i, key] of keys.entries()) check((await peer.data.get(key)).data === i, "跨连接特殊键发生覆盖")
    for (const prefix of ["", "legacy\0", "\ud800", "\ud801", "x\0", "\ufeff"]) {
      const listed = await peer.data.keys!(prefix)
      check(listed.ok && JSON.stringify(listed.data) === JSON.stringify(keys.filter(k => k.startsWith(prefix)).sort()),
        "SQLite 未准确枚举特殊键：" + encoding + " / " + JSON.stringify(prefix))
    }
    check((await peer.data.remove("\ud800")).ok && (await open.data.get("\ud800")).data === null &&
      (await open.data.get("\ufffd")).data === 4, "删除特殊键误删其他键")
  } finally { database.close() }
}
