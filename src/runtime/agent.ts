import { waitWithSignal } from "../core/abort.js"
import { sameInputRoute, type InputRoute } from "../session/inbox.js"
import { alertFailure, describe, failure, success, type Result } from "../core/result.js"
import { emitSafely, type EventSink, type EventOrigin } from "../core/events.js"
import type { ToolCall, ModelBinding, ModelRequest, ToolSpec, Message } from "../model/adapter.js"
import { buildContext as defaultBuildContext, buildPagedContext, type ContextBuilder } from "../model/context.js"
import { insertSections, prepareSections, type ContextSections } from "../model/context-sections.js"
import { countRequest, outputReserve } from "../model/context-budget.js"
import { measureContextUsage, type ContextUsage } from "../model/context-usage.js"
import { publishContextUsage, releaseContextUsage } from "../session/context-usage.js"
import { getSessionContextUsage } from "../session/status.js"
import { forContinuationScope } from "../model/continuation.js"
import { isPagedSessionStore, type Session, type SessionStore } from "../session/store.js"
import type { SessionOwnership } from "../session/ownership.js"
import { toolScopeSchema, type OperationOutcome, type ToolScope } from "../tools/registry.js"
import type { Delegation } from "../orchestration/protocol.js"
import { validateAnswers, type Answer } from "../tools/questions.js"
import { parseModelReply } from "../model/reply.js"
import type { ScopedTools, ToolInfo } from "../tools/registry.js"
import { builtinToolCategory, type ToolCategory } from "../tools/categories.js"
import { callKey, decide as decideApproval, markOperation, reconcile, recordResult, waitForApproval } from "./approval.js"
import { handleAskUser } from "./ask-user.js"
import { appendInput, applySteering, drainQueuedInputs } from "./inbox-queue.js"
import { loadForUpdate, readRecent } from "./session-io.js"
import {
  emitContextReady,
  emitRuntime,
  emitRuntimeEvent,
  emitToolEvent,
  executionScope,
  persistInterruptionWithServices,
  saveWithServices,
  sessionIoOf,
  type RuntimeServices
} from "./services.js"
import { executeBuiltinOrHost, isBuiltinToolName, listBuiltinSpecs } from "./tool-builtins.js"
import type { Outcome } from "./types.js"

export type { Outcome } from "./types.js"
/** @deprecated Use InputRoute from session/inbox. */
export type ExpectedModel = InputRoute

interface CommonOptions {
  agentId?: string
  traceId?: string
  subTraceId?: string
  abortSignal?: AbortSignal
  allowAskUser?: boolean
  delegation?: Delegation
  buildContext?: ContextBuilder
  contextSections?: ContextSections
  /** Sample access before the first model request. Continuations reuse the persisted scope. */
  captureToolScope?: (signal: AbortSignal) => Promise<Result<ToolScope>>
  sessionId: string
  requireExisting?: boolean
  expectedModel?: InputRoute
  systemPrompt: string
  sessions: SessionStore
  tools: ScopedTools
  maxModelRequests: number
  events?: EventSink
}
export type RuntimeOptions = CommonOptions & (
  | { currentModel(): ModelBinding; resolveModel?: never }
  | { resolveModel(signal: AbortSignal): Promise<Result<ModelBinding>>; currentModel?: never }
)
type Action = { input: string; receipt?: string; expectedModel?: InputRoute } | { callId: string; answers: Answer[] }
  | { approvalId: string; approved: boolean }
  | { retryId: string; requireNotCompleted: boolean } | { recoverSteering: true }

const activeSessions = new WeakMap<SessionStore, Map<string, AbortController>>()

function bindingRoute(selection: ModelBinding): InputRoute {
  return { ...selection.model, ...(selection.routeKey !== undefined && { routeKey: selection.routeKey }) }
}

