import { describe, failure, success, type Result } from "../core/result.js"

export type JsonValue =
  | null | boolean | number | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

export interface IStorage {
  get(key: string): Promise<Result<JsonValue | null>>
  set(key: string, value: JsonValue): Promise<Result<void>>
  remove(key: string): Promise<Result<void>>
}

/** Convert a business DTO to detached JSON data before it crosses the storage boundary. */
export function toJsonValue(value: unknown): Result<JsonValue> {
  try { return success(copyJson(value, new Set())) }
  catch (error) { return failure(describe(error)) }
}

function copyJson(value: unknown, parents: Set<object>): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number" && Number.isFinite(value) && !Object.is(value, -0)) return value
  if (typeof value !== "object") throw new Error("存储值必须是可无损往返的 JSON 数据")
  if (parents.has(value)) throw new Error("存储值含有循环引用")
  parents.add(value)
  try {
    if (Array.isArray(value)) {
      if (Reflect.ownKeys(value).length !== value.length + 1) throw new Error("只支持稠密 JSON 数组")
      return Array.from({ length: value.length }, (_, i) =>
        copyProperty(value, String(i), parents))
    }
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) throw new Error("请先将业务对象转换为 JSON")
    return Object.fromEntries(Reflect.ownKeys(value).map(key => {
      if (typeof key !== "string") throw new Error("JSON 对象键必须是字符串")
      return [key, copyProperty(value, key, parents)]
    }))
  } finally { parents.delete(value) }
}

function copyProperty(object: object, key: string, parents: Set<object>): JsonValue {
  const property = Object.getOwnPropertyDescriptor(object, key)
  if (!property?.enumerable || !("value" in property)) throw new Error("JSON 对象和数组只能包含可枚举的数据属性")
  return copyJson(property.value, parents)
}

export class MemoryStorage implements IStorage {
  private readonly values = new Map<string, JsonValue>()
  async get(key: string) {
    return toJsonValue(this.values.get(key) ?? null)
  }
  async set(key: string, value: JsonValue) {
    const snapshot = toJsonValue(value)
    if (!snapshot.ok) return snapshot
    this.values.set(key, snapshot.data)
    return success(undefined)
  }
  async remove(key: string) {
    this.values.delete(key)
    return success(undefined)
  }
}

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
  constructor(private readonly webStorage: Pick<Storage, "getItem" | "setItem" | "removeItem">) {
    super(webStorage)
  }
  async remove(key: string) {
    try {
      this.webStorage.removeItem(key)
      return success(undefined)
    } catch (error) { return failure(describe(error)) }
  }
}
