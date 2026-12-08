import { describe, failure, success } from "../kernel/result.js"
import { IndexedDBStorage } from "./browser/indexeddb.js"
import { SQLiteStorage, type SQLiteDatabase } from "./sqlite.js"
import { MemoryStorage } from "../kernel/storage/storage.js"
import { WebStorage } from "./browser/web-storage.js"
import type { IStorage } from "../interfaces/storage.js"
import type { Result } from "../interfaces/result.js"

/** 宿主选好的存储组合。config 存配置，records 存记录，close 用于释放资源。 */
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
