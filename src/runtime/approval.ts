import { failure, success, type Result } from "../core/result.js"
import { emitSafely } from "../core/events.js"
import type { ToolCall } from "../model/adapter.js"
import type { Session, PendingApproval } from "../session/store.js"
import {
  STALE_APPROVAL,
  type OperationOutcome,
  type ToolPreview
} from "../tools/registry.js"
import type { RuntimeServices } from "./services.js"
import {
  emitRuntime,
  emitToolEvent,
  executionScope,
  persistInterruptionWithServices,
  saveWithServices
} from "./services.js"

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

export async function markOperation(
  services: RuntimeServices,
  state: Session,
  call: ToolCall
): Promise<Result<void>> {
  state.inFlight = call
  state.operationId = crypto.randomUUID()
  const original = state.pendingOperations?.find(op => op.retryCallId === call.id)
  if (original) original.retryOperationId = state.operationId
  return saveWithServices(services, state)
}

export async function waitForApproval(
  services: RuntimeServices,
  state: Session,
  call: ToolCall,
  preview: ToolPreview
): Promise<Result<PendingApproval>> {
  const pending = { approvalId: crypto.randomUUID(), call, ...preview }
  state.inFlight = null
  delete state.operationId
  state.approval = pending
  const saved = await saveWithServices(services, state)
  if (!saved.ok) return saved
  emitRuntime(services, "waiting_approval", pending.approvalId)
  return success(structuredClone(pending))
}

export async function reconcile(
  services: RuntimeServices,
  state: Session,
  operationId: string,
  signal: AbortSignal
): Promise<Result<OperationOutcome>> {
  const op = state.pendingOperations?.find(item => item.operationId === operationId)
  if (!op) return failure("没有对应的待核实操作")
  const slot = state.history[op.historyIndex]
  if (slot?.role !== "tool" || slot.callId !== op.call.id) return failure("缺少对应的历史记录")
  const execution = op.executionId ? executionScope(services, op.executionId, op.toolScope) : undefined
  const checked = await services.tools.checkOutcome(op.call.name, op.call.args, operationId, signal, execution)
  if (checked.ok && checked.data.status === "completed") {
    const { result } = checked.data
    slot.result = result.ok && result.data === undefined ? success(null) : result
    state.pendingOperations = state.pendingOperations!.filter(item => item !== op)
    if (op.retryCallId && state.approval?.call.id === op.retryCallId) {
      const closed = await persistInterruptionWithServices(services, state)
      if (!closed.ok) return closed
      emitSafely(services.events, {
        type: "stopped",
        sessionId: services.sessionId,
        detail: "原操作已完成，重试预览已取消"
      }, state.origin)
      services.wakeAfterOwner()
      return checked
    }
  } else if (checked.ok && checked.data.status === "not_completed") {
    slot.result = failure("已核实操作未完成，可显式重试")
  }
  const saved = await saveWithServices(services, state)
  return saved.ok ? checked : saved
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
    result = failure("用户拒绝了本次操作")
  } else {
    const execution = executionScope(services, state.taskId!, state.toolScope)
    const preview = await tools.prepare(call.name, call.args, state.expanded, signal, pending.preconditionToken, execution)
    if (!preview.ok) {
      result = preview
    } else {
      if (preview.data.preconditionToken !== pending.preconditionToken || preview.data.preview !== pending.preview) {
        const renewed = await waitForApproval(services, state, call, preview.data)
        return renewed.ok ? success(undefined) : renewed
      }
      state.approval = null
      const claimed = await markOperation(services, state, call)
      if (!claimed.ok) return claimed
      signal.throwIfAborted()
      result = await tools.executeApproved(
        call.name,
        call.args,
        pending.preconditionToken,
        state.expanded,
        signal,
        text => emitToolEvent(services, "tool_progress", call, text),
        state.operationId,
        execution
      )
      if (!result.ok && result.code === STALE_APPROVAL) {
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
  state.approval = null
  state.inFlight = null
  delete state.operationId
  recordResult(services, state, call, result)
  return saveWithServices(services, state)
}
