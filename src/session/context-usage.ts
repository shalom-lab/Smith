import { z } from "zod"
import { contextUsageSchema } from "../model/context-usage.js"
import type { SessionStore } from "./store.js"

export const contextUsageSnapshotSchema = z.object({
  usage: contextUsageSchema, measuredAt: z.number().int().nonnegative(),
  providerId: z.string().optional(), modelName: z.string().optional()
})
export type ContextUsageSnapshot = z.infer<typeof contextUsageSnapshotSchema>

type Reader = Pick<SessionStore, "load" | "loadRecent">
// Only the controller holding this session's lease publishes here. The next existing
// checkpoint persists the measurement, including the interruption checkpoint on errors.
const inFlight = new WeakMap<Reader, Map<string, ContextUsageSnapshot | null>>()
export function liveContextUsage(sessions: Reader, id: string) {
  return inFlight.get(sessions)?.get(id)
}
export function publishContextUsage(sessions: Reader, id: string, snapshot: ContextUsageSnapshot | null) {
  let entries = inFlight.get(sessions)
  if (!entries) { entries = new Map(); inFlight.set(sessions, entries) }
  entries.set(id, snapshot)
}
export function releaseContextUsage(sessions: Reader, id: string) {
  inFlight.get(sessions)?.delete(id)
}
