import { z } from "zod"
import { waitWithSignal } from "../core/abort.js"
import type { ProviderSelection } from "../config/providers.js"
import { sameInputRoute, type InboxInput } from "../session/inbox.js"
import { describe, failure, success, type Result } from "../core/result.js"
import { emitSafely, type EventSink, type EventOrigin } from "../core/events.js"
import type { LLMAdapter, ToolCall, ModelBinding, ModelRequest, ToolSpec, Message } from "../model/adapter.js"
import { buildContext as defaultBuildContext, buildPagedContext, type Budget, type ContextBuilder } from "../model/context.js"
import { insertSections, prepareSections, type ContextSections } from "../model/context-sections.js"
import { countRequest, outputReserve } from "../model/context-budget.js"
import { measureContextUsage, type ContextUsage } from "../model/context-usage.js"
import { liveContextUsage, publishContextUsage, releaseContextUsage } from "../session/context-usage.js"
import { getSessionContextUsage } from "../session/status.js"
import { forContinuationScope } from "../model/continuation.js"
import type { Session, SessionStore, Pending, PendingApproval } from "../session/store.js"
import type { SessionOwnership } from "../session/ownership.js"
import { toolScopeSchema, type ExecutionScope, type OperationOutcome, type ToolScope } from "../tools/registry.js"
import { spawnSchema, spawnToolSchema, type AgentReport, type Delegation, type SpawnRequest } from "../orchestration/protocol.js"
import { answersSchema, askSchema, validateAnswers, type Answer } from "../tools/questions.js"
import { parseModelReply } from "../model/reply.js"
import { STALE_APPROVAL, type ScopedTools, type ToolInfo, type ToolPreview } from "../tools/registry.js"
import { createToolResultParser } from "../tools/results.js"
import { builtinSpecs, expandToolSchema, searchToolsSchema } from "../tools/builtins.js"
import { builtinToolCategory, type ToolCategory } from "../tools/categories.js"

const parseReport = createToolResultParser(z.object({
  agentId: z.string(), sessionId: z.string(), subTraceId: z.string(), text: z.string()
}) satisfies z.ZodType<AgentReport>)
const parseAnswers = createToolResultParser(answersSchema)

async function invokeDelegation<T>(source: string, parse: (raw: unknown, source: string) => Result<T>,
  invoke: () => Promise<Result<T>>): Promise<Result<T>> {
  try { return parse(await invoke(), source) }
  catch (error) { return failure(source + " 委派调用失败：" + describe(error)) }
}

export type ExpectedModel = ProviderSelection & { readonly routeKey?: string }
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
  expectedModel?: ExpectedModel
  systemPrompt: string
  sessions: SessionStore
  tools: ScopedTools
  maxModelRequests: number
  events?: EventSink
}
export type RuntimeOptions = CommonOptions & (
  | { currentModel(): ModelBinding; resolveModel?: never; model?: never; budget?: never }
  | { resolveModel(signal: AbortSignal): Promise<Result<ModelBinding>>; currentModel?: never; model?: never; budget?: never }
  | { currentModel?: undefined; resolveModel?: never; model: LLMAdapter; budget: Budget }
)
export type Outcome = { status: "done"; text: string }
  | { status: "truncated"; text: string }
  | { status: "waiting_user_reply"; pending: Pending }
  | { status: "waiting_approval"; pending: PendingApproval }
type Action = { input: string; receipt?: string; expectedModel?: ExpectedModel } | { callId: string; answers: Answer[] } | { approvalId: string; approved: boolean }
  | { retryId: string; requireNotCompleted: boolean } | { recoverSteering: true }
// One host may re-open its UI while a request is in flight on another controller.
const activeSessions = new WeakMap<SessionStore, Map<string, AbortController>>()

function bindingRoute(selection: ModelBinding | Budget): ExpectedModel | undefined {
  return "model" in selection ? { ...selection.model, routeKey: selection.routeKey } : undefined
}

type PagedStore = Required<Pick<SessionStore, "loadRecent" | "saveRecent" | "prependHistory" | "archivedCallIds">>
function supportsPagedHistory(store: SessionStore): store is SessionStore & PagedStore {
  return !!(store.loadRecent && store.saveRecent && store.prependHistory && store.archivedCallIds)
}

