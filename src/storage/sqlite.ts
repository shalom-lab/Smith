import { describe, failure, success, type Result } from "../core/result.js"
import { toJsonValue, type IStorage, type JsonValue } from "./storage.js"

/** Opening and preparing statements are synchronous. Statement I/O may be asynchronous. */
export interface SQLiteDatabase {
  exec(sql: string): void | SQLiteDatabase
  prepare(sql: string): {
    get(...parameters: string[]): unknown
    run(...parameters: string[]): unknown
    all?(...parameters: string[]): unknown
  }
}
type Statement = ReturnType<SQLiteDatabase["prepare"]>

export class SQLiteStorage implements IStorage {
  readonly keys?: IStorage["keys"]
  private constructor(private readonly select: Statement, private readonly upsert: Statement,
    private readonly erase: Statement, database: SQLiteDatabase) {
    if (select.all) {
      const list = database.prepare("SELECT key FROM smith_kv WHERE instr(key, ?) = 1 ORDER BY key")
      this.keys = async prefix => {
        try {
          const rows = await list.all!(prefix)
          if (!Array.isArray(rows) || !rows.every(row => typeof row?.key === "string"))
            return failure("SQLite 键列表格式无效")
          return success(rows.map(row => row.key as string).sort())
        } catch (error) { return failure(describe(error)) }
      }
    }
  }

  /** The host retains ownership of the injected connection and its lifetime. */
  static open(database: SQLiteDatabase): Result<SQLiteStorage> {
    try {
      const setup = database.exec("CREATE TABLE IF NOT EXISTS smith_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
      if (setup && "then" in setup && typeof setup.then === "function") {
        void Promise.resolve(setup).catch(() => {})
        return failure("SQLite 初始化需要同步连接")
      }
      return success(new SQLiteStorage(database.prepare("SELECT value FROM smith_kv WHERE key = ?"),
        database.prepare("INSERT INTO smith_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
        database.prepare("DELETE FROM smith_kv WHERE key = ?"), database))
    } catch (error) { return failure(describe(error)) }
  }

  async get(key: string): Promise<Result<JsonValue | null>> {
    try {
      const row = await this.select.get(key)
      if (row == null) return success(null)
      if (typeof row !== "object" || !("value" in row) || typeof row.value !== "string") {
        return failure("SQLite 存储记录格式无效")
      }
      return toJsonValue(JSON.parse(row.value))
    } catch (error) { return failure(describe(error)) }
  }

  async set(key: string, value: JsonValue): Promise<Result<void>> {
    const json = toJsonValue(value)
    if (!json.ok) return json
    try {
      await this.upsert.run(key, JSON.stringify(json.data))
      return success(undefined)
    } catch (error) { return failure(describe(error)) }
  }

  async remove(key: string): Promise<Result<void>> {
    try { await this.erase.run(key); return success(undefined) }
    catch (error) { return failure(describe(error)) }
  }
}