export class AgentRuntime {
  private current?: AbortController
  private wakeQueue = false
  private origin?: EventOrigin
  private startedTask?: string
  private inputReady?: Promise<void>
  private markInputReady?: () => void
  constructor(private options: RuntimeOptions) {
    if (options.expectedModel) this.options = { ...options, expectedModel: { ...options.expectedModel } }
  }

  private services(): RuntimeServices {
    return {
      sessionId: this.options.sessionId,
      sessions: this.options.sessions,
      tools: this.options.tools,
      events: this.options.events,
      allowAskUser: this.options.allowAskUser,
      delegation: this.options.delegation,
      origin: this.origin,
      startedTask: this.startedTask,
      onActiveCheckpoint: () => this.markInputReady?.(),
      wakeAfterOwner: () => this.wakeAfterOwner()
    }
  }

  /** Estimate a new user turn locally. Does not commit the draft or run a model, tool or summarizer. */
  async previewContextUsage(draft = "", abort?: AbortSignal): Promise<Result<ContextUsage>> {
    const { sessions, sessionId, requireExisting, abortSignal, buildContext, tools, systemPrompt } = this.options
    const signal = abort && abortSignal ? AbortSignal.any([abort, abortSignal]) : abort ?? abortSignal ?? new AbortController().signal
    try {
      signal.throwIfAborted()
      if (typeof draft !== "string") return failure("草稿须为文本", 400)
      if (requireExisting && !sessions.ownership) return failure("受管会话需要共享会话锁")
      if (buildContext && buildContext !== defaultBuildContext) return failure("自定义上下文构建器在运行时执行，请查看最近一次请求", 501)
      const loaded = await waitWithSignal(signal, () => isPagedSessionStore(sessions) && sessions.inspectRecent
        ? sessions.inspectRecent(sessionId) : this.readRecent())
      if (!loaded.ok) return loaded
      if (!loaded.data && requireExisting) return failure("会话已删除或不存在", 404)
      if (loaded.data?.active || loaded.data?.pending || loaded.data?.approval) return failure("当前会话有执行中的任务，请查看最近一次请求", 409)
      const selected = await this.selectModel(signal)
      if (!selected.ok) return selected
      const state: Session = loaded.data ?? { prompt: systemPrompt, history: [], expanded: [], remaining: [], pending: null, rounds: 0, active: false }
      const visible = [...this.builtins(), ...tools.visible([])]
      const projection = await waitWithSignal(signal, () => this.modelContext(state, visible, selected.data, signal, { draft }))
      if (!projection.ok) return projection
      const binding = selected.data
      const adapter = binding.supportsTools ? binding.adapter : undefined
      const scope = adapter?.continuationScope?.(projection.data.model)
      return measureContextUsage(this.finalModelRequest(projection.data, scope), binding.budget)
    } catch (error) { return failure(describe(error), signal.aborted ? 499 : 1) }
  }
  get sessionId() { return this.options.sessionId }
  getContextUsage() { return getSessionContextUsage(this.options.sessions, this.sessionId) }

  private readRecent(origin?: EventOrigin) {
    return readRecent(sessionIoOf(this.services(), this.options.requireExisting), origin)
  }

  private loadForUpdate(origin?: EventOrigin) {
    return loadForUpdate(sessionIoOf(this.services(), this.options.requireExisting), origin)
  }

  private builtins() {
    return listBuiltinSpecs(this.options)
  }

  listTools(category?: ToolCategory): ToolInfo[] {
    const controls = this.builtins().map(({ name, description }): ToolInfo =>
      ({ name, description, category: builtinToolCategory(name), source: { kind: "builtin" }, supportsApproval: false }))
    const installed = (this.options.tools.list?.(category) ?? []).map(tool => ({ ...tool, category: tool.category ?? "other" }))
    return [...controls, ...installed].filter(tool => category === undefined || tool.category === category)
  }

