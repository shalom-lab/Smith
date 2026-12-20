import { describe, failure, success } from "../kernel/result.js"
import { toJsonValue } from "../kernel/storage/storage.js"
import type { Result } from "../interfaces/result.js"
import type { IStorage, JsonValue, StorageChange } from "../interfaces/storage.js"

/** SQLite 存储驱动向宿主借用的数据库操作。打开数据库、准备语句是同步的，语句读写可以异步完成。 */
export interface SQLiteDatabase {
  /** 返回稳定的主数据库绝对路径，例如 node:sqlite 提供的路径。 */
  location?(): string | null
  exec(sql: string): void | SQLiteDatabase
  prepare(sql: string): {
    get(...parameters: string[]): unknown
    run(...parameters: string[]): unknown
    all?(...parameters: string[]): unknown
  }
}

type Statement = ReturnType<SQLiteDatabase["prepare"]>

// TEXT preserves existing keys. A distinct SQL storage class represents JS strings
// that cannot round-trip through SQLite's UTF-8/UTF-16 text binding.
const keyParameter = "CASE ? WHEN 'text' THEN ? ELSE CAST(? AS BLOB) END"
const loneSurrogate = /[\uD800-\uDFFF]/u
function bindKey(key: string) {
  return loneSurrogate.test(key) ? ["blob", "", JSON.stringify(key)] : ["text", key, ""]
}

function readKey(row: { key: string; kind: string; bytes: string | null; encoding: string }): string {
  if (typeof row.key !== "string") throw new Error("SQLite 键列表格式无效")
  if (row.kind === "blob") {
    const key: unknown = JSON.parse(row.key)
    if (typeof key !== "string") throw new Error("SQLite 编码键格式无效")
    return key
  }
  if (row.kind !== "text") throw new Error("SQLite 键类型无效")
  if (row.bytes === null) return row.key
  // Some bridges truncate returned TEXT at NUL. Read these legacy keys as database-encoded bytes.
  const bytes = new Uint8Array(row.bytes.length / 2)
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(row.bytes.slice(i * 2, i * 2 + 2), 16)
  return new TextDecoder(row.encoding, { ignoreBOM: true, fatal: true }).decode(bytes)
}

export class SQLiteStorage implements IStorage {
  readonly keys?: IStorage["keys"]
  readonly coordinationId?: string
  // Statements may complete asynchronously. Serialize writes so a batch's transaction holds only its own changes.
  private writes: Promise<unknown> = Promise.resolve()
  private constructor(private readonly select: Statement, private readonly upsert: Statement,
    private readonly erase: Statement, private readonly database: SQLiteDatabase, coordinationId?: string) {
    const path = coordinationId === undefined ? database.location?.() : undefined
    const canonical = path && /^(?:[a-z]:[\\/]|\\\\)/i.test(path) ? path.replace(/\\/g, "/").toLowerCase() : path
    this.coordinationId = coordinationId ?? (canonical ? JSON.stringify(["sqlite", canonical]) : undefined)
    if (select.all) {
      const list = database.prepare(`
        SELECT CAST(key AS TEXT) AS key, typeof(key) AS kind, encoding,
          CASE WHEN typeof(key) = 'text' AND instr(key, char(0)) > 0 THEN hex(key) END AS bytes
        FROM smith_kv, pragma_encoding
        WHERE (typeof(key) = 'text' AND instr(key, ?) = 1)
          OR (typeof(key) = 'blob' AND instr(CAST(key AS TEXT), ?) = 1)`)
      this.keys = async prefix => {
        try {
          // The final high surrogate of a prefix may form a valid pair in a matching key.
          const scan = prefix.replace(/[\uD800-\uDBFF]$/, "")
          const rows = await list.all!(scan, JSON.stringify(scan).slice(0, -1))
          if (!Array.isArray(rows)) return failure("SQLite 键列表格式无效")
          return success(rows.map(readKey).filter(key => key.startsWith(prefix)).sort())
        } catch (error) { return failure(describe(error)) }
      }
    }
  }

  /** The host retains ownership of the injected connection and its lifetime. */
  static open(database: SQLiteDatabase, coordinationId?: string): Result<SQLiteStorage> {
    try {
      const setup = database.exec("CREATE TABLE IF NOT EXISTS smith_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
      if (setup && "then" in setup && typeof setup.then === "function") {
        void Promise.resolve(setup).catch(() => {})
        return failure("SQLite 初始化需要同步连接")
      }
      return success(new SQLiteStorage(database.prepare("SELECT value FROM smith_kv WHERE key = " + keyParameter),
        database.prepare(`INSERT INTO smith_kv (key, value) VALUES (${keyParameter}, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
        database.prepare("DELETE FROM smith_kv WHERE key = " + keyParameter), database, coordinationId))
    } catch (error) { return failure(describe(error)) }
  }

  async get(key: string): Promise<Result<JsonValue | null>> {
    try {
      const row = await this.select.get(...bindKey(key))
      if (row == null) return success(null)
      if (typeof row !== "object" || !("value" in row) || typeof row.value !== "string") {
        return failure("SQLite 存储记录格式无效")
      }
      return toJsonValue(JSON.parse(row.value))
    } catch (error) { return failure(describe(error)) }
  }

  async set(key: string, value: JsonValue): Promise<Result<void>> {
    return this.applyBatch([{ key, value }])
  }

  /** One conditional write across independent database connections. No lock is held during a network probe. */
  async compareAndSet(key: string, expected: JsonValue, value: JsonValue): Promise<Result<void>> {
    const before = toJsonValue(expected)
    if (!before.ok) return before
    const after = toJsonValue(value)
    if (!after.ok) return after
    try {
      const params = bindKey(key)
      const json = JSON.stringify(after.data)
      // A missing row must not be recreated by an update with a non-null expectation.
      const row = before.data === null
        ? await this.database.prepare(`INSERT INTO smith_kv (key, value) VALUES (${keyParameter}, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE smith_kv.value = 'null' RETURNING 'ok' AS saved`)
          .get(...params, json)
        : await this.database.prepare(`UPDATE smith_kv SET value = ? WHERE key = ${keyParameter} AND value = ? RETURNING 'ok' AS saved`)
          .get(json, ...params, JSON.stringify(before.data))
      if (row == null) return failure("配置已被其他窗口修改，请重新读取", 409)
      return typeof row === "object" && "saved" in row && row.saved === "ok"
        ? success(undefined) : failure("SQLite 未能确认条件写入")
    } catch (error) { return failure(describe(error)) }
  }

  async remove(key: string): Promise<Result<void>> {
    return this.applyBatch([{ key, remove: true }])
  }

  async applyBatch(changes: readonly StorageChange[]): Promise<Result<void>> {
    const rows: Array<[string, string | null]> = []
    for (const change of changes) {
      if ("remove" in change) { rows.push([change.key, null]); continue }
      const json = toJsonValue(change.value)
      if (!json.ok) return json
      rows.push([change.key, JSON.stringify(json.data)])
    }
    const write = async (): Promise<Result<void>> => {
      const single = rows.length === 1
      try {
        if (!single) this.database.exec("BEGIN IMMEDIATE")
        for (const [key, value] of rows) {
          if (value === null) await this.erase.run(...bindKey(key))
          else await this.upsert.run(...bindKey(key), value)
        }
        if (!single) this.database.exec("COMMIT")
        return success(undefined)
      } catch (error) {
        if (!single) try { this.database.exec("ROLLBACK") } catch { /* The original error explains the failure. */ }
        return failure(describe(error))
      }
    }
    const result = this.writes.then(write)
    this.writes = result
    return result
  }
}
