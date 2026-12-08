import { describe, failure } from "../../kernel/result.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionOwnership } from "../../interfaces/session.js"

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