  async steer(text: string): Promise<Result<void>> {
    if (typeof text !== "string" || !text.trim()) return failure("补充输入需要非空文本")
    if (this.options.abortSignal?.aborted) return failure("执行已停止")
    await this.inputReady
    if (!this.options.sessions.inbox) return failure("会话仓库未配置输入收件箱")
    const loaded = await this.readRecent()
    if (!loaded.ok) return loaded
    if (!loaded.data?.active || !loaded.data.taskId) return failure("没有可补充的执行")
    const taskId = loaded.data.taskId
    return appendInput(this.services(), text, taskId, this.options.expectedModel, this.options.abortSignal,
      (signal, stored) => this.selectModel(signal, stored),
      async () => {
        const current = await this.readRecent()
        if (!current.ok) return current
        if (this.options.abortSignal?.aborted) return failure("执行已停止")
        return current.data?.active && current.data.taskId === taskId ? success(undefined) : failure("该执行已结束")
      })
  }

  async queue(text: string): Promise<Result<void>> {
    if (typeof text !== "string" || !text.trim()) return failure("排队输入需要非空文本")
    if (!this.options.sessions.inbox) return failure("会话仓库未配置输入收件箱")
    const { abortSignal } = this.options
    if (abortSignal?.aborted) return failure("执行已停止")
    const queued = await appendInput(this.services(), text, null, this.options.expectedModel, abortSignal,
      (signal, stored) => this.selectModel(signal, stored),
      async () => {
        if (abortSignal?.aborted) return failure("执行已停止")
        if (this.options.requireExisting) {
          const existing = await this.readRecent()
          if (!existing.ok) return existing
        }
        return success(undefined)
      })
    if (queued.ok) {
      if (this.current) this.wakeQueue = true
      else {
        const loaded = await this.readRecent()
        if (!loaded.ok) return loaded
        if (loaded.data?.active) {
          if (!loaded.data.pending && !loaded.data.approval) this.wakeAfterOwner()
          return queued
        }
        const started = await this.runQueued()
        if (!started.ok) return started
      }
    }
    return queued
  }

  async runQueued(): Promise<Result<void>> {
    if (this.current) return success(undefined)
    if (!this.options.sessions.inbox) return failure("会话仓库未配置输入收件箱")
    const controller = new AbortController()
    this.current = controller
    this.wakeQueue = false
    try {
      return await this.withController(controller, async () => {
        const signal = this.signalFor(controller)
        return drainQueuedInputs({
          services: this.services(),
          loadForUpdate: () => this.loadForUpdate(),
          executeAction: (action, actionSignal) => this.executeAction(action, actionSignal),
          emitErrorOrStopped: (aborted, msg) => emitRuntime(this.services(), aborted ? "stopped" : "error", msg)
        }, signal)
      })
    } catch (error) { return failure(describe(error)) }
    finally {
      this.current = undefined
      this.origin = undefined
      if ((this.wakeQueue || controller.signal.aborted) && !this.options.abortSignal?.aborted) await this.runQueued()
    }
  }

  private signalFor(controller: AbortController) {
    return this.options.abortSignal ? AbortSignal.any([controller.signal, this.options.abortSignal]) : controller.signal
  }

  private wakeAfterOwner() {
    const { sessions, sessionId } = this.options
    if (!this.current && !activeSessions.get(sessions)?.has(sessionId)) {
      void this.runQueued().then(result => {
        if (!result.ok) emitRuntime(this.services(), "error", result.msg)
      })
    }
  }

  async stop(): Promise<Result<void>> {
    const { sessions, sessionId } = this.options
    const active = activeSessions.get(sessions)?.get(sessionId) ?? this.current
    if (active) {
      active.abort()
      return success(undefined)
    }
    try {
      const result = await this.exclusive(async () => {
        const loaded = await this.loadForUpdate()
        if (!loaded.ok) return loaded
        if (!loaded.data?.active) return success(undefined)
        const state = loaded.data
        const saved = await persistInterruptionWithServices(this.services(), state)
        if (saved.ok) {
          emitSafely(this.options.events, { type: "stopped", sessionId, detail: "执行已停止" }, state.origin)
        }
        return saved
      })
      if (result.ok && sessions.inbox && !this.options.abortSignal?.aborted) return this.runQueued()
      return result
    } catch (error) { return failure(describe(error)) }
  }

