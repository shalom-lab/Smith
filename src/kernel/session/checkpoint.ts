import { failure, success } from "../result.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionPending } from "../../interfaces/session.js"

type CheckpointFields = Pick<SessionPending, "pending" | "approval" | "inFlight">

function isExclusive(state: CheckpointFields): state is SessionPending {
  if (state.pending) return !state.approval && !state.inFlight
  return !state.approval || !state.inFlight
}

/** Preserve the snapshot identity used by paged stores to track their history cursor. */
export function checkCheckpoint<T extends CheckpointFields & { active: boolean }>(state: T): Result<T & SessionPending> {
  if (!state.active && (state.pending || state.approval || state.inFlight))
    return failure("会话检查点冲突：空闲会话仍有追问、待审批或已派发调用", 409)
  return isExclusive(state) ? success(state) : failure("会话检查点冲突：追问、待审批和已派发调用不能同时存在", 409)
}
