import { MemoryLock, prefixedLock } from "../session/lock.js"
import type { SessionLock } from "../../interfaces/persistence.js"
import type { IStorage } from "../../interfaces/storage.js"

const ids = new WeakMap<object, string>()
const writes = new MemoryLock()

export function resourceId(resource: object): string {
  let id = ids.get(resource)
  if (id === undefined) {
    id = crypto.randomUUID()
    ids.set(resource, id)
  }
  return id
}

/** Isolate unrelated stores while coordinating managers that share a store in this JS realm. */
export function storageLock(storage: IStorage): SessionLock {
  // Unknown adapters may wrap the same file or remote service.
  return prefixedLock(writes, storage.coordinationId ?? "smith:unidentified-storage")
}
