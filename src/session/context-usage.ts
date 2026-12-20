import type { ContextUsageSnapshot, SessionStore } from "../interfaces/session.js"

export { contextUsageSnapshotSchema } from "../interfaces/session.js"
export type { ContextUsageSnapshot } from "../interfaces/session.js"

type Reader = Pick<SessionStore, "load" | "loadRecent">
// Only the controller holding this session's lease publishes here. The next existing
// checkpoint persists the measurement, including the interruption checkpoint on errors.
const inFlight = new WeakMap<Reader, Map<string, ContextUsageSnapshot | null>>()
export function liveContextUsage(sessions: Reader, sessionId: string) {
  return inFlight.get(sessions)?.get(sessionId)
}
export function publishContextUsage(sessions: Reader, sessionId: string, snapshot: ContextUsageSnapshot | null) {
  let entries = inFlight.get(sessions)
  if (!entries) { entries = new Map(); inFlight.set(sessions, entries) }
  entries.set(sessionId, snapshot)
}
export function releaseContextUsage(sessions: Reader, sessionId: string) {
  inFlight.get(sessions)?.delete(sessionId)
}
