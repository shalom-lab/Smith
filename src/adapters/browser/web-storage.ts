import { describe, failure, success } from "../../kernel/result.js"
import { resourceId } from "../../kernel/storage/coordination.js"
import { toJsonValue } from "../../kernel/storage/storage.js"
import type { Result } from "../../interfaces/result.js"
import type { IStorage, JsonValue } from "../../interfaces/storage.js"

/** Read/write subset also supports older BrowserSessions hosts. */
export class WebStorageReaderWriter implements Pick<IStorage, "get" | "set"> {
  constructor(private readonly backend: Pick<Storage, "getItem" | "setItem">) {}
  async get(key: string): Promise<Result<JsonValue | null>> {
    try {
      const raw = this.backend.getItem(key)
      return raw === null ? success(null) : toJsonValue(JSON.parse(raw))
    } catch (error) { return failure(describe(error)) }
  }
  async set(key: string, value: JsonValue) {
    const snapshot = toJsonValue(value)
    if (!snapshot.ok) return snapshot
    try {
      this.backend.setItem(key, JSON.stringify(snapshot.data))
      return success(undefined)
    } catch (error) { return failure(describe(error)) }
  }
}

export class WebStorage extends WebStorageReaderWriter implements IStorage {
  readonly coordinationId: string
  readonly keys?: IStorage["keys"]
  constructor(private readonly webStorage: Pick<Storage, "getItem" | "setItem" | "removeItem"> &
    Partial<Pick<Storage, "key" | "length">>) {
    super(webStorage)
    this.coordinationId = resourceId(webStorage)
    if (typeof webStorage.key === "function" && "length" in webStorage) {
      this.keys = async prefix => {
        try {
          const keys: string[] = []
          const length = webStorage.length!
          for (let index = 0; index < length; index++) {
            const key = webStorage.key!(index)
            if (key?.startsWith(prefix)) keys.push(key)
          }
          return success(keys.sort())
        } catch (error) { return failure(describe(error)) }
      }
    }
  }
  async remove(key: string) {
    try {
      this.webStorage.removeItem(key)
      return success(undefined)
    } catch (error) { return failure(describe(error)) }
  }
}
