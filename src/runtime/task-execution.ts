import { checkInput, queuedInput, userMessage } from "../model/input.js"
import { setCheckpoint } from "../session/checkpoint.js"
import { waitWithSignal } from "../core/abort.js"
import { describe, failure, success } from "../core/result.js"
import { sameInputRoute } from "../session/input-queue.js"
import { isPagedSessionStore } from "../session/store.js"
import { validateAnswers } from "../tools/questions.js"
import { decide as decideApproval, recordResult } from "./approval.js"
import { applySteering, inputWithdrawn } from "./input-queue.js"
import { bindingRoute, modelContext, selectModel } from "./model-request.js"
import { runModelRound } from "./model-round.js"
import { prepareOperationRetry, reconcile } from "./operations.js"
import { loadForUpdate, readRecent, saveSession } from "./session-io.js"
import { emitRuntime, emitRuntimeEvent, executionScope, persistInterruptionWithServices, type RuntimeServices } from "./services.js"
import { runToolBatch } from "./tool-batch.js"
import { listBuiltinSpecs } from "./tool-builtins.js"
import type { TaskAction } from "./types.js"
import type { Result } from "../interfaces/result.js"
import type { ModelBinding } from "../interfaces/model.js"
import type { Session } from "../interfaces/session.js"
import type { Outcome, RuntimeOptions } from "../interfaces/runtime.js"
import { toolScopeSchema } from "../interfaces/tools.js"

/** Executes one admitted action under the caller's session lease. Direct and queued tasks use the same engine. */
export class TaskExecution {
  readonly services: RuntimeServices
  private modelWait?: AbortController
  interruptModel(taskId: string) {
    if (this.services.startedTask === taskId) this.modelWait?.abort()
  }
  constructor(private readonly options: RuntimeOptions, services: RuntimeServices) {
    this.services = { ...services }
  }

  private async prepareNewInput(state: Session, signal: AbortSignal) {
    const services = this.services
    if (state.active) {
      const closed = await persistInterruptionWithServices(services, state)
      if (!closed.ok) return closed
    }
    for (const op of state.pendingOperations ?? []) {
      const check = await reconcile(services, state, op.operationId, signal)
      if (!check.ok) emitRuntime(services, "error", check.msg)
    }
    return success(undefined)
  }

  async run(action: TaskAction, signal: AbortSignal): Promise<Result<Outcome>> {
    let result: Result<Outcome>
    try { result = await this.advance(action, signal) }
    catch (error) { result = failure(signal.aborted ? "执行已停止" : describe(error)) }
    if (result.ok || !this.services.startedTask) return result
    const loaded = await loadForUpdate(this.options)
    if (!loaded.ok) return loaded
    const state = loaded.data
    if (state?.active && state.taskId === this.services.startedTask && !state.pending && !state.approval) {
      const saved = await persistInterruptionWithServices(this.services, state)
      if (!saved.ok) return saved
    }
    return result
  }