function callKey(call: ToolCall) {
  return JSON.stringify([call.name, call.args], (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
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
  /** Estimate a new user turn locally. Does not commit the draft or run a model, tool or summarizer. */
  async previewContextUsage(draft = "", abort?: AbortSignal): Promise<Result<ContextUsage>> {
    const { sessions, sessionId, requireExisting, abortSignal, buildContext, tools, systemPrompt } = this.options
    const signal = abort && abortSignal ? AbortSignal.any([abort, abortSignal]) : abort ?? abortSignal ?? new AbortController().signal
    try {
      signal.throwIfAborted()
      if (typeof draft !== "string") return failure("草稿须为文本", 400)
      if (requireExisting && !sessions.ownership) return failure("受管会话需要共享会话锁")
      if (buildContext && buildContext !== defaultBuildContext) return failure("自定义上下文构建器在运行时执行，请查看最近一次请求", 501)
      const loaded = await waitWithSignal(signal, () => supportsPagedHistory(sessions) && sessions.inspectRecent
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
      const adapter = "adapter" in binding ? binding.supportsTools && binding.adapter : this.options.model
      const scope = adapter ? adapter.continuationScope?.(projection.data.model) : undefined
      const request = this.finalModelRequest(projection.data, scope)
      const budget = "adapter" in selected.data ? selected.data.budget : selected.data
      return measureContextUsage(request, budget)
    } catch (error) { return failure(describe(error), signal.aborted ? 499 : 1) }
  }
  get sessionId() { return this.options.sessionId }
  getContextUsage() { return getSessionContextUsage(this.options.sessions, this.sessionId) }

  private async readRecent(origin?: EventOrigin) {
    const { sessions, sessionId } = this.options
    if (this.options.requireExisting && !sessions.ownership) return failure("受管会话需要共享会话锁")
    const loaded = await (supportsPagedHistory(sessions) ? sessions.loadRecent(sessionId, origin) : sessions.load(sessionId, origin))
    return loaded.ok && !loaded.data && this.options.requireExisting ? failure("会话已删除或不存在", 404) : loaded
  }

  private async loadForUpdate(origin?: EventOrigin) {
    const loaded = await this.readRecent(origin)
    if (!loaded.ok) return loaded
    const state = loaded.data
    // Reconciliation edits an existing tool result at an absolute history index.
    if (state?.historyOffset !== undefined && (state.inFlight || state.pendingOperations?.length)) {
      return this.options.sessions.load(this.sessionId, origin)
    }
    return loaded
  }

  private builtins() {
    const { allowAskUser, delegation } = this.options
    return builtinSpecs.flatMap(tool => {
      if (tool.name === "ask_user" && allowAskUser === false) return []
      if (tool.name === "spawn_agent") return delegation?.spawn && delegation.roles.length
        ? [{ ...tool, description: tool.description + " Roles: " + delegation.roles.join(", ") }] : []
      return [tool]
    }).map(tool => structuredClone(tool))
  }

  /** Builtins and entries advertised by the host scope; listing never expands the model's tools. */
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
    const { sessions, sessionId } = this.options
    if (!sessions.inbox) return failure("会话仓库未配置输入收件箱")
    const loaded = await this.readRecent()
    if (!loaded.ok) return loaded
    if (!loaded.data?.active || !loaded.data.taskId) return failure("没有可补充的执行")
    const taskId = loaded.data.taskId
    return this.appendInput(text, taskId, async () => {
      const current = await this.readRecent()
      if (!current.ok) return current
      if (this.options.abortSignal?.aborted) return failure("执行已停止")
      return current.data?.active && current.data.taskId === taskId ? success(undefined) : failure("该执行已结束")
    })
  }

  private async appendInput(text: string, taskId: string | null, validate: () => Promise<Result<void>>) {
    const { expectedModel, sessions, sessionId, abortSignal } = this.options
    const inbox = sessions.inbox!
    if (!expectedModel) return inbox.append(sessionId, text, taskId, validate)
    if (!inbox.appendRouted || !inbox.defer) return failure("收件箱不支持绑定模型的输入")
    try {
      const route = await this.selectModel(abortSignal ?? new AbortController().signal, expectedModel)
      if (!route.ok) return route
      return await inbox.appendRouted(sessionId, text, taskId, expectedModel, validate)
    } catch (error) { return failure(describe(error)) }
  }

  async queue(text: string): Promise<Result<void>> {
    if (typeof text !== "string" || !text.trim()) return failure("排队输入需要非空文本")
    const { sessions, sessionId } = this.options
    if (!sessions.inbox) return failure("会话仓库未配置输入收件箱")
    const { abortSignal } = this.options
    if (abortSignal?.aborted) return failure("执行已停止")
    const queued = await this.appendInput(text, null, async () => {
      if (abortSignal?.aborted) return failure("执行已停止")
      if (this.options.requireExisting) {
        // The inbox lock also protects deletion, so a stale handle cannot leave an orphaned receipt.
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

  /** Hosts can also call this after restarting to dispatch a durably queued input. */
  async runQueued(): Promise<Result<void>> {
    if (this.current) return success(undefined)
    const { sessions, sessionId } = this.options
    if (!sessions.inbox) return failure("会话仓库未配置输入收件箱")
    const controller = new AbortController()
    this.current = controller
    this.wakeQueue = false
    try {
      return await this.withController(controller, async () => {
        const signal = this.signalFor(controller)
        let firstFailure: Result<void> | undefined
        let failedReceipt: string | undefined
        while (!signal.aborted) {
          const loaded = await this.loadForUpdate()
          if (!loaded.ok) return loaded
          const state = loaded.data
          // A failed task must reach a durable idle checkpoint before another task starts.
          if (state?.pending || state?.approval || (state?.active && firstFailure)) return firstFailure ?? success(undefined)
          const items = await sessions.inbox!.read(sessionId)
          if (!items.ok) return items
          const stranded = items.data.filter(item => item.expectedModel && item.taskId !== null &&
            (!state?.active || item.taskId !== state.taskId) && !state?.consumedInputIds?.includes(item.id))
          if (stranded.length && sessions.inbox!.defer) {
            const kept = await sessions.inbox!.defer(sessionId, stranded.map(item => item.id))
            if (!kept.ok) return kept
            continue
          }
          // Holding the session lock proves no other writer is executing this snapshot.
          // Only a newly accepted user input can restart work after an interruption.
          if (state?.active) {
            if (!sessions.ownership) return failure("恢复中断的执行需要共享会话锁")
            const steering = items.data.some(item => item.taskId === state.taskId && !item.expectedModel && !state.consumedInputIds?.includes(item.id))
            if (steering) {
              const resumed = await this.executeAction({ recoverSteering: true }, signal)
              if (!resumed.ok) {
                this.event("error", resumed.msg)
                firstFailure = resumed
              } else if ("pending" in resumed.data) return success(undefined)
            } else {
              const closed = await this.persistInterruption(state)
              if (!closed.ok) return closed
              this.options.events?.emit({ type: "stopped", sessionId, detail: "上次执行已中断" }, state.origin)
            }
            continue
          }
          const next = items.data.find(item => item.taskId === null && !state?.consumedInputIds?.includes(item.id))
          // If the receipt was never committed, leave it in place for explicit recovery.
          if (!next || next.id === failedReceipt) return firstFailure ?? success(undefined)
          const result = await this.executeAction({ input: next.text, receipt: next.id, expectedModel: next.expectedModel }, signal)
          if (!result.ok) {
            this.event(signal.aborted ? "stopped" : "error", result.msg)
            firstFailure ??= result
            failedReceipt = next.id
          } else if ("pending" in result.data) return firstFailure ?? success(undefined)
        }
        return failure("执行已停止")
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

  // A live owner drains its inbox on completion. For a remote owner this wake waits for
  // the same cross-context lock and also covers process death after input was accepted.
  private wakeAfterOwner() {
    const { sessions, sessionId } = this.options
    if (!this.current && !activeSessions.get(sessions)?.has(sessionId)) {
      void this.runQueued().then(result => { if (!result.ok) this.event("error", result.msg) })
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
        const saved = await this.persistInterruption(state)
        if (saved.ok) this.options.events?.emit({ type: "stopped", sessionId, detail: "执行已停止" }, state.origin)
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

  /** Called explicitly after restart. Reconciliation only calls the tool's read-only checker. */
  async checkOperation(operationId: string): Promise<Result<OperationOutcome>> {
    if (this.current) return failure("当前会话正在运行")
    return this.exclusive(async () => {
      const loaded = await this.loadForUpdate()
      if (!loaded.ok) return loaded
      const state = loaded.data
      if (!state) return failure("会话不存在")
      if (state.inFlight && state.operationId === operationId) {
        const closed = await this.persistInterruption(state)
        if (!closed.ok) return closed
      }
      return this.reconcile(state, operationId, this.options.abortSignal ?? new AbortController().signal)
    })
  }

  private async reconcile(state: Session, operationId: string, signal: AbortSignal): Promise<Result<OperationOutcome>> {
    const op = state.pendingOperations?.find(item => item.operationId === operationId)
    if (!op) return failure("没有对应的待核实操作")
    const slot = state.history[op.historyIndex]
    if (slot?.role !== "tool" || slot.callId !== op.call.id) return failure("缺少对应的历史记录")
    const execution = op.executionId ? this.execution(op.executionId, op.toolScope) : undefined
    const checked = await this.options.tools.checkOutcome(op.call.name, op.call.args, operationId, signal, execution)
    if (checked.ok && checked.data.status === "completed") {
      const { result } = checked.data
      slot.result = result.ok && result.data === undefined ? success(null) : result
      state.pendingOperations = state.pendingOperations!.filter(item => item !== op)
      if (op.retryCallId && state.approval?.call.id === op.retryCallId) {
        // The first dispatch is now accounted for. Its retry preview can no longer authorize a second dispatch.
        const closed = await this.persistInterruption(state)
        if (!closed.ok) return closed
        this.options.events?.emit({ type: "stopped", sessionId: this.sessionId, detail: "原操作已完成，重试预览已取消" }, state.origin)
        if (this.options.sessions.inbox) this.wakeAfterOwner()
        return checked
      }
    } else if (checked.ok && checked.data.status === "not_completed") {
      slot.result = failure("已核实操作未完成，可显式重试")
    }
    const saved = await this.save(state)
    return saved.ok ? checked : saved
  }

  /** A normal host send steers an active task, including one waiting for an answer. */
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
          // Snapshots from before task IDs cannot receive task-scoped inbox inputs.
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
      if (active.has(sessionId)) return failure("当前会话正在运行")
      active.set(sessionId, controller)
      try { return await work() }
      finally {
        active.delete(sessionId)
        releaseContextUsage(sessions, sessionId)
      }
    })
  }

  private closeInterrupted(state: Session) {
    const skipped = failure("执行已停止，此调用未执行")
    if (state.pending) state.history.push({ role: "tool", callId: state.pending.callId, result: skipped })
    if (state.approval) state.history.push({ role: "tool", callId: state.approval.call.id, result: skipped })
    if (state.inFlight) {
      state.pendingOperations ??= []
      state.pendingOperations.push({ operationId: state.operationId ?? crypto.randomUUID(),
        ...(state.taskId && { executionId: state.taskId }),
        ...(state.toolScope && { toolScope: state.toolScope }),
        call: state.inFlight, historyIndex: (state.historyOffset ?? 0) + state.history.length })
      state.history.push({ role: "tool", callId: state.inFlight.id, result: failure("操作可能已执行，结果未知，请核实") })
      delete state.operationId
    }
    for (const call of state.remaining) state.history.push({ role: "tool", callId: call.id, result: skipped })
    state.inFlight = null
    state.approval = null
    state.pending = null
    state.remaining = []
    state.expanded = []
    state.active = false
  }

  private persistInterruption(state: Session) {
    this.closeInterrupted(state)
    const { sessions, sessionId } = this.options
    if (!sessions.inbox) return this.save(state)
    return sessions.inbox.interrupt(sessionId, state.taskId, async inputs => {
      const receipts = new Set(state.consumedInputIds ?? [])
      for (const item of inputs) {
        if (!receipts.has(item.id)) state.history.push({ role: "user", content: item.text, steer: true })
        receipts.add(item.id)
      }
      state.consumedInputIds = [...receipts]
      return this.save(state)
    })
  }

  private async prepareNewInput(state: Session, signal: AbortSignal) {
    if (state.active) {
      const closed = await this.persistInterruption(state)
      if (!closed.ok) return closed
    }
    for (const op of state.pendingOperations ?? []) {
      const check = await this.reconcile(state, op.operationId, signal)
      if (!check.ok) this.event("error", check.msg)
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
      if (!result.ok) this.event(signal.aborted ? "stopped" : "error", result.msg)
      return result
    } catch (error) {
      const message = signal.aborted ? "执行已停止" : describe(error)
      this.event(signal.aborted ? "stopped" : "error", message)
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
      const saved = await this.persistInterruption(state)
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
    const loaded = await this.loadForUpdate("input" in action ? this.origin : undefined)
    if (!loaded.ok) return loaded
    const state: Session = loaded.data ?? {
      prompt: systemPrompt, history: [], expanded: [], pending: null, remaining: [], rounds: 0, active: false,
      ...(supportsPagedHistory(sessions) && { historyOffset: 0 })
    }
    // Resolve the displayed route before committing input or dispatching a retried/approved tool.
    // The same binding is used for generation, even if settings change during request construction.
    let initialModel: ModelBinding | Budget | undefined
    const requested = "input" in action ? action.expectedModel : "retryId" in action ? undefined : state.expectedModel
    const displayed = this.options.expectedModel
    // Denial can close an approval even after a model change. Preserve the task's
    // original route so that the subsequent generation still has to match both.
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
        const verified = await this.reconcile(state, op.operationId, signal)
        if (!verified.ok) return verified
        if (verified.data.status !== "not_completed") return failure("未确认原操作未完成，请重新核实", 409)
        // The original attempt is accounted for. Track the new attempt independently from here.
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
      const saved = await this.save(state)
      if (!saved.ok) return saved
    } else if ("callId" in action) {
      if (state.pending?.callId !== action.callId) return failure("没有对应的待答问题")
      const result = validateAnswers(state.pending, action.answers)
      if (!result.ok) return result
      this.origin = state.origin ?? this.origin
      state.origin = this.origin
      state.history.push({ role: "tool", callId: action.callId, result })
      state.pending = null
      const answered = await this.save(state)
      if (!answered.ok) return answered
      this.options.events?.emit({ type: "tool_result", sessionId, callId: action.callId,
        detail: "ask_user", code: result.code }, this.origin)
    } else {
      if (!sessions.ownership) return failure("此存储未提供授权领取机制")
      const pending = state.approval
      if (!pending || pending.approvalId !== action.approvalId) return failure("授权已失效或已处理")
      this.origin = state.origin ?? this.origin
      state.taskId ??= crypto.randomUUID()
      this.startedTask = state.taskId
      const decided = await this.decide(state, pending, action.approved, signal)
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

  private async waitForApproval(state: Session, call: ToolCall, preview: ToolPreview): Promise<Result<PendingApproval>> {
    const pending = { approvalId: crypto.randomUUID(), call, ...preview }
    state.inFlight = null
    delete state.operationId
    state.approval = pending
    const saved = await this.save(state)
    if (!saved.ok) return saved
    this.event("waiting_approval", pending.approvalId)
    return success(structuredClone(pending))
  }

  private recordResult(state: Session, call: ToolCall, result: Result<unknown>) {
    const persisted = result.ok && result.data === undefined ? success(null) : result
    state.history.push({ role: "tool", callId: call.id, result: persisted })
    this.options.events?.emit({ type: "tool_result", sessionId: this.options.sessionId,
      callId: call.id, detail: call.name, code: result.code }, this.origin)
  }

  private markOperation(state: Session, call: ToolCall) {
    state.inFlight = call
    state.operationId = crypto.randomUUID()
    const original = state.pendingOperations?.find(op => op.retryCallId === call.id)
    if (original) original.retryOperationId = state.operationId
    return this.save(state)
  }

  private async decide(state: Session, pending: PendingApproval, approved: boolean, signal: AbortSignal): Promise<Result<void>> {
    const { tools } = this.options
    const { call } = pending
    let result: Result<unknown>
    if (!approved) {
      state.denied ??= []
      state.denied.push(callKey(call))
      result = failure("用户拒绝了本次操作")
    } else {
      const execution = this.execution(state.taskId!, state.toolScope)
      const preview = await tools.prepare(call.name, call.args, state.expanded, signal, pending.preconditionToken, execution)
      if (!preview.ok) {
        result = preview
      } else {
        if (preview.data.preconditionToken !== pending.preconditionToken || preview.data.preview !== pending.preview) {
          const renewed = await this.waitForApproval(state, call, preview.data)
          return renewed.ok ? success(undefined) : renewed
        }
        // Consume the approval durably before invoking the side effect.
        state.approval = null
        const claimed = await this.markOperation(state, call)
        if (!claimed.ok) return claimed
        signal.throwIfAborted()
        result = await tools.executeApproved(call.name, call.args, pending.preconditionToken, state.expanded, signal,
          text => this.toolEvent("tool_progress", call, text), state.operationId,
          execution)
        if (!result.ok && result.code === STALE_APPROVAL) {
          const original = state.pendingOperations?.find(op => op.retryOperationId === state.operationId)
          if (original) delete original.retryOperationId
          const fresh = await tools.prepare(call.name, call.args, state.expanded, signal, undefined, execution)
          if (fresh.ok) {
            const renewed = await this.waitForApproval(state, call, fresh.data)
            return renewed.ok ? success(undefined) : renewed
          }
          result = fresh
        }
      }
    }
    state.approval = null
    state.inFlight = null
    delete state.operationId
    this.recordResult(state, call, result)
    return this.save(state)
  }

  private async selectModel(signal: AbortSignal, stored?: ExpectedModel): Promise<Result<ModelBinding | Budget>> {
    const options = this.options
    const selected = options.resolveModel ? await waitWithSignal(signal, () => options.resolveModel(signal))
      : success(options.currentModel ? options.currentModel() : options.budget)
    if (!selected.ok) return selected
    const expected = options.expectedModel
    const selection = selected.data
    const route = bindingRoute(selection)
    if (!sameInputRoute(route, expected) || !sameInputRoute(route, stored))
      return failure("会话使用的模型或服务地址已变更，请核对后重新发送", 409)
    return selected
  }

  private async loop(state: Session, signal: AbortSignal, initialModel?: ModelBinding | Budget): Promise<Result<Outcome>> {
    const { tools, maxModelRequests } = this.options
    while (true) {
      signal.throwIfAborted()
      while (state.remaining.length) {
        const call = state.remaining.shift()!
        this.toolEvent("tool_call", call, call.name)
        let result: Result<unknown>
        if (call.name === "ask_user" && this.options.allowAskUser === false) {
          result = failure("当前实例未开放 ask_user")
        } else if (call.name === "ask_user") {
          const parsed = askSchema.safeParse(call.args)
          if (parsed.success && parsed.data.responder && parsed.data.responder !== "human") {
            const delegation = this.options.delegation
            const answer = delegation?.answer
            const responder = parsed.data.responder
            if (answer && delegation.roles.includes(responder)) {
              const marked = await this.markOperation(state, call)
              if (!marked.ok) return marked
              const reply = await invokeDelegation("ask_user.answer", parseAnswers,
                () => answer.call(delegation, responder, parsed.data, this.origin!, signal, tools.permission,
                  state.toolScope && Object.freeze({ ...state.toolScope })))
              result = reply
              if (reply.ok) {
                const matched = validateAnswers(parsed.data, reply.data)
                if (!matched.ok) result = matched
              }
              state.inFlight = null
              delete state.operationId
            } else result = failure("当前实例未开放该 Agent 回答者")
          } else if (parsed.success) {
            state.pending = { callId: call.id, questions: parsed.data.questions }
            const saved = await this.save(state)
            if (!saved.ok) return saved
            this.event("waiting_user_reply", call.id)
            return success({ status: "waiting_user_reply", pending: state.pending })
          } else result = failure(parsed.error.message)
        } else if (state.denied?.includes(callKey(call))) {
          result = failure("用户已拒绝相同操作")
        } else if (tools.permission(call.name) === "ask") {
          if (!this.options.sessions.ownership) return failure("此存储未提供授权领取机制")
          const preview = await tools.prepare(call.name, call.args, state.expanded, signal, undefined,
            this.execution(state.taskId!, state.toolScope))
          if (preview.ok) {
            const waiting = await this.waitForApproval(state, call, preview.data)
            return waiting.ok ? success({ status: "waiting_approval", pending: waiting.data }) : waiting
          }
          result = preview
        } else if (!builtinSpecs.some(tool => tool.name === call.name) && tools.permission(call.name) === "deny") {
          result = failure("工具未开放")
        } else {
          const marked = await this.markOperation(state, call)
          if (!marked.ok) return marked
          result = await this.execute(call, state, signal)
          state.inFlight = null
          delete state.operationId
        }
        this.recordResult(state, call, result)
        signal.throwIfAborted()
      }
      const saved = await this.save(state)
      if (!saved.ok) return saved
      if (state.rounds >= maxModelRequests) return failure("达到配置的模型请求上限")
      const visible = [...this.builtins(), ...tools.visible(state.expanded)]
      const options = this.options
      const bound = initialModel ? success(initialModel) : await this.selectModel(signal, state.expectedModel)
      initialModel = undefined
      if (!bound.ok) return bound
      const selection = bound.data
      const route = bindingRoute(selection)
      const incoming = await this.applySteering(state, route)
      if (!incoming.ok) return incoming
      const supportsTools = !("supportsTools" in selection) || selection.supportsTools
      if (!supportsTools) {
        this.event("model_capabilities", "当前模型支持对话，工具调用不可用")
      }
      const model = "adapter" in selection ? selection.adapter : this.options.model
      if (!model) return failure("模型未配置")
      const request = await waitWithSignal(signal, () => this.modelContext(state, visible, selection, signal))
      if (!request.ok) return request
      signal.throwIfAborted()
      // Host callbacks receive a request to transform or serialize. Its mutable fields
      // cannot change the capability decision for a reply already in flight.
      const allowsToolReply = supportsTools && request.data.tools.length > 0
      const expected = state.expectedModel ?? options.expectedModel
      if (expected && (request.data.model?.providerId !== expected.providerId ||
        request.data.model?.modelName !== expected.modelName))
        return failure("请求模型与已确认的会话模型不一致", 409)
      const scope = supportsTools ? model.continuationScope?.(request.data.model) : undefined
      const modelRequest = this.finalModelRequest(request.data, scope)
      let streaming = true
      let streamedText = ""
      const rawReply = await waitWithSignal(signal, () => {
        const measured = measureContextUsage(modelRequest, "budget" in selection ? selection.budget : selection)
        const identity = modelRequest.model
        const snapshot = measured.ok ? { usage: measured.data, measuredAt: Date.now(),
          ...(identity && { providerId: identity.providerId, modelName: identity.modelName }) } : null
        emitSafely(options.events, { type: "context_ready", sessionId: this.sessionId, contextUsage: structuredClone(snapshot),
          detail: `第 ${state.rounds + 1} 轮，发送 ${modelRequest.messages.length} 条消息和 ${modelRequest.tools.length} 个工具定义` }, this.origin)
        this.event("model_start", "")
        signal.throwIfAborted()
        // A synchronous event listener may cancel before dispatch. In that case the
        // interrupted checkpoint must retain the preceding request's measurement.
        publishContextUsage(options.sessions, this.sessionId, snapshot)
        return model.generate(modelRequest, signal, text => {
          if (streaming && !signal.aborted) {
            streamedText += text
            this.event("model_delta", text)
          }
        })
      }).finally(() => { streaming = false })
      signal.throwIfAborted()
      const reply = parseModelReply(rawReply, "LLMAdapter.generate")
      if (!reply.ok) return reply
      this.event("model_end", "")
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
        return this.save(state)
      }
      const inbox = this.options.sessions.inbox
      const completed = inbox ? await inbox.finish(this.options.sessionId, state.taskId, finish, route) : await finish()
      if (!completed.ok) return completed
      if (completed.data === false) continue
      this.event(truncated ? "output_truncated" : "done", content)
      return success({ status: truncated ? "truncated" : "done", text: content })
    }
  }

  private async applySteering(state: Session, route?: ExpectedModel): Promise<Result<void>> {
    const { sessions, sessionId } = this.options
    if (!sessions.inbox) return success(undefined)
    const inbox = await sessions.inbox.read(sessionId)
    if (!inbox.ok) return inbox
    const receipts = new Set(state.consumedInputIds ?? [])
    const fresh: InboxInput[] = []
    const deferred: string[] = []
    for (const item of inbox.data) {
      if (item.taskId === null || receipts.has(item.id)) continue
      if (item.expectedModel && (item.taskId !== state.taskId || !sameInputRoute(route, item.expectedModel))) {
        deferred.push(item.id)
        continue
      }
      if (item.taskId !== state.taskId) continue
      fresh.push(item)
    }
    if (deferred.length) {
      if (!sessions.inbox.defer) return failure("收件箱无法保留等待原模型的输入")
      const kept = await sessions.inbox.defer(sessionId, deferred)
      if (!kept.ok) return kept
    }
    for (const item of fresh) {
      if (item.expectedModel && (!state.expectedModel || item.expectedModel.routeKey !== undefined))
        state.expectedModel = item.expectedModel
      state.history.push({ role: "user", content: item.text, steer: true })
      receipts.add(item.id)
    }
    // Commit receipts alongside formal history before removing anything from the inbox.
    const stale = inbox.data.filter(item => item.taskId !== null && item.taskId !== state.taskId && !item.expectedModel)
    if (receipts.size || stale.length) {
      state.consumedInputIds = [...receipts]
      const saved = await this.save(state)
      if (!saved.ok) return saved
      const ack = await sessions.inbox.acknowledge(sessionId, [...receipts, ...stale.map(item => item.id)])
      if (!ack.ok) return ack
      state.consumedInputIds = []
    }
    return success(undefined)
  }

  private async execute(call: ToolCall, state: Session, signal: AbortSignal): Promise<Result<unknown>> {
    const { tools } = this.options
    if (call.name === "spawn_agent") {
      const delegation = this.options.delegation
      const spawn = delegation?.spawn
      if (!spawn) return failure("当前实例未开放 spawn_agent")
      const runChild = (task: SpawnRequest) => delegation.roles.includes(task.role)
        ? invokeDelegation("spawn_agent", parseReport,
          () => spawn.call(delegation, task, this.origin!, signal, tools.permission,
            state.toolScope && Object.freeze({ ...state.toolScope })))
        : Promise.resolve(failure("该角色不在本次委派范围内"))
      const batch = spawnToolSchema.safeParse(call.args)
      if (batch.success && batch.data.tasks) {
        if (Object.keys(batch.data).length !== 1) return failure("请提交单项任务或一组 tasks")
        const replies = await Promise.all(batch.data.tasks.map(runChild))
        return success(replies)
      }
      const parsed = spawnSchema.safeParse(call.args)
      if (!parsed.success) return failure(parsed.error.message)
      return runChild(parsed.data)
    }
    if (call.name === "search_tools") {
      const args = searchToolsSchema.safeParse(call.args)
      if (!args.success) return failure(args.error.message)
      const { query, category, cursor, limit } = args.data
      if (!tools.searchPage) return query !== undefined && category === undefined && cursor === undefined && limit === undefined
        ? success(tools.search(query)) : failure("此宿主工具目录未提供分页检索")
      const page = tools.searchPage(query ?? "", { cursor, limit, category })
      if (!page.ok) return page
      if (query === undefined || category !== undefined || cursor !== undefined || limit !== undefined) {
        const items = page.data.items.map(tool => ({ ...tool, category: tool.category ?? "other" }))
        if (category !== undefined && items.some(tool => tool.category !== category))
          return failure("宿主工具目录未按指定分类筛选", 501)
        return { ...page, data: { ...page.data, items } }
      }
      // Older callers consume an array. Its Result still carries a continuation when available.
      const cards = page.data.items.map(({ name, description }) => ({ name, description }))
      return { ...success(cards), msg: page.data.hasMore ? "More tools: repeat search_tools with cursor " + JSON.stringify(page.data.nextCursor) : "" }
    }
    if (call.name === "expand_tool") {
      const args = expandToolSchema.safeParse(call.args)
      if (!args.success || !tools.has(args.data.name)) return failure("没有可开放的匹配工具")
      if (!state.expanded.includes(args.data.name)) state.expanded.push(args.data.name)
      return success(args.data.name)
    }
    let running = true
    try {
      return await tools.execute(call.name, call.args, state.expanded, signal, text => {
        if (running && !signal.aborted) this.toolEvent("tool_progress", call, text)
      }, state.operationId, this.execution(state.taskId!, state.toolScope))
    } finally { running = false }
  }

  private execution(executionId: string, toolScope?: ToolScope): ExecutionScope {
    return { sessionId: this.sessionId, executionId, ...(toolScope && { toolScope }) }
  }

  private finalModelRequest(request: ModelRequest, scope?: string): ModelRequest {
    return { ...request, ...(request.model && { model: { ...request.model } }),
      messages: request.messages.map(message => forContinuationScope(message, scope)) }
  }

  private async modelContext(state: Session, tools: ToolSpec[], selection: Budget | ModelBinding, signal: AbortSignal, preview?: { draft: string }) {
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
    // Host builders (including summarizers) are entitled to a detached, complete history.
    while (state.historyOffset) {
      signal.throwIfAborted()
      const before = state.historyOffset
      const page = await prepend(Infinity)
      if (!page.ok) return page
      if ((state.historyOffset ?? 0) >= before) return failure("会话历史分页游标未前移")
    }
    const scope = "adapter" in selection ? selection.supportsTools && selection.adapter.continuationScope?.(selection.model)
      : this.options.model?.continuationScope?.()
    const history = state.history.map(row => forContinuationScope(row, scope || undefined))
    if (!materials.length) return buildContext(state.prompt, structuredClone(history), tools, selection, signal)
    const { pinned, references } = prepareSections(materials)
    const budget = "adapter" in selection ? selection.budget : selection
    const wrapped = { ...budget, count: (request: ModelRequest) => budget.count(insertSections(request, pinned)) }
    const composed = await buildContext(state.prompt, structuredClone(history), tools,
      "adapter" in selection ? { ...selection, budget: wrapped } : wrapped, signal)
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

  private async save(state: Session) {
    const { sessions, sessionId } = this.options
    const usage = liveContextUsage(sessions, sessionId)
    if (usage === null) delete state.contextUsage
    else if (usage !== undefined) state.contextUsage = usage
    const result = state.historyOffset !== undefined && supportsPagedHistory(sessions)
      ? await sessions.saveRecent(sessionId, state) : await sessions.save(sessionId, state)
    if (result.ok && state.active && this.startedTask && state.taskId === this.startedTask) this.markInputReady?.()
    return result
  }

  private toolEvent(type: "tool_call" | "tool_progress", call: ToolCall, detail: string) {
    this.options.events?.emit({ sessionId: this.options.sessionId, type, callId: call.id, detail }, this.origin)
  }

  private event(type: "context_ready" | "waiting_user_reply" | "waiting_approval" | "done" | "output_truncated" | "model_capabilities" | "model_start" | "model_delta" | "model_end" | "error" | "stopped", detail: string) {
    this.options.events?.emit({ sessionId: this.options.sessionId, type, detail }, this.origin)
  }
}
