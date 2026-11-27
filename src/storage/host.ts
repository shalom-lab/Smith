import { describe, failure, success, type Result } from "../core/result.js"
import { IndexedDBStorage } from "./indexeddb.js"
import { SQLiteStorage, type SQLiteDatabase } from "./sqlite.js"
import { MemoryStorage, WebStorage, type IStorage } from "./storage.js"

export interface HostStorage {
  config: IStorage
  records: IStorage
  backend: "sqlite" | "indexeddb" | "web-storage" | "memory"
  close(): void
}

/** Convenience for host composition. Explicit drivers always remain available to each manager. */
export async function openHostStorage(options: { sqlite?: SQLiteDatabase; databaseName?: string;
  indexedDB?: IDBFactory; webStorage?: Storage } = {}): Promise<Result<HostStorage>> {
  try {
    if (options.sqlite) {
      const sqlite = SQLiteStorage.open(options.sqlite)
      if (!sqlite.ok) return sqlite
      return success({ backend: "sqlite", config: options.webStorage ? new WebStorage(options.webStorage) : sqlite.data,
        records: sqlite.data, close() {} })
    }
    const factory = options.indexedDB ?? globalThis.indexedDB
    // Some non-browser runtimes also define localStorage with process-specific semantics.
    const local = options.webStorage ?? (typeof window === "undefined" ? undefined : window.localStorage)
    const web = local && new WebStorage(local)
    if (factory) {
      const indexed = await IndexedDBStorage.open({ factory, name: options.databaseName })
      if (!indexed.ok) return indexed
      return success({ backend: "indexeddb", config: web ?? indexed.data, records: indexed.data, close: () => indexed.data.close() })
    }
    const records = web ?? new MemoryStorage()
    return success({ backend: web ? "web-storage" : "memory", config: records, records, close() {} })
  } catch (error) { return failure(describe(error)) }
}
