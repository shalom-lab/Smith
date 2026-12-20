import { setCheckpoint } from "../session/checkpoint.js"
import { saveSession } from "./session-io.js"
import { failure, success } from "../core/result.js"
import { emitSafely } from "../core/events.js"
import { STALE_APPROVAL } from "../tools/registry.js"
import { markOperation } from "./operations.js"
import type { RuntimeServices } from "./services.js"
import {
  emitRuntime,
  emitToolEvent,
  toolInvocation
} from "./services.js"
import type { Result } from "../interfaces/result.js"
import type { ToolCall } from "../interfaces/model.js"
import type { Session, PendingApproval } from "../interfaces/session.js"
import type { ToolPreview } from "../interfaces/tools.js"

export function callKey(call: ToolCall): string {
  return JSON.stringify([call.name, call.args], (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

export function recordResult(
  services: RuntimeServices,
  state: Session,
  call: ToolCall,
  result: Result<unknown>
): void {
  // The original receipt stays available until the replacement actually took over.
  if (state.pendingOperations?.length) {
    state.pendingOperations = state.pendingOperations.filter(op =>
      !(op.retryVerified && op.retryCallId === call.id && op.retryOperationId))
  }
  const persisted = result.ok && result.data === undefined ? success(null) : result
  state.history.push({ role: "tool", callId: call.id, result: persisted })
  emitSafely(services.events, {
    type: "tool_result",
    sessionId: services.sessionId,
    callId: call.id,
    detail: call.name,
    code: result.code
  }, services.origin)
}

export async function waitForApproval(
  services: RuntimeServices,
  state: Session,
  call: ToolCall,
  preview: ToolPreview
): Promise<Result<PendingApproval>> {
  const pending = { approvalId: crypto.randomUUID(), call, ...preview }
  setCheckpoint(state, { kind: "approval", approval: pending })
  const saved = await saveSession(services, state)
  if (!saved.ok) return saved
  emitRuntime(services, "waiting_approval", pending.approvalId)
  return success(structuredClone(pending))
}

export async function decide(
  services: RuntimeServices,
  state: Session,
  pending: PendingApproval,
  approved: boolean,
  signal: AbortSignal
): Promise<Result<void>> {
  const { tools } = services
  const { call } = pending
  let result: Result<unknown>
  if (!approved) {
    state.denied ??= []
    state.denied.push(callKey(call))
    if (pending.inputKey) state.denied.push(pending.inputKey)
    result = failure("用户拒绝了本次操作")
  } else {
    const execution = toolInvocation(services, state, call)
    const preview = await tools.prepare(call.name, call.args, state.expanded, signal, pending.preconditionToken, execution)
    if (!preview.ok) {
      result = preview
    } else {
      if (preview.data.preconditionToken !== pending.preconditionToken || preview.data.preview !== pending.preview) {
        const renewed = await waitForApproval(services, state, call, preview.data)
        return renewed.ok ? success(undefined) : renewed
      }
      const claimed = await markOperation(services, state, call)
      if (!claimed.ok) return claimed
      signal.throwIfAborted()
      let running = true
      result = await tools.executeApproved(
        call.name,
        call.args,
        pending.preconditionToken,
        state.expanded,
        signal,
        text => { if (running && !signal.aborted) emitToolEvent(services, "tool_progress", call, text) },
        state.operationId,
        execution
      ).finally(() => { running = false })
      if (!result.ok && result.code === STALE_APPROVAL && preview.data.kind !== "invocation") {
        const original = state.pendingOperations?.find(op => op.retryOperationId === state.operationId)
        if (original) delete original.retryOperationId
        const fresh = await tools.prepare(call.name, call.args, state.expanded, signal, undefined, execution)
        if (fresh.ok) {
          const renewed = await waitForApproval(services, state, call, fresh.data)
          return renewed.ok ? success(undefined) : renewed
        }
        result = fresh
      }
    }
  }
  setCheckpoint(state, { kind: "running" })
  recordResult(services, state, call, result)
  return saveSession(services, state)
}
