import { failure } from "../core/result.js"
import type { Result } from "../interfaces/result.js"
import type { Session, SessionStore } from "../interfaces/session.js"

/** Fold in-flight / pending work into a durable idle checkpoint. Mutates `state`. */
export function closeInterrupted(state: Session): void {
  const skipped = failure("执行已停止，此调用未执行")
  if (state.pending) state.history.push({ role: "tool", callId: state.pending.callId, result: skipped })
  if (state.approval) state.history.push({ role: "tool", callId: state.approval.call.id, result: skipped })
  if (state.inFlight) {
    // An interrupted replacement has its own operation ID to reconcile.
    state.pendingOperations = (state.pendingOperations ?? []).filter(op =>
      !(op.retryVerified && op.retryOperationId && op.retryOperationId === state.operationId))
    state.pendingOperations.push({
      operationId: state.operationId ?? crypto.randomUUID(),
      ...(state.taskId && { executionId: state.taskId }),
      ...(state.toolScope && { toolScope: state.toolScope }),
      call: state.inFlight,
      historyIndex: (state.historyOffset ?? 0) + state.history.length
    })
    state.history.push({
      role: "tool",
      callId: state.inFlight.id,
      result: failure("操作可能已执行，结果未知，请核实")
    })
    delete state.operationId
  }
  for (const call of state.remaining) {
    state.history.push({ role: "tool", callId: call.id, result: skipped })
  }
  state.inFlight = null
  state.approval = null
  state.pending = null
  state.remaining = []
  state.expanded = []
  state.active = false
}

export type PersistInterruptionDeps = {
  sessions: SessionStore
  sessionId: string
  save: (state: Session) => Promise<Result<void>>
}

export function persistInterruption(
  state: Session,
  deps: PersistInterruptionDeps
): Promise<Result<void>> {
  closeInterrupted(state)
  const { sessions, sessionId, save } = deps
  if (!sessions.inputQueue) return save(state)
  return sessions.inputQueue.interrupt(sessionId, state.taskId, async inputs => {
    const receipts = new Set(state.consumedInputIds ?? [])
    for (const item of inputs) {
      if (!receipts.has(item.id)) state.history.push({ role: "user", content: item.text, steer: true })
      receipts.add(item.id)
    }
    state.consumedInputIds = [...receipts]
    return save(state)
  })
}