  private async advance(action: TaskAction, signal: AbortSignal): Promise<Result<Outcome>> {
    const { sessions, sessionId, systemPrompt, maxModelRequests } = this.options
    signal.throwIfAborted()
    if (!Number.isSafeInteger(maxModelRequests) || maxModelRequests < 1) return failure("模型请求预算无效")
    this.services.origin = { agentId: this.options.agentId ?? sessionId, traceId: this.options.traceId ?? crypto.randomUUID(),
      ...(this.options.subTraceId && { subTraceId: this.options.subTraceId }) }
    const services = this.services
    const loaded = action.kind === "resumeTask" ? await readRecent(this.options)
      : await loadForUpdate(this.options, action.kind === "input" ? this.services.origin : undefined)
    if (!loaded.ok) return loaded
    const state: Session = loaded.data ?? {
      prompt: systemPrompt, history: [], expanded: [], pending: null, remaining: [], rounds: 0, active: false,
      ...(isPagedSessionStore(sessions) && { historyOffset: 0 })
    }
    if (state.active && (state.mode ?? "execute") !== services.mode)
      return failure("请切回原任务模式后继续，或停止原任务", 409)
    if (action.kind === "resumeTask") {
      if (!sessions.ownership) return failure("恢复中断的执行需要共享会话锁")
      if (!action.taskId || !state.active || state.taskId !== action.taskId) return failure("原任务已结束或已变更", 409)
      this.services.origin = state.origin ?? this.services.origin
      if (state.pending) return success({ status: "waiting_user_reply", pending: structuredClone(state.pending) })
      if (state.approval) return success({ status: "waiting_approval", pending: structuredClone(state.approval) })
    }
    let initialModel: ModelBinding | undefined
    const requested = action.kind === "input" ? action.expectedModel : action.kind === "retry" ? undefined : state.expectedModel
    const displayed = this.options.expectedModel
    let expected = requested && (!displayed || !sameInputRoute(displayed, requested)) ? requested : displayed ?? requested
    if ((action.kind === "input" && typeof action.input !== "string") || (expected && !(action.kind === "approval" && !action.approved))) {
      const checked = await selectModel(this.options, signal, requested)
      if (!checked.ok) return checked
      initialModel = checked.data
      if (action.kind === "input" && typeof action.input !== "string") expected = bindingRoute(initialModel)
    }
    if (action.kind === "input") {
      if (state.pending || state.approval) return failure("请处理当前待办或停止执行")
      if (typeof action.input === "string" && !action.input.trim()) return failure("输入需要非空文本", 400)
      if (initialModel) {
        const valid = checkInput(action.input, initialModel.capabilities)
        if (!valid.ok) return valid
      }
      const ready = await this.prepareNewInput(state, signal)
      if (!ready.ok) return ready
      const capture = this.options.captureToolScope
      if (capture) {
        const scope = await waitWithSignal(signal, () => capture(signal))
        if (!scope.ok) return scope
        const parsed = toolScopeSchema.safeParse(scope.data)
        if (!parsed.success) return failure("工具授权范围无效")
        state.toolScope = parsed.data
      } else delete state.toolScope
      state.mode = services.mode
      state.taskId = crypto.randomUUID()
      delete state.expectedModel
      if (!action.receipt) state.history.push(userMessage(action.input))
      state.expanded = []
      state.rounds = 0
      state.denied = []
    } else if (action.kind === "resumeTask") {
      const call = state.inFlight
      if (call) {
        if (!state.operationId) return failure("中断的工具调用缺少操作标识，请停止任务并核实结果", 409)
        const outcome = await services.tools.checkOutcome(call.name, call.args, state.operationId, signal,
          executionScope(services, action.taskId, state.toolScope))
        if (!outcome.ok) return outcome
        if (outcome.data.status !== "completed") return failure("工具尚无已完成回执，请核实后再恢复或停止任务", 409)
        recordResult(services, state, call, outcome.data.result)
        setCheckpoint(state, { kind: "running" })
        const saved = await saveSession(services, state)
        if (!saved.ok) return saved
      }
    } else if (action.kind === "recoverSteering") {
      if (!state.active || state.pending || state.approval) return failure("会话没有待恢复的运行")
      this.services.origin = state.origin ?? this.services.origin
      const ready = await this.prepareNewInput(state, signal)
      if (!ready.ok) return ready
    } else if (action.kind === "retry") {
      const prepared = await prepareOperationRetry(services, state, action.retryId, action.requireNotCompleted, signal)
      if (!prepared.ok) return prepared
    } else if (action.kind === "answer") {
      if (state.pending?.callId !== action.callId) return failure("没有对应的待答问题")
      const result = validateAnswers(state.pending, action.answers)
      if (!result.ok) return result
      this.services.origin = state.origin ?? this.services.origin
      state.origin = this.services.origin
      state.history.push({ role: "tool", callId: action.callId, result })
      setCheckpoint(state, { kind: "running" })
      const answered = await saveSession(this.services, state)
      if (!answered.ok) return answered
      emitRuntimeEvent(this.services, {
        type: "tool_result", sessionId, callId: action.callId, detail: "ask_user", code: result.code
      })
    } else {
      if (!sessions.ownership) return failure("此存储未提供授权领取机制")
      const pending = state.approval
      if (!pending || pending.approvalId !== action.approvalId) return failure("授权已失效或已处理")
      this.services.origin = state.origin ?? this.services.origin
      state.taskId ??= crypto.randomUUID()
      this.services.startedTask = state.taskId
      const decided = await decideApproval(this.services, state, pending, action.approved, signal)
      if (!decided.ok) return decided
      if (state.approval) return success({ status: "waiting_approval", pending: state.approval })
    }
    if (expected) {
      const { providerId, modelId, routeKey } = expected
      state.expectedModel = { providerId, modelId, ...(routeKey !== undefined && { routeKey }) }
    } else if (action.kind === "retry") delete state.expectedModel
    state.origin = this.services.origin
    setCheckpoint(state, { kind: "running" })
    state.taskId ??= crypto.randomUUID()
    if (action.kind === "input" && action.receipt) {
      const receipt = action.receipt
      const claimed = await sessions.inputQueue!.updatePending(sessionId, receipt, async entry => {
        if ((entry.mode ?? "execute") !== services.mode) return failure("排队消息的模式已变更", 409)
        state.history.push(userMessage(queuedInput(entry)))
        state.consumedInputIds = [...(state.consumedInputIds ?? []), receipt]
        const saved = await saveSession(services, state)
        return saved.ok ? success(null) : saved
      })
      if (!claimed.ok) return claimed
      if (!claimed.data) return inputWithdrawn
      state.consumedInputIds = state.consumedInputIds?.filter(inputId => inputId !== receipt)
    }
    this.services.startedTask = state.taskId
    return this.loop(state, signal, initialModel)
  }

