import { describe, failure } from "../result.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionLock } from "../../interfaces/persistence.js"
export type { SessionLock } from "../../interfaces/persistence.js"

/** 同一个 JS 环境里的会话锁。共用一个存储的所有写入方要共用同一个实例。 */
export class MemoryLock implements SessionLock {
  private readonly tails = new Map<string, Promise<void>>()

  async run<T>(key: string, action: () => Promise<Result<T>>): Promise<Result<T>> {
    const previous = this.tails.get(key)
    let release!: () => void
    const ticket = new Promise<void>(resolve => { release = resolve })
    this.tails.set(key, ticket)
    try {
      await previous
      return await action()
    } catch (error) {
      return failure(describe(error))
    } finally {
      release()
      if (this.tails.get(key) === ticket) this.tails.delete(key)
    }
  }

  async tryRun<T>(key: string, action: () => Promise<Result<T>>): Promise<Result<T> | null> {
    return this.tails.has(key) ? null : this.run(key, action)
  }

  async isHeld(key: string): Promise<Result<boolean>> {
    return { ok: true, code: 0, data: this.tails.has(key), msg: "", notifyType: "silent" }
  }
}

/** 给锁加上命名空间前缀，使不相关的资源共用一个锁实例时互不阻塞。 */
export function prefixedLock(lock: SessionLock, prefix: string): SessionLock {
  const key = (name: string) => JSON.stringify([prefix, name])
  return {
    run: (name, action) => lock.run(key(name), action),
    tryRun: (name, action) => lock.tryRun(key(name), action),
    isHeld: name => lock.isHeld(key(name))
  }
}
