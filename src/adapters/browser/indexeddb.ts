import { describe, failure, success } from "../../kernel/result.js"
import { toJsonValue } from "../../kernel/storage/storage.js"
import { resourceId } from "../../kernel/storage/coordination.js"
import type { Result } from "../../interfaces/result.js"
import type { IStorage, JsonValue, StorageChange } from "../../interfaces/storage.js"

/** 打开浏览器数据库的设置。可指定数据库名，或传入宿主提供的 IndexedDB 工厂。 */
export interface IndexedDBOptions {
  name?: string
  factory?: IDBFactory
  /** 数据库升级时，在同一事务中按宿主规则处理已有记录。 */
  version?: number
  upgrade?: (records: IDBObjectStore, oldVersion: number) => void
}

const objectStore = "kv"


export class IndexedDBStorage implements IStorage {
  readonly coordinationId: string
  private constructor(private readonly database: IDBDatabase, factory: IDBFactory) {
    this.coordinationId = JSON.stringify([resourceId(factory), database.name])
  }

  static async open(options: IndexedDBOptions = {}): Promise<Result<IndexedDBStorage>> {
    try {
      const factory = options.factory ?? globalThis.indexedDB
      if (!factory) return failure("当前宿主不支持 IndexedDB")
      const request = factory.open(options.name ?? "smith", options.version ?? 1)
      return await new Promise<Result<IndexedDBStorage>>(resolve => {
        let blocked = false
        request.onblocked = () => {
          blocked = true
          resolve(failure("IndexedDB 升级被其他连接阻塞"))
        }
        request.onupgradeneeded = event => {
          if (blocked) { request.transaction?.abort(); return }
          const db = request.result
          const records = db.objectStoreNames.contains(objectStore)
            ? request.transaction!.objectStore(objectStore) : db.createObjectStore(objectStore)
          options.upgrade?.(records, event.oldVersion)
        }
        request.onerror = () => resolve(failure(describe(request.error)))
        request.onsuccess = () => {
          const db = request.result
          if (blocked || !db.objectStoreNames.contains(objectStore)) {
            db.close()
            resolve(failure("IndexedDB 缺少键值存储"))
            return
          }
          db.onversionchange = () => db.close()
          resolve(success(new IndexedDBStorage(db, factory)))
        }
      })
    } catch (error) { return failure(describe(error)) }
  }

  close(): void { this.database.close() }

  async keys(prefix: string): Promise<Result<string[]>> {
    // Bound the native index scan by the next UTF-16 prefix. An injected IDBFactory
    // may have no global IDBKeyRange; filtering keys also supports that host.
    const keys = await this.request("readonly", store => {
      if (!prefix || !globalThis.IDBKeyRange) return store.getAllKeys()
      const base = prefix.replace(/\uffff+$/, "")
      if (!base) return store.getAllKeys(IDBKeyRange.lowerBound(prefix))
      const upper = base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + 1)
      return store.getAllKeys(IDBKeyRange.bound(prefix, upper, false, true))
    })
    return keys.ok ? success(keys.data.filter((key): key is string =>
      typeof key === "string" && key.startsWith(prefix))) : keys
  }

  async get(key: string): Promise<Result<JsonValue | null>> {
    const raw = await this.request<unknown>("readonly", store => store.get(key))
    return raw.ok ? toJsonValue(raw.data === undefined ? null : raw.data) : raw
  }

  async set(key: string, value: JsonValue): Promise<Result<void>> {
    const json = toJsonValue(value)
    if (!json.ok) return json
    const saved = await this.request("readwrite", store => store.put(json.data, key))
    return saved.ok ? success(undefined) : saved
  }

  async compareAndSet(key: string, expected: JsonValue, value: JsonValue): Promise<Result<void>> {
    const before = toJsonValue(expected)
    if (!before.ok) return before
    const after = toJsonValue(value)
    if (!after.ok) return after
    let matched = false
    const saved = await this.request("readwrite", store => {
      const read = store.get(key)
      read.onsuccess = () => {
        if (JSON.stringify(read.result ?? null) !== JSON.stringify(before.data)) return
        matched = true
        store.put(after.data, key)
      }
      return read
    })
    if (!saved.ok) return saved
    return matched ? success(undefined) : failure("配置已被其他窗口修改，请重新读取", 409)
  }

  async remove(key: string): Promise<Result<void>> {
    const removed = await this.request("readwrite", store => store.delete(key))
    return removed.ok ? success(undefined) : removed
  }

  async applyBatch(changes: readonly StorageChange[]): Promise<Result<void>> {
    if (!changes.length) return success(undefined)
    const prepared: StorageChange[] = []
    for (const change of changes) {
      if ("remove" in change) prepared.push(change)
      else {
        const value = toJsonValue(change.value)
        if (!value.ok) return value
        prepared.push({ key: change.key, value: value.data })
      }
    }
    const result = await this.request("readwrite", store => {
      let last!: IDBRequest
      for (const change of prepared) last = "remove" in change ? store.delete(change.key) : store.put(change.value, change.key)
      return last
    })
    return result.ok ? success(undefined) : result
  }

  private async request<T>(mode: IDBTransactionMode,
    submit: (store: IDBObjectStore) => IDBRequest<T>): Promise<Result<T>> {
    try {
      const transaction = this.database.transaction(objectStore, mode)
      let request: IDBRequest<T>
      try { request = submit(transaction.objectStore(objectStore)) }
      catch (error) { transaction.abort(); throw error }
      return await new Promise<Result<T>>(resolve => {
        // A request may succeed before a commit fails (for example, on quota exhaustion).
        transaction.oncomplete = () => resolve(success(request.result))
        transaction.onabort = () => resolve(failure(describe(transaction.error ?? request.error ?? "IndexedDB 事务中止")))
      })
    } catch (error) { return failure(describe(error)) }
  }
}