  private async loop(state: Session, signal: AbortSignal, initialModel?: ModelBinding): Promise<Result<Outcome>> {
    const { tools, maxModelRequests } = this.options
    while (true) {
      signal.throwIfAborted()
      const services = this.services
      const batch = await runToolBatch(services, state, signal)
      if (!batch.ok) return batch
      if (batch.data) return success(batch.data)
      if (state.rounds >= maxModelRequests) return failure("达到配置的模型请求上限")
      const visible = [...listBuiltinSpecs(this.options), ...tools.visible(state.expanded)]
      const bound = initialModel ? success(initialModel) : await selectModel(this.options, signal, state.expectedModel)
      initialModel = undefined
      if (!bound.ok) return bound
      const selection = bound.data
      const route = bindingRoute(selection)
      const modelWait = new AbortController()
      this.modelWait = modelWait
      const roundSignal = AbortSignal.any([signal, modelWait.signal])
      let round: Awaited<ReturnType<typeof runModelRound>>
      try {
        const incoming = await applySteering(this.services, state, route, selection.capabilities)
        if (!incoming.ok) return incoming
        if (!selection.capabilities.tools) emitRuntime(services, "model_capabilities", "当前模型支持对话，工具调用不可用")
        const request = await waitWithSignal(signal, () => modelContext(this.options, state, visible, selection, signal))
        if (!request.ok) return request
        round = await runModelRound(services, state, selection, request.data, state.expectedModel ?? this.options.expectedModel, roundSignal)
      } catch (error) {
        if (modelWait.signal.aborted && !signal.aborted) continue
        throw error
      } finally { this.modelWait = undefined }
      if (!round.ok) return round
      if (!round.data) continue
      const finish = async () => {
        setCheckpoint(state, { kind: "idle" })
        return saveSession(this.services, state)
      }
      const inputQueue = this.options.sessions.inputQueue
      const completed = inputQueue ? await inputQueue.finish(this.options.sessionId, state.taskId, finish, route) : await finish()
      if (!completed.ok) return completed
      if (completed.data === false) continue
      emitRuntime(services, round.data.status === "truncated" ? "output_truncated" : "done", round.data.text)
      if (round.data.status === "done" && state.taskId) this.options.onTaskComplete?.(state.taskId, round.data.text)
      return success(round.data)
    }
  }
}
