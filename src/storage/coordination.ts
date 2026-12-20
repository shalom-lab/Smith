import { MemoryOwnership } from "../session/ownership.js"
import type { SessionOwnership } from "../interfaces/session.js"
import type { IStorage } from "../interfaces/storage.js"

const resourceIds = new WeakMap<object, string>()
const writes = new MemoryOwnership()

export function resourceId(resource: object): string {
  let assignedId = resourceIds.get(resource)
  if (assignedId === undefined) {
    assignedId = crypto.randomUUID()
    resourceIds.set(resource, assignedId)
  }
  return assignedId
}

/** Isolate unrelated stores while coordinating managers that share a store in this JS realm. */
export function storageOwner(storage: IStorage): SessionOwnership {
  // Unknown adapters may wrap the same file or remote service.
  const coordinationId = storage.coordinationId ?? "smith:unidentified-storage"
  return { runExclusive(key, work) { return writes.runExclusive(JSON.stringify([coordinationId, key]), work) } }
}
