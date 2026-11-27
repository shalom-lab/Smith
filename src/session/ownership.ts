import { describe, failure, type Result } from "../core/result.js"

export interface SessionOwnership {
  runExclusive<T>(sessionId: string, action: () => Promise<Result<T>>): Promise<Result<T>>
  /** Return undefined immediately when another writer owns this key. */
  tryRunExclusive?<T>(sessionId: string, action: () => Promise<Result<T>>): Promise<Result<T> | undefined>
}

/** Share this owner between all writers for the same in-memory store. */
export class MemoryOwnership implements SessionOwnership {
  private readonly tails = new Map<string, Promise<void>>()

  async tryRunExclusive<T>(id: string, action: () => Promise<Result<T>>) {
    if (this.tails.has(id)) return undefined
    return this.runExclusive(id, action)
  }

  async runExclusive<T>(sessionId: string, action: () => Promise<Result<T>>): Promise<Result<T>> {
    const previous = this.tails.get(sessionId)
    let release!: () => void
    const ticket = new Promise<void>(resolve => { release = resolve })
    this.tails.set(sessionId, ticket)
    try {
      await previous
      return await action()
    } catch (error) {
      return failure(describe(error))
    } finally {
      release()
      if (this.tails.get(sessionId) === ticket) this.tails.delete(sessionId)
    }
  }
}

/** All same-origin contexts accessing one persistent store must use the same namespace. */
export class BrowserOwnership implements SessionOwnership {
  constructor(private readonly namespace = "smith:session",
    private readonly locks?: Pick<LockManager, "request">) {}

  async tryRunExclusive<T>(sessionId: string, action: () => Promise<Result<T>>) {
    try {
      const locks = this.locks ?? globalThis.navigator?.locks
      if (!locks) return failure("持久会话需要跨上下文锁；请启用 Web Locks 或注入共享锁实现")
      return await locks.request(JSON.stringify([this.namespace, sessionId]), { mode: "exclusive", ifAvailable: true },
        lock => lock ? action() : undefined)
    } catch (error) { return failure(describe(error)) }
  }

  async runExclusive<T>(sessionId: string, action: () => Promise<Result<T>>): Promise<Result<T>> {
    try {
      const locks = this.locks ?? globalThis.navigator?.locks
      if (!locks) return failure("持久会话需要跨上下文锁；请启用 Web Locks 或注入共享锁实现")
      return await locks.request(JSON.stringify([this.namespace, sessionId]), { mode: "exclusive" }, action)
    } catch (error) { return failure(describe(error)) }
  }
}
