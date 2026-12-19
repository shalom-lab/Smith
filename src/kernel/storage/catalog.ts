import type { ZodType } from "zod"
import { describe, failure, success } from "../result.js"
import { toJsonValue } from "./storage.js"
import { storageLock } from "./coordination.js"
import type { Result } from "../../interfaces/result.js"
import type { IStorage } from "../../interfaces/storage.js"
import type { SessionLock } from "../../interfaces/persistence.js"

/** Data and default selection are committed as one validated storage value. */
export class Catalog<T> {
  private readonly owner: SessionLock
  constructor(private readonly storage: IStorage, private readonly key: string,
    private readonly schema: ZodType<T>, private readonly empty: () => T, owner?: SessionLock,
    private readonly committed?: () => void) {
    this.owner = owner ?? storageLock(storage)
  }

  async read(): Promise<Result<T>> {
    try {
      const result = await this.storage.get(this.key)
      if (!result.ok) return result
      if (result.data === null) return success(this.empty())
      const parsed = this.schema.safeParse(result.data)
      return parsed.success ? success(parsed.data) : failure("配置目录格式无效：" + this.key)
    } catch (error) { return failure(describe(error)) }
  }

  async edit<U>(change: (state: T) => Result<U>, committed = this.committed): Promise<Result<U>> {
    const result = await this.owner.run(this.key, async () => {
      const state = await this.read()
      if (!state.ok) return state
      const next = change(state.data)
      if (!next.ok) return next
      const checked = this.schema.safeParse(state.data)
      if (!checked.success) return failure("配置目录格式无效：" + this.key)
      const encoded = toJsonValue(checked.data)
      if (!encoded.ok) return encoded
      const saved = await this.storage.set(this.key, encoded.data)
      if (!saved.ok) return saved
      return next
    })
    if (result.ok) committed?.()
    return result
  }
}
