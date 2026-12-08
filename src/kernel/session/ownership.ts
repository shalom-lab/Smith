import { describe, failure } from "../result.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionOwnership } from "../../interfaces/session.js"
export type { SessionOwnership } from "../../interfaces/session.js"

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
