import type { ZodType } from "zod"
import { describe, failure, success, type Result } from "../core/result.js"
import { toJsonValue, type IStorage } from "../storage/storage.js"
import { MemoryOwnership, type SessionOwnership } from "../session/ownership.js"

const owners = new WeakMap<IStorage, SessionOwnership>()

/** Use one lock per storage instance unless the host provides a cross-context owner. */
export function catalogOwner(storage: IStorage, owner?: SessionOwnership): SessionOwnership {
  if (owner) return owner
  let shared = owners.get(storage)
  if (!shared) {
    shared = new MemoryOwnership()
    owners.set(storage, shared)
  }
  return shared
}

/** Data and default selection are committed as one validated storage value. */
export class Catalog<T> {
  private readonly owner: SessionOwnership
  constructor(private readonly storage: IStorage, private readonly key: string,
    private readonly schema: ZodType<T>, private readonly empty: () => T, owner?: SessionOwnership,
    private readonly committed?: () => void) {
    this.owner = catalogOwner(storage, owner)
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
    const result = await this.owner.runExclusive(this.key, async () => {
      const state = await this.read()
      if (!state.ok) return state
      const next = change(state.data)
      if (!next.ok) return next
      const encoded = toJsonValue(state.data)
      if (!encoded.ok) return encoded
      const saved = await this.storage.set(this.key, encoded.data)
      if (!saved.ok) return saved
      return next
    })
    if (result.ok) committed?.()
    return result
  }
}
