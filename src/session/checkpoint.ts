import { failure, success } from "../core/result.js"
import type { Result } from "../interfaces/result.js"
import type { Session, Pending, PendingApproval, SessionPending } from "../interfaces/session.js"

type NextCheckpoint =
  | { kind: "running" | "idle" }
  | { kind: "question"; pending: Pending }
  | { kind: "approval"; approval: PendingApproval }
  | { kind: "dispatch"; call: NonNullable<Session["inFlight"]>; operationId: string }

/** Keep the snapshot identity and recovery receipts across task transitions. */
export function setCheckpoint(state: Session, next: NextCheckpoint): void {
  state.pending = next.kind === "question" ? next.pending : null
  state.approval = next.kind === "approval" ? next.approval : null
  state.inFlight = next.kind === "dispatch" ? next.call : null
  if (next.kind === "dispatch") state.operationId = next.operationId
  else delete state.operationId
  state.active = next.kind !== "idle"
  if (next.kind === "idle") {
    state.remaining = []
    state.expanded = []
  }
}

type CheckpointFields = Pick<SessionPending, "pending" | "approval" | "inFlight">

function isExclusive(state: CheckpointFields): state is SessionPending {
  if (state.pending) return !state.approval && !state.inFlight
  return !state.approval || !state.inFlight
}

/** Preserve the snapshot identity used by paged stores to track their history cursor. */
export function checkCheckpoint<T extends CheckpointFields & Pick<Session, "active" | "remaining" | "operationId">>(state: T): Result<T & SessionPending> {
  if (!state.active && (state.pending || state.approval || state.inFlight))
    return failure("会话检查点冲突：空闲会话仍有追问、待审批或已派发调用", 409)
  if (!state.active && state.remaining.length)
    return failure("会话检查点冲突：空闲会话仍有未处理的工具调用", 409)
  // Legacy dispatched calls without a receipt can still be stopped and reconciled.
  if (state.operationId !== undefined && (!state.inFlight || typeof state.operationId !== "string" || !state.operationId.trim()))
    return failure("会话检查点冲突：操作标识必须对应已派发的工具调用", 409)
  return isExclusive(state) ? success(state) : failure("会话检查点冲突：追问、待审批和已派发调用不能同时存在", 409)
}