  run(input: string) { return this.start({ input }) }
  resume(callId: string, answers: Answer[]) { return this.start({ callId, answers }) }
  approve(approvalId: string) { return this.start({ approvalId, approved: true }) }
  deny(approvalId: string) { return this.start({ approvalId, approved: false }) }
  retryOperation(operationId: string, options?: { requireNotCompleted?: boolean }) {
    return this.start({ retryId: operationId, requireNotCompleted: options?.requireNotCompleted === true })
  }

  async checkOperation(operationId: string): Promise<Result<OperationOutcome>> {
    if (this.current) return failure("当前会话正在运行")
    return this.exclusive(async () => {
      const loaded = await this.loadForUpdate()
      if (!loaded.ok) return loaded
      const state = loaded.data
      if (!state) return failure("会话不存在")
      if (state.inFlight && state.operationId === operationId) {
        const closed = await persistInterruptionWithServices(this.services(), state)
        if (!closed.ok) return closed
      }
      return reconcile(this.services(), state, operationId, this.options.abortSignal ?? new AbortController().signal)
    })
  }

  async send(text: string): Promise<Result<Outcome | { status: "steered" }>> {
    if (typeof text !== "string" || !text.trim()) return failure("输入需要非空文本")
    const { sessions, sessionId } = this.options
    const loaded = await this.readRecent()
    if (!loaded.ok) return loaded
    if (this.current || loaded.data?.active) {
      const snapshot = loaded.data
      if (!this.current && snapshot?.active && !snapshot.pending && !snapshot.approval &&
          !activeSessions.get(sessions)?.has(sessionId)) {
        const owner = sessions.ownership
        if (owner?.tryRunExclusive) {
          const idle = await owner.tryRunExclusive(sessionId, async () => {
            const latest = await this.readRecent()
            if (!latest.ok) return latest
            return success(!latest.data?.pending && !latest.data?.approval)
          })
          if (idle && !idle.ok) return idle
          if (idle?.data) return this.run(text)
        } else if (!owner) {
          return failure("恢复中断的执行需要共享会话锁")
        } else if (!snapshot.taskId) {
          return this.run(text)
        }
      }
      const steered = await this.steer(text)
      if (steered.ok && !snapshot?.pending && !snapshot?.approval) this.wakeAfterOwner()
      return steered.ok ? success({ status: "steered" }) : steered
    }
    return this.run(text)
  }

  private exclusive<T>(work: () => Promise<Result<T>>): Promise<Result<T>> {
    const owner: SessionOwnership | undefined = this.options.sessions.ownership
    return owner ? owner.runExclusive(this.options.sessionId, work) : work()
  }

  private withController<T>(controller: AbortController, work: () => Promise<Result<T>>): Promise<Result<T>> {
    const { sessions, sessionId } = this.options
    return this.exclusive(async () => {
      let active = activeSessions.get(sessions)
      if (!active) { active = new Map(); activeSessions.set(sessions, active) }
      if (active.has(sessionId)) return alertFailure("当前会话正在运行")
      active.set(sessionId, controller)
      try { return await work() }
      finally {
        active.delete(sessionId)
        releaseContextUsage(sessions, sessionId)
      }
    })
  }

