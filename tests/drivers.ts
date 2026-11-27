import { IDBFactory as TestIDBFactory } from "fake-indexeddb"
import { IndexedDBStorage } from "../src/storage/indexeddb.js"
import { SQLiteStorage, type SQLiteDatabase } from "../src/storage/sqlite.js"
import type { IStorage, JsonValue } from "../src/storage/storage.js"
import { openHostStorage } from "../src/storage/host.js"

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
db.prepare("UPDATE smith_kv SET value = ? WHERE key = ?").run("{bad", "persist")
check(!(await sqlite.data.get("persist")).ok, "SQLite 无效 JSON 使用 Result 返回")
db.close()
check(!(await sqlite.data.get(key)).ok && !SQLiteStorage.open(db).ok, "关闭的 SQLite 使用 Result 返回失败")
console.log("通过：IndexedDB 与 SQLite 的 JSON 契约、重开持久性和错误传播。")
