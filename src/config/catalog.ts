import type { ZodType } from "zod"
import { describe, failure, success } from "../core/result.js"
import { toJsonValue } from "../storage/storage.js"
import { storageOwner } from "../storage/coordination.js"
import type { Result } from "../interfaces/result.js"
import type { IStorage, JsonValue } from "../interfaces/storage.js"
import type { SessionOwnership } from "../interfaces/session.js"

/** Data and default selection are committed as one validated storage value. */
export class Catalog<T> {
  private readonly owner: SessionOwnership
  constructor(private readonly storage: IStorage, private readonly key: string,
    private readonly schema: ZodType<T>, private readonly empty: () => T, owner?: SessionOwnership,
    private readonly committed?: () => void) {
    this.owner = owner ?? storageOwner(storage)
  }

  private async snapshot(): Promise<Result<{ raw: JsonValue; value: T }>> {
    try {
      const result = await this.storage.get(this.key)
      if (!result.ok) return result
      const raw = result.data
      if (raw === null) return success({ raw, value: this.empty() })
      const parsed = this.schema.safeParse(raw)
      return parsed.success ? success({ raw, value: parsed.data }) : failure("配置目录格式无效：" + this.key)
    } catch (error) { return failure(describe(error)) }
  }

  async read(): Promise<Result<T>> {
    const state = await this.snapshot()
    return state.ok ? success(state.data.value) : state
  }

  async edit<U>(change: (state: T) => Result<U>, committed = this.committed): Promise<Result<U>> {
    const result = await this.owner.runExclusive(this.key, async () => {
      const state = await this.snapshot()
      if (!state.ok) return state
      const { raw, value } = state.data
      const next = change(value)
      if (!next.ok) return next
      const checked = this.schema.safeParse(value)
      if (!checked.success) return failure("配置目录格式无效：" + this.key)
      const encoded = toJsonValue(checked.data)
      if (!encoded.ok) return encoded
      // A JS lock cannot serialize another window. Compare the original storage value
      // (before schema defaults or migrations), and never replay a caller's change callback.
      const saved = this.storage.compareAndSet
        ? await this.storage.compareAndSet(this.key, raw, encoded.data)
        : await this.storage.set(this.key, encoded.data)
      if (!saved.ok) return saved
      return next
    })
    if (result.ok) committed?.()
    return result
  }
}
