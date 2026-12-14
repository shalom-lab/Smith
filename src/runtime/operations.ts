import { saveSession } from "./session-io.js"
import { failure, success } from "../core/result.js"
import { emitSafely } from "../core/events.js"
import { checkCheckpoint, setCheckpoint } from "../session/checkpoint.js"
import { executionScope, persistInterruptionWithServices, type RuntimeServices } from "./services.js"
import type { Result } from "../interfaces/result.js"
import type { ToolCall } from "../interfaces/model.js"
import type { Session } from "../interfaces/session.js"
import type { OperationOutcome } from "../interfaces/tools.js"

export async function markOperation(
  services: RuntimeServices,
  state: Session,
  call: ToolCall
): Promise<Result<void>> {
  setCheckpoint(state, { kind: "dispatch", call, operationId: crypto.randomUUID() })
  const original = state.pendingOperations?.find(op => op.retryCallId === call.id)
  if (original) original.retryOperationId = state.operationId
  return saveSession(services, state)
}

export async function reconcile(
  services: RuntimeServices,
  state: Session,
  operationId: string,
  signal: AbortSignal
): Promise<Result<OperationOutcome>> {
  const op = state.pendingOperations?.find(item => item.operationId === operationId)
  if (!op) return failure("没有对应的待核实操作")
  const execution = op.executionId ? executionScope(services, op.executionId, op.toolScope) : undefined
  const checked = await services.tools.checkOutcome(op.call.name, op.call.args, operationId, signal, execution)
  if (!checked.ok || checked.data.status === "unknown") return checked
  // Incremental saves only promise appended messages. Editing an existing receipt needs the full view.
  if (state.historyOffset !== undefined) {
    const full = await services.sessions.load(services.sessionId)
    if (!full.ok) return full
    if (!full.data) return failure("会话不存在")
    const valid = checkCheckpoint(full.data)
    if (!valid.ok) return valid
    state = valid.data
    if (!state.pendingOperations?.some(item => item.operationId === operationId && item.call.id === op.call.id && item.historyIndex === op.historyIndex))
      return failure("操作记录已变更，请重新核实", 409)
  }
  const slot = state.history[op.historyIndex]
  if (slot?.role !== "tool" || slot.callId !== op.call.id) return failure("缺少对应的历史记录")
  if (checked.data.status === "completed") {
    const { result } = checked.data
    slot.result = result.ok && result.data === undefined ? success(null) : result
    state.pendingOperations = state.pendingOperations!.filter(item => item.operationId !== operationId)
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
  } else if (checked.data.status === "not_completed") {
    slot.result = failure("已核实操作未完成，可显式重试")
  }
  const saved = await saveSession(services, state)
  return saved.ok ? checked : saved
}

export async function prepareOperationRetry(
  services: RuntimeServices, state: Session, operationId: string, requireNotCompleted: boolean, signal: AbortSignal
): Promise<Result<void>> {
  if (state.active) return failure("请先结束当前执行再重试")
  const op = state.pendingOperations?.find(item => item.operationId === operationId)
  if (!op) return failure("没有对应的待核实操作")
  if (op.retryOperationId) return failure("该操作已派发重试，请核实原操作及重试结果")
  if (requireNotCompleted) {
    const verified = await reconcile(services, state, op.operationId, signal)
    if (!verified.ok) return verified
    if (verified.data.status !== "not_completed") return failure("未确认原操作未完成，请重新核实", 409)
  }
  const call = { ...op.call, id: crypto.randomUUID() }
  state.history.push({ role: "user", retry: true, content: "我确认重新执行该工具调用：" + call.name },
    { role: "assistant", content: "", calls: [call] })
  op.retryCallId = call.id
  op.retryVerified = requireNotCompleted
  if (op.toolScope) state.toolScope = op.toolScope
  else delete state.toolScope
  state.remaining = [call]
  state.expanded = [call.name]
  state.rounds = 0
  state.denied = []
  state.mode = services.mode
  state.taskId = crypto.randomUUID()
  setCheckpoint(state, { kind: "running" })
  state.origin = services.origin
  return saveSession(services, state)
}
