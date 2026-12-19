import { describe, failure, success } from "../../kernel/result.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionLock } from "../../interfaces/persistence.js"

const missing = "持久会话需要跨上下文锁；请启用 Web Locks 或注入共享锁实现"

/** 基于 Web Locks 的跨标签页锁。访问同一持久存储的所有上下文要使用相同的命名空间。 */
export class BrowserLock implements SessionLock {
  constructor(private readonly namespace = "smith:session",
    private readonly locks?: Pick<LockManager, "request" | "query">) {}

  private manager() { return this.locks ?? globalThis.navigator?.locks }
  private key(name: string) { return JSON.stringify([this.namespace, name]) }

  async run<T>(name: string, action: () => Promise<Result<T>>): Promise<Result<T>> {
    try {
      const locks = this.manager()
      if (!locks) return failure(missing)
      return await locks.request(this.key(name), { mode: "exclusive" }, action)
    } catch (error) { return failure(describe(error)) }
  }

  async tryRun<T>(name: string, action: () => Promise<Result<T>>): Promise<Result<T> | null> {
    try {
      const locks = this.manager()
      if (!locks) return failure(missing)
      return await locks.request(this.key(name), { mode: "exclusive", ifAvailable: true },
        lock => lock ? action() : null)
    } catch (error) { return failure(describe(error)) }
  }

  async isHeld(name: string): Promise<Result<boolean>> {
    try {
      const locks = this.manager()
      if (!locks) return failure(missing)
      const key = this.key(name)
      const state = await locks.query()
      return success(Boolean(state.held?.some(lock => lock.name === key)))
    } catch (error) { return failure(describe(error)) }
  }
}
