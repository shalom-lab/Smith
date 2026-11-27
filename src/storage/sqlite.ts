import { describe, failure, success, type Result } from "../core/result.js"
import { toJsonValue, type IStorage, type JsonValue } from "./storage.js"

/** A host can provide node:sqlite DatabaseSync, better-sqlite3, or its own bridge. */
export interface SQLiteDatabase {
  exec(sql: string): unknown
  prepare(sql: string): {
    get(...parameters: string[]): unknown
    run(...parameters: string[]): unknown
  }
}
type Statement = ReturnType<SQLiteDatabase["prepare"]>

export class SQLiteStorage implements IStorage {
  private constructor(private readonly select: Statement, private readonly upsert: Statement,
    private readonly erase: Statement) {}

  /** The host retains ownership of the injected connection and its lifetime. */
  static open(database: SQLiteDatabase): Result<SQLiteStorage> {
    try {
      database.exec("CREATE TABLE IF NOT EXISTS smith_kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
      return success(new SQLiteStorage(database.prepare("SELECT value FROM smith_kv WHERE key = ?"),
        database.prepare("INSERT INTO smith_kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"),
        database.prepare("DELETE FROM smith_kv WHERE key = ?")))
    } catch (error) { return failure(describe(error)) }
  }

  async get(key: string): Promise<Result<JsonValue | null>> {
    try {
      const row = this.select.get(key)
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
      this.upsert.run(key, JSON.stringify(json.data))
      return success(undefined)
    } catch (error) { return failure(describe(error)) }
  }

  async remove(key: string): Promise<Result<void>> {
    try { this.erase.run(key); return success(undefined) }
    catch (error) { return failure(describe(error)) }
  }
}
