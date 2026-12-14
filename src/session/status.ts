import { checkCheckpoint } from "./checkpoint.js"
import { describe, failure, success } from "../core/result.js"
import type { Result } from "../interfaces/result.js"
import type { ContextUsageSnapshot, SessionStatus, SessionStore } from "../interfaces/session.js"
import { liveContextUsage } from "./context-usage.js"

export type { ContextUsageSnapshot } from "./context-usage.js"

export type { SessionStatus } from "../interfaces/session.js"

/** Read the latest durable checkpoint. An unfinished execution may still have a live owner. */
export async function getSessionStatus(sessions: Pick<SessionStore, "load" | "loadRecent">,
  sessionId: string, options?: { includeMessageCount?: boolean }): Promise<Result<SessionStatus | null>> {
  try {
    const result = await (sessions.loadRecent?.(sessionId) ?? sessions.load(sessionId))
    if (!result.ok) return result
    const state = result.data
    if (!state) return success(null)
    const checked = checkCheckpoint(state)
    if (!checked.ok) return checked
    const task: Pick<SessionStatus, "mode" | "taskId" | "unresolvedOperations" | "messageCount" | "contextUsage"> = {}
    const live = liveContextUsage(sessions, sessionId)
    const usage = live === undefined ? state.contextUsage : live
    if (usage) task.contextUsage = structuredClone(usage)
    if (options?.includeMessageCount) task.messageCount = (state.historyOffset ?? 0) + state.history.length
    if (state.mode === "plan") task.mode = state.mode
    if (state.taskId !== undefined) task.taskId = state.taskId
    if (state.pendingOperations?.length) {
      task.unresolvedOperations = state.pendingOperations.map(({ operationId, call }) => ({ operationId, toolName: call.name }))
    }
    if (state.pending) return success({ ...task, status: "waiting_user_reply", pending: structuredClone(state.pending) })
    if (state.approval) {
      const { approvalId, preview, call } = state.approval
      return success({ ...task, status: "waiting_approval", pending: { approvalId, preview, call: { id: call.id, name: call.name } } })
    }
    return success({ ...task, status: state.active ? "unfinished" : "idle" })
  } catch (error) { return failure(describe(error)) }
}

/** Last dispatched model request. Reading a fresh or deleted session returns null. */
export async function getSessionContextUsage(sessions: Pick<SessionStore, "load" | "loadRecent" | "inspectRecent">,
  sessionId: string): Promise<Result<ContextUsageSnapshot | null>> {
  try {
    const live = liveContextUsage(sessions, sessionId)
    if (live !== undefined) return success(structuredClone(live))
    const loaded = await (sessions.inspectRecent?.(sessionId) ?? sessions.loadRecent?.(sessionId) ?? sessions.load(sessionId))
    return loaded.ok ? success(structuredClone(loaded.data?.contextUsage ?? null)) : loaded
  } catch (error) { return failure(describe(error)) }
}
