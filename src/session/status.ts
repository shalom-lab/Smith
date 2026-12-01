import { describe, failure, success, type Result } from "../core/result.js"
import type { ToolCall } from "../model/adapter.js"
import type { Pending, PendingApproval, SessionStore } from "./store.js"

export type SessionStatus = {
  taskId?: string
  messageCount?: number
  unresolvedOperations?: { operationId: string; toolName: string }[]
} & (
  | { status: "idle" }
  | { status: "unfinished" }
  | { status: "waiting_user_reply"; pending: Pending }
  | { status: "waiting_approval"; pending: Pick<PendingApproval, "approvalId" | "preview"> & { call: Pick<ToolCall, "id" | "name"> } }
)

/** Read the latest durable checkpoint. An unfinished execution may still have a live owner. */
export async function getSessionStatus(sessions: Pick<SessionStore, "load" | "loadRecent">,
  sessionId: string, options?: { includeMessageCount?: boolean }): Promise<Result<SessionStatus | null>> {
  try {
    const result = await (sessions.loadRecent?.(sessionId) ?? sessions.load(sessionId))
    if (!result.ok) return result
    const state = result.data
    if (!state) return success(null)
    const task: Pick<SessionStatus, "taskId" | "unresolvedOperations" | "messageCount"> = {}
    if (options?.includeMessageCount) task.messageCount = (state.historyOffset ?? 0) + state.history.length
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