  private async prepareNewInput(state: Session, signal: AbortSignal) {
    const services = this.services()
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

  private async start(action: Action): Promise<Result<Outcome>> {
    if (this.current) return failure("当前会话正在运行")
    const controller = new AbortController()
    const signal = this.signalFor(controller)
    this.current = controller
    this.inputReady = new Promise<void>(resolve => { this.markInputReady = resolve })
    try {
      const result = await this.withController(controller, () => this.executeAction(action, signal))
      if (!result.ok) emitRuntime(this.services(), signal.aborted ? "stopped" : "error", result.msg)
      return result
    } catch (error) {
      const message = signal.aborted ? "执行已停止" : describe(error)
      emitRuntime(this.services(), signal.aborted ? "stopped" : "error", message)
      return failure(message)
    } finally {
      this.markInputReady?.()
      this.inputReady = undefined
      this.markInputReady = undefined
      this.current = undefined
      this.origin = undefined
      if (!this.options.abortSignal?.aborted && this.options.sessions.inbox) await this.runQueued()
    }
  }

  private async executeAction(action: Action, signal: AbortSignal): Promise<Result<Outcome>> {
    this.startedTask = undefined
    let result: Result<Outcome>
    try { result = await this.advance(action, signal) }
    catch (error) { result = failure(signal.aborted ? "执行已停止" : describe(error)) }
    if (result.ok || !this.startedTask) return result
    const loaded = await this.loadForUpdate()
    if (!loaded.ok) return loaded
    const state = loaded.data
    if (state?.active && state.taskId === this.startedTask && !state.pending && !state.approval) {
      const saved = await persistInterruptionWithServices(this.services(), state)
      if (!saved.ok) return saved
    }
    return result
  }

  private async advance(action: Action, signal: AbortSignal): Promise<Result<Outcome>> {
    const { sessions, sessionId, systemPrompt, maxModelRequests } = this.options
    signal.throwIfAborted()
    if (!Number.isSafeInteger(maxModelRequests) || maxModelRequests < 1) return failure("模型请求预算无效")
    this.origin = { agentId: this.options.agentId ?? sessionId, traceId: this.options.traceId ?? crypto.randomUUID(),
      ...(this.options.subTraceId && { subTraceId: this.options.subTraceId }) }
    const services = this.services()
    const loaded = await this.loadForUpdate("input" in action ? this.origin : undefined)
    if (!loaded.ok) return loaded
    const state: Session = loaded.data ?? {
      prompt: systemPrompt, history: [], expanded: [], pending: null, remaining: [], rounds: 0, active: false,
      ...(isPagedSessionStore(sessions) && { historyOffset: 0 })
    }
    let initialModel: ModelBinding | undefined
    const requested = "input" in action ? action.expectedModel : "retryId" in action ? undefined : state.expectedModel
    const displayed = this.options.expectedModel
    const expected = requested && (!displayed || !sameInputRoute(displayed, requested)) ? requested : displayed ?? requested
    if (expected && !("approved" in action && !action.approved)) {
      const checked = await this.selectModel(signal, requested)
      if (!checked.ok) return checked
      initialModel = checked.data
    }
    if ("input" in action) {
      if (state.pending || state.approval) return failure("请处理当前待办或停止执行")
      if (typeof action.input !== "string" || !action.input.trim()) return failure("输入需要非空文本")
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
      state.taskId = crypto.randomUUID()
      delete state.expectedModel
      if (action.receipt) state.consumedInputIds = [...(state.consumedInputIds ?? []), action.receipt]
      state.history.push({ role: "user", content: action.input })
      state.expanded = []
      state.rounds = 0
      state.denied = []
    } else if ("recoverSteering" in action) {
      if (!state.active || state.pending || state.approval) return failure("会话没有待恢复的运行")
      this.origin = state.origin ?? this.origin
      const ready = await this.prepareNewInput(state, signal)
      if (!ready.ok) return ready
    } else if ("retryId" in action) {
      if (state.active) return failure("请先结束当前执行再重试")
      const op = state.pendingOperations?.find(item => item.operationId === action.retryId)
      if (!op) return failure("没有对应的待核实操作")
      if (op.retryOperationId) return failure("该操作已派发重试，请核实原操作及重试结果")
      if (action.requireNotCompleted) {
        const verified = await reconcile(services, state, op.operationId, signal)
        if (!verified.ok) return verified
        if (verified.data.status !== "not_completed") return failure("未确认原操作未完成，请重新核实", 409)
        state.pendingOperations = state.pendingOperations!.filter(item => item !== op)
      }
      const call = { ...op.call, id: crypto.randomUUID() }
      state.history.push({ role: "user", content: "我确认重新执行该工具调用：" + call.name },
        { role: "assistant", content: "", calls: [call] })
      op.retryCallId = call.id
      if (op.toolScope) state.toolScope = op.toolScope
      else delete state.toolScope
      state.remaining = [call]
      state.expanded = [call.name]
      state.rounds = 0
      state.denied = []
      state.taskId = crypto.randomUUID()
      state.active = true
      state.origin = this.origin
      const saved = await saveWithServices(services, state)
      if (!saved.ok) return saved
    } else if ("callId" in action) {
      if (state.pending?.callId !== action.callId) return failure("没有对应的待答问题")
      const result = validateAnswers(state.pending, action.answers)
      if (!result.ok) return result
      this.origin = state.origin ?? this.origin
      state.origin = this.origin
      state.history.push({ role: "tool", callId: action.callId, result })
      state.pending = null
      const answered = await saveWithServices(this.services(), state)
      if (!answered.ok) return answered
      emitRuntimeEvent(this.services(), {
        type: "tool_result", sessionId, callId: action.callId, detail: "ask_user", code: result.code
      })
    } else {
      if (!sessions.ownership) return failure("此存储未提供授权领取机制")
      const pending = state.approval
      if (!pending || pending.approvalId !== action.approvalId) return failure("授权已失效或已处理")
      this.origin = state.origin ?? this.origin
      state.taskId ??= crypto.randomUUID()
      this.startedTask = state.taskId
      const decided = await decideApproval(this.services(), state, pending, action.approved, signal)
      if (!decided.ok) return decided
      if (state.approval) return success({ status: "waiting_approval", pending: state.approval })
    }
    if (expected) {
      const { providerId, modelName, routeKey } = expected
      state.expectedModel = { providerId, modelName, ...(routeKey !== undefined && { routeKey }) }
    } else if ("retryId" in action) delete state.expectedModel
    state.origin = this.origin
    state.active = true
    state.taskId ??= crypto.randomUUID()
    this.startedTask = state.taskId
    return this.loop(state, signal, initialModel)
  }

  private async selectModel(signal: AbortSignal, stored?: InputRoute): Promise<Result<ModelBinding>> {
    const options = this.options
    const selected = options.resolveModel
      ? await waitWithSignal(signal, () => options.resolveModel(signal))
      : success(options.currentModel())
    if (!selected.ok) return selected
    const route = bindingRoute(selected.data)
    if (!sameInputRoute(route, options.expectedModel) || !sameInputRoute(route, stored))
      return alertFailure("会话使用的模型或服务地址已变更，请核对后重新发送", 409)
    return selected
  }

  private async loop(state: Session, signal: AbortSignal, initialModel?: ModelBinding): Promise<Result<Outcome>> {
    const { tools, maxModelRequests } = this.options
    while (true) {
      signal.throwIfAborted()
      const services = this.services()
      while (state.remaining.length) {
        const call = state.remaining.shift()!
        emitToolEvent(services, "tool_call", call, call.name)
        let result: Result<unknown>
        if (call.name === "ask_user") {
          const handled = await handleAskUser(services, state, call, signal)
          if (!handled.ok) return handled
          if (handled.data.status === "waiting") return success(handled.data.outcome)
          result = handled.data.result
        } else if (state.denied?.includes(callKey(call))) {
          result = failure("用户已拒绝相同操作")
        } else if (tools.permission(call.name) === "ask") {
          if (!this.options.sessions.ownership) return failure("此存储未提供授权领取机制")
          const preview = await tools.prepare(call.name, call.args, state.expanded, signal, undefined,
            executionScope(services, state.taskId!, state.toolScope))
          if (preview.ok) {
            const waiting = await waitForApproval(services, state, call, preview.data)
            return waiting.ok ? success({ status: "waiting_approval", pending: waiting.data }) : waiting
          }
          result = preview
        } else if (!isBuiltinToolName(call.name) && tools.permission(call.name) === "deny") {
          result = failure("工具未开放")
        } else {
          const marked = await markOperation(services, state, call)
          if (!marked.ok) return marked
          result = await executeBuiltinOrHost(services, call, state, signal)
          state.inFlight = null
          delete state.operationId
        }
        recordResult(services, state, call, result)
        signal.throwIfAborted()
      }
      const saved = await saveWithServices(services, state)
      if (!saved.ok) return saved
      if (state.rounds >= maxModelRequests) return failure("达到配置的模型请求上限")
      const visible = [...this.builtins(), ...tools.visible(state.expanded)]
      const bound = initialModel ? success(initialModel) : await this.selectModel(signal, state.expectedModel)
      initialModel = undefined
      if (!bound.ok) return bound
      const selection = bound.data
      const route = bindingRoute(selection)
      const incoming = await applySteering(this.services(), state, route)
      if (!incoming.ok) return incoming
      if (!selection.supportsTools) emitRuntime(services, "model_capabilities", "当前模型支持对话，工具调用不可用")
      const model = selection.adapter
      const request = await waitWithSignal(signal, () => this.modelContext(state, visible, selection, signal))
      if (!request.ok) return request
      signal.throwIfAborted()
      const allowsToolReply = selection.supportsTools && request.data.tools.length > 0
      const expected = state.expectedModel ?? this.options.expectedModel
      if (expected && (request.data.model?.providerId !== expected.providerId ||
        request.data.model?.modelName !== expected.modelName))
        return failure("请求模型与已确认的会话模型不一致", 409)
      const scope = selection.supportsTools ? model.continuationScope?.(request.data.model) : undefined
      const modelRequest = this.finalModelRequest(request.data, scope)
      let streaming = true
      let streamedText = ""
      const rawReply = await waitWithSignal(signal, () => {
        const measured = measureContextUsage(modelRequest, selection.budget)
        const identity = modelRequest.model
        const snapshot = measured.ok ? { usage: measured.data, measuredAt: Date.now(),
          ...(identity && { providerId: identity.providerId, modelName: identity.modelName }) } : null
        emitContextReady(services,
          `第 ${state.rounds + 1} 轮，发送 ${modelRequest.messages.length} 条消息和 ${modelRequest.tools.length} 个工具定义`,
          structuredClone(snapshot))
        emitRuntime(services, "model_start", "")
        signal.throwIfAborted()
        publishContextUsage(this.options.sessions, this.sessionId, snapshot)
        return model.generate(modelRequest, signal, text => {
          if (streaming && !signal.aborted) {
            streamedText += text
            emitRuntime(services, "model_delta", text)
          }
        })
      }).finally(() => { streaming = false })
      signal.throwIfAborted()
      const reply = parseModelReply(rawReply, "LLMAdapter.generate")
      if (!reply.ok) return reply
      emitRuntime(services, "model_end", "")
      const truncated = reply.data.stopReason === "length"
      const content = truncated && !reply.data.content ? streamedText : reply.data.content
      if (truncated && !content.trim()) return failure("模型达到输出上限，尚未返回可显示的正文")
      state.rounds++
      let calls = truncated ? [] : reply.data.calls ?? []
      if (!calls.length && !content.trim()) return failure("模型没有返回正文或工具调用")
      if (calls.length && !allowsToolReply) return failure("当前模型不支持工具调用")
      if (new Set(calls.map(call => call.id)).size !== calls.length) return failure("模型返回了重复调用 ID")
      if (calls.length) {
        const used = new Set(this.options.sessions.archivedCallIds?.(state))
        for (const row of state.history) if (row.role === "assistant") {
          for (const call of row.calls ?? []) used.add(call.id)
        }
        calls = calls.map(call => used.has(call.id) ? { ...call, id: crypto.randomUUID() } : call)
      }
      const continuation = reply.data.continuation
      state.history.push({ role: "assistant", content, ...(calls.length && { calls }),
        ...(truncated && { stopReason: "length" as const }),
        ...(calls.length && continuation && continuation.scope === scope && { continuation }) })
      if (calls.length) {
        state.remaining = [...calls]
        continue
      }
      const finish = async () => {
        state.active = false
        state.expanded = []
        return saveWithServices(this.services(), state)
      }
      const inbox = this.options.sessions.inbox
      const completed = inbox ? await inbox.finish(this.options.sessionId, state.taskId, finish, route) : await finish()
      if (!completed.ok) return completed
      if (completed.data === false) continue
      emitRuntime(services, truncated ? "output_truncated" : "done", content)
      return success({ status: truncated ? "truncated" : "done", text: content })
    }
  }

  private finalModelRequest(request: ModelRequest, scope?: string): ModelRequest {
    return { ...request, ...(request.model && { model: { ...request.model } }),
      messages: request.messages.map(message => forContinuationScope(message, scope)) }
  }

  private async modelContext(state: Session, tools: ToolSpec[], selection: ModelBinding, signal: AbortSignal, preview?: { draft: string }) {
    const { sessions, sessionId, buildContext, contextSections } = this.options
    const materials = typeof contextSections === "function"
      ? await contextSections({ sessionId, taskId: preview ? undefined : state.taskId, signal, mode: preview ? "preview" : "request" })
      : contextSections ?? []
    signal.throwIfAborted()
    const draft: Message[] = preview?.draft ? [{ role: "user", content: preview.draft }] : []
    const view = preview ? { history: [...state.history, ...draft], historyOffset: state.historyOffset } : state
    const prepend = async (pages?: number) => {
      const page = await sessions.prependHistory?.(sessionId, state, pages) ?? failure("会话仓库未提供历史分页")
      if (page.ok && preview) {
        view.history = [...state.history, ...draft]
        view.historyOffset = state.historyOffset
      }
      return page
    }
    if (!buildContext || buildContext === defaultBuildContext) return buildPagedContext(state.prompt, view, tools, selection, signal, prepend, materials)
    while (state.historyOffset) {
      signal.throwIfAborted()
      const before = state.historyOffset
      const page = await prepend(Infinity)
      if (!page.ok) return page
      if ((state.historyOffset ?? 0) >= before) return failure("会话历史分页游标未前移")
    }
    const scope = selection.supportsTools && selection.adapter.continuationScope?.(selection.model)
    const history = state.history.map(row => forContinuationScope(row, scope || undefined))
    if (!materials.length) return buildContext(state.prompt, structuredClone(history), tools, selection, signal)
    const { pinned, references } = prepareSections(materials)
    const budget = selection.budget
    const wrapped = { ...budget, count: (request: ModelRequest) => budget.count(insertSections(request, pinned)) }
    const composed = await buildContext(state.prompt, structuredClone(history), tools, { ...selection, budget: wrapped }, signal)
    if (!composed.ok) return composed
    const reserve = outputReserve(budget, composed.data.model)
    if (!reserve.ok) return reserve
    const fits = (request: ModelRequest) => countRequest(budget, request) <= budget.window - reserve.data
    let result = insertSections(composed.data, pinned)
    if (!fits(result)) return failure("自定义上下文与任务指导超出模型窗口")
    const admitted = [...pinned]
    for (const reference of references) {
      const candidate = insertSections(composed.data, [...admitted, reference])
      if (fits(candidate)) { admitted.push(reference); result = candidate }
    }
    return success(result)
  }
}
