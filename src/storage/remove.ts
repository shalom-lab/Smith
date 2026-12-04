import { success } from "../core/result.js"
import type { IStorage } from "../interfaces/storage.js"

/** A retry may encounter an already deleted key, even with drivers that report that as an error. */
export async function removeIfPresent(storage: IStorage, key: string) {
  const removed = await storage.remove(key)
  if (removed.ok) return removed
  const remaining = await storage.get(key)
  return remaining.ok && remaining.data === null ? success(undefined) : removed
}
