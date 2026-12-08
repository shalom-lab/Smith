import { MemoryOwnership } from "../session/ownership.js"
import type { SessionOwnership } from "../../interfaces/session.js"
import type { IStorage } from "../../interfaces/storage.js"

const ids = new WeakMap<object, string>()
const writes = new MemoryOwnership()

export function resourceId(resource: object): string {
  let id = ids.get(resource)
  if (id === undefined) {
    id = crypto.randomUUID()
    ids.set(resource, id)
  }
  return id
}

/** Isolate unrelated stores while coordinating managers that share a store in this JS realm. */
export function storageOwner(storage: IStorage): SessionOwnership {
  // Unknown adapters may wrap the same file or remote service.
  const id = storage.coordinationId ?? "smith:unidentified-storage"
  return { runExclusive(key, work) { return writes.runExclusive(JSON.stringify([id, key]), work) } }
}
