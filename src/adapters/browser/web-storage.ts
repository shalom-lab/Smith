import { describe, failure, success } from "../../kernel/result.js"
import { resourceId } from "../../kernel/storage/coordination.js"
import { toJsonValue } from "../../kernel/storage/storage.js"
import type { Result } from "../../interfaces/result.js"
import type { IStorage, JsonValue, StorageChange } from "../../interfaces/storage.js"

/**
 * localStorage 或 sessionStorage 驱动。Web Storage 没有事务，applyBatch 逐项写入，
 * 空间不足时可能只写入一部分。会话数据较多时请改用 IndexedDB。
 */
export class WebStorage implements IStorage {
  readonly coordinationId: string
  constructor(private readonly backend: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">) {
    this.coordinationId = resourceId(backend)
  }

  async get(key: string): Promise<Result<JsonValue | null>> {
    try {
      const raw = this.backend.getItem(key)
      return raw === null ? success(null) : toJsonValue(JSON.parse(raw))
    } catch (error) { return failure(describe(error)) }
  }

  async set(key: string, value: JsonValue): Promise<Result<void>> {
    return this.applyBatch([{ key, value }])
  }

  async remove(key: string): Promise<Result<void>> {
    return this.applyBatch([{ key, remove: true }])
  }

  async keys(prefix: string): Promise<Result<string[]>> {
    try {
      const keys: string[] = []
      for (let index = 0; index < this.backend.length; index++) {
        const key = this.backend.key(index)
        if (key?.startsWith(prefix)) keys.push(key)
      }
      return success(keys.sort())
    } catch (error) { return failure(describe(error)) }
  }

  async applyBatch(changes: readonly StorageChange[]): Promise<Result<void>> {
    const writes: Array<[string, string | null]> = []
    for (const change of changes) {
      if ("remove" in change) { writes.push([change.key, null]); continue }
      const json = toJsonValue(change.value)
      if (!json.ok) return json
      writes.push([change.key, JSON.stringify(json.data)])
    }
    try {
      for (const [key, value] of writes) {
        if (value === null) this.backend.removeItem(key)
        else this.backend.setItem(key, value)
      }
      return success(undefined)
    } catch (error) { return failure(describe(error)) }
  }
}
