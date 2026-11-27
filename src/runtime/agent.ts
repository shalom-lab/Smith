import { z } from "zod"
import { describe, failure, success, type Result } from "../core/result.js"
import type { EventSink, EventOrigin } from "../core/events.js"
import type { LLMAdapter, ToolCall, ModelBinding } from "../model/adapter.js"
import { buildContext, type Budget, type ContextBuilder } from "../model/context.js"
import type { Session, SessionStore, Pending, PendingApproval } from "../session/store.js"
import type { SessionOwnership } from "../session/ownership.js"
import type { OperationOutcome } from "../tools/registry.js"
import { spawnSchema, spawnToolSchema, type AgentReport, type Delegation, type SpawnRequest } from "../orchestration/protocol.js"
import { askSchema, validateAnswers, type Answer } from "../tools/questions.js"
import { STALE_APPROVAL, type ScopedTools, type ToolPreview } from "../tools/registry.js"
import { createToolResultParser } from "../tools/results.js"

const search = z.object({ query: z.string().trim().min(1) })
const expand = z.object({ name: z.string().min(1) })
const parseReport = createToolResultParser(z.object({
  agentId: z.string(), sessionId: z.string(), subTraceId: z.string(), text: z.string()
}) satisfies z.ZodType<AgentReport>)
const parseAnswers = createToolResultParser(z.array(z.object({
  questionId: z.string(), text: z.string().optional(), optionIds: z.array(z.string()).optional(), otherText: z.string().optional()
}).transform(({ questionId, text, optionIds, otherText }) => ({
  questionId, ...(text !== undefined && { text }), ...(optionIds !== undefined && { optionIds }),
  ...(otherText !== undefined && { otherText })
}))) satisfies z.ZodType<Answer[]>)

async function invokeDelegation<T>(source: string, parse: (raw: unknown, source: string) => Result<T>,
  invoke: () => Promise<Result<T>>): Promise<Result<T>> {
  try { return parse(await invoke(), source) }
  catch (error) { return failure(source + " 委派调用失败：" + describe(error)) }
}

const builtins = [
  { name: "search_tools", description: "Search granted tools by name or description", inputSchema: z.toJSONSchema(search) },
  { name: "expand_tool", description: "Load a matching tool for this execution", inputSchema: z.toJSONSchema(expand) },
  { name: "ask_user", description: "Ask the user for missing information", inputSchema: z.toJSONSchema(askSchema) }
]
interface CommonOptions {
  agentId?: string
  traceId?: string
  subTraceId?: string
  abortSignal?: AbortSignal
  allowAskUser?: boolean
  delegation?: Delegation
  buildContext?: ContextBuilder
  sessionId: string
  systemPrompt: string
  sessions: SessionStore
  tools: ScopedTools
  maxModelRequests: number
  events?: EventSink
}
export type RuntimeOptions = CommonOptions & (
  | { currentModel(): ModelBinding; model?: never; budget?: never }
  | { currentModel?: undefined; model: LLMAdapter; budget: Budget }
)
export type Outcome = { status: "done"; text: string }
  | { status: "waiting_user_reply"; pending: Pending }
  | { status: "waiting_approval"; pending: PendingApproval }
type Action = { input: string; receipt?: string } | { callId: string; answers: Answer[] } | { approvalId: string; approved: boolean }
  | { retryId: string }
// One host may re-open its UI while a request is in flight on another controller.
const activeSessions = new WeakMap<SessionStore, Map<string, AbortController>>()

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
  constructor(private options: RuntimeOptions) {}
  get sessionId() { return this.options.sessionId }

  async steer(text: string): Promise<Result<void>> {
    if (!text.trim()) return failure("补充输入不能为空")
    await this.inputReady
    const { sessions, sessionId } = this.options
    if (!sessions.inbox) return failure("会话仓库未配置输入收件箱")
    const loaded = await sessions.load(sessionId)
    if (!loaded.ok) return loaded
    if (!loaded.data?.active || !loaded.data.taskId) return failure("没有可补充的执行")
    const taskId = loaded.data.taskId
    return sessions.inbox.append(sessionId, text, taskId, async () => {
      const current = await sessions.load(sessionId)
      if (!current.ok) return current
      return current.data?.active && current.data.taskId === taskId ? success(undefined) : failure("该执行已结束")
    })
  }

  async queue(text: string): Promise<Result<void>> {
    if (!text.trim()) return failure("排队输入不能为空")
    const { sessions, sessionId } = this.options
    if (!sessions.inbox) return failure("会话仓库未配置输入收件箱")
    const queued = await sessions.inbox.append(sessionId, text, null)
    if (queued.ok) {
      if (this.current) this.wakeQueue = true
      else {
        const loaded = await sessions.load(sessionId)
        if (!loaded.ok) return loaded
        if (loaded.data?.active) return queued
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
        while (!signal.aborted) {
          const loaded = await sessions.load(sessionId)
          if (!loaded.ok) return loaded
          const state = loaded.data
          if (state?.active) return success(undefined)
          const items = await sessions.inbox!.read(sessionId)
          if (!items.ok) return items
          const next = items.data.find(item => item.taskId === null && !state?.consumedInputIds?.includes(item.id))
          if (!next) return success(undefined)
          const result = await this.executeAction({ input: next.text, receipt: next.id }, signal)
          if (!result.ok) { this.event(signal.aborted ? "stopped" : "error", result.msg); return result }
          if (result.data.status !== "done") return success(undefined)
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

  async stop(): Promise<Result<void>> {
    const { sessions, sessionId } = this.options
    const active = activeSessions.get(sessions)?.get(sessionId) ?? this.current
    if (active) {
      active.abort()
      return success(undefined)
    }
    try {
      const result = await this.exclusive(async () => {
        const loaded = await sessions.load(sessionId)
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

  retryOperation(operationId: string) { return this.start({ retryId: operationId }) }

  /** Called explicitly after restart. Reconciliation only calls the tool's read-only checker. */
  async checkOperation(operationId: string): Promise<Result<OperationOutcome>> {
    if (this.current) return failure("当前会话正在运行")
    const { sessions, sessionId } = this.options
    return this.exclusive(async () => {
      const loaded = await sessions.load(sessionId)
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
    const checked = await this.options.tools.checkOutcome(op.call.name, op.call.args, operationId, signal)
    if (checked.ok && checked.data.status === "completed") {
      const { result } = checked.data
      slot.result = result.ok && result.data === undefined ? success(null) : result
      state.pendingOperations = state.pendingOperations!.filter(item => item !== op)
    } else if (checked.ok && checked.data.status === "not_completed") {
      slot.result = failure("已核实操作未完成，可显式重试")
    }
    const saved = await this.save(state)
    return saved.ok ? checked : saved
  }

  /** A normal host send steers an active task, including one waiting for an answer. */
  async send(text: string): Promise<Result<Outcome | { status: "steered" }>> {
    const { sessions, sessionId } = this.options
    const loaded = await sessions.load(sessionId)
    if (!loaded.ok) return loaded
    if (this.current || loaded.data?.active) {
      const steered = await this.steer(text)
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
      finally { active.delete(sessionId) }
    })
  }

  private closeInterrupted(state: Session) {
    const skipped = failure("执行已停止，此调用未执行")
    if (state.pending) state.history.push({ role: "tool", callId: state.pending.callId, result: skipped })
    if (state.approval) state.history.push({ role: "tool", callId: state.approval.call.id, result: skipped })
    if (state.inFlight) {
      state.pendingOperations ??= []
      state.pendingOperations.push({ operationId: state.operationId ?? crypto.randomUUID(),
        call: state.inFlight, historyIndex: state.history.length })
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
    const loaded = await this.options.sessions.load(this.options.sessionId)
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
    const loaded = await sessions.load(sessionId, "input" in action ? this.origin : undefined)
    if (!loaded.ok) return loaded
    const state: Session = loaded.data ?? {
      prompt: systemPrompt, history: [], expanded: [], pending: null, remaining: [], rounds: 0, active: false
    }
    if ("input" in action) {
      if (state.pending || state.approval) return failure("请处理当前待办或停止执行")
      if (!action.input.trim()) return failure("输入不能为空")
      if (state.active) {
        const interrupted = await this.persistInterruption(state)
        if (!interrupted.ok) return interrupted
      }
      for (const op of state.pendingOperations ?? []) {
        const check = await this.reconcile(state, op.operationId, signal)
        if (!check.ok) this.event("error", check.msg)
      }
      state.taskId = crypto.randomUUID()
      if (action.receipt) state.consumedInputIds = [...(state.consumedInputIds ?? []), action.receipt]
      state.history.push({ role: "user", content: action.input })
      state.expanded = []
      state.rounds = 0
      state.denied = []
    } else if ("retryId" in action) {
      if (state.active) return failure("请先结束当前执行再重试")
      const op = state.pendingOperations?.find(item => item.operationId === action.retryId)
      if (!op) return failure("没有对应的待核实操作")
      const call = { ...op.call, id: crypto.randomUUID() }
      state.history.push({ role: "user", content: "我确认重新执行该工具调用：" + call.name },
        { role: "assistant", content: "", calls: [call] })
      state.pendingOperations = state.pendingOperations!.filter(item => item !== op)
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
    state.origin = this.origin
    state.active = true
    state.taskId ??= crypto.randomUUID()
    this.startedTask = state.taskId
    return this.loop(state, signal)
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

  private async decide(state: Session, pending: PendingApproval, approved: boolean, signal: AbortSignal): Promise<Result<void>> {
    const { tools } = this.options
    const { call } = pending
    let result: Result<unknown>
    if (!approved) {
      state.denied ??= []
      state.denied.push(callKey(call))
      result = failure("用户拒绝了本次操作")
    } else {
      const preview = await tools.prepare(call.name, call.args, state.expanded, signal)
      if (!preview.ok) {
        result = preview
      } else {
        if (preview.data.preconditionToken !== pending.preconditionToken || preview.data.preview !== pending.preview) {
          const renewed = await this.waitForApproval(state, call, preview.data)
          return renewed.ok ? success(undefined) : renewed
        }
        // Consume the approval durably before invoking the side effect.
        state.approval = null
        state.inFlight = call
        state.operationId = crypto.randomUUID()
        const claimed = await this.save(state)
        if (!claimed.ok) return claimed
        signal.throwIfAborted()
        result = await tools.executeApproved(call.name, call.args, pending.preconditionToken, state.expanded, signal,
          text => this.toolEvent("tool_progress", call, text), state.operationId,
          { sessionId: this.options.sessionId, executionId: state.taskId! })
        if (!result.ok && result.code === STALE_APPROVAL) {
          const fresh = await tools.prepare(call.name, call.args, state.expanded, signal)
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

  private async loop(state: Session, signal: AbortSignal): Promise<Result<Outcome>> {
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
            const answer = this.options.delegation?.answer
            if (answer) {
              state.inFlight = call
              state.operationId = crypto.randomUUID()
              const marked = await this.save(state)
              if (!marked.ok) return marked
              const responder = parsed.data.responder
              const reply = await invokeDelegation("ask_user.answer", parseAnswers,
                () => answer(responder, parsed.data, this.origin!, signal, tools.permission))
              result = reply
              if (reply.ok) {
                const matched = validateAnswers(parsed.data, reply.data)
                if (!matched.ok) result = matched
              }
              state.inFlight = null
              delete state.operationId
            } else result = failure("未配置 Agent 回答者")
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
          const preview = await tools.prepare(call.name, call.args, state.expanded, signal)
          if (preview.ok) {
            const waiting = await this.waitForApproval(state, call, preview.data)
            return waiting.ok ? success({ status: "waiting_approval", pending: waiting.data }) : waiting
          }
          result = preview
        } else {
          state.inFlight = call
          state.operationId = crypto.randomUUID()
          const marked = await this.save(state)
          if (!marked.ok) return marked
          result = await this.execute(call, state, signal)
          state.inFlight = null
          delete state.operationId
        }
        this.recordResult(state, call, result)
        signal.throwIfAborted()
      }
      const incoming = await this.applySteering(state)
      if (!incoming.ok) return incoming
      const saved = await this.save(state)
      if (!saved.ok) return saved
      if (state.rounds >= maxModelRequests) return failure("达到配置的模型请求上限")
      const visible = [...builtins.filter(t => t.name !== "ask_user" || this.options.allowAskUser !== false), ...tools.visible(state.expanded)]
      const delegation = this.options.delegation
      if (delegation?.spawn) visible.push({ name: "spawn_agent",
        description: "Delegate one task (role, task) or parallel tasks (tasks array). Roles: " + delegation.roles.join(", "),
        inputSchema: z.toJSONSchema(spawnToolSchema) })
      const selection = this.options.currentModel ? this.options.currentModel() : this.options.budget
      if ("supportsTools" in selection && !selection.supportsTools) {
        this.event("model_capabilities", "当前模型支持对话，工具调用不可用")
      }
      const model = "adapter" in selection ? selection.adapter : this.options.model
      if (!model) return failure("模型未配置")
      const request = await (this.options.buildContext ?? buildContext)(state.prompt, state.history, visible, selection, signal)
      if (!request.ok) return request
      signal.throwIfAborted()
      this.event("context_ready", `第 ${state.rounds + 1} 轮，发送 ${request.data.messages.length} 条消息和 ${request.data.tools.length} 个工具定义`)
      this.event("model_start", "")
      let streaming = true
      const reply = await model.generate(request.data, signal, text => {
        if (streaming && !signal.aborted) this.event("model_delta", text)
      }).finally(() => { streaming = false })
      signal.throwIfAborted()
      if (!reply.ok) return reply
      this.event("model_end", "")
      if (reply.data.stopReason === "length") return failure("模型输出已截断，请缩短请求或增加输出预算")
      state.rounds++
      let calls = reply.data.calls ?? []
      if (calls.length && !request.data.tools.length) return failure("当前模型不支持工具调用")
      if (new Set(calls.map(call => call.id)).size !== calls.length) return failure("模型返回了重复调用 ID")
      if (calls.length) {
        const used = new Set(state.history.flatMap(row => row.role === "assistant" ? (row.calls ?? []).map(c => c.id) : []))
        calls = calls.map(call => used.has(call.id) ? { ...call, id: crypto.randomUUID() } : call)
      }
      state.history.push(calls.length ? { ...reply.data, calls } : reply.data)
      if (calls.length) {
        state.remaining = [...calls]
        continue
      }
      const extra = await this.applySteering(state)
      if (!extra.ok) return extra
      if (extra.data) continue
      const finish = async () => {
        state.active = false
        state.expanded = []
        return this.save(state)
      }
      const inbox = this.options.sessions.inbox
      const completed = inbox ? await inbox.finish(this.options.sessionId, state.taskId, finish) : await finish()
      if (!completed.ok) return completed
      if (completed.data === false) continue
      this.event("done", reply.data.content)
      return success({ status: "done", text: reply.data.content })
    }
  }

  private async applySteering(state: Session): Promise<Result<boolean>> {
    const { sessions, sessionId } = this.options
    if (!sessions.inbox) return success(false)
    const inbox = await sessions.inbox.read(sessionId)
    if (!inbox.ok) return inbox
    const receipts = new Set(state.consumedInputIds ?? [])
    const fresh = inbox.data.filter(item => item.taskId === state.taskId && !receipts.has(item.id))
    for (const item of fresh) {
      state.history.push({ role: "user", content: item.text, steer: true })
      receipts.add(item.id)
    }
    // Commit receipts alongside formal history before removing anything from the inbox.
    const stale = inbox.data.filter(item => item.taskId !== null && item.taskId !== state.taskId)
    if (receipts.size || stale.length) {
      state.consumedInputIds = [...receipts]
      const saved = await this.save(state)
      if (!saved.ok) return saved
      const ack = await sessions.inbox.acknowledge(sessionId, [...receipts, ...stale.map(item => item.id)])
      if (!ack.ok) return ack
      state.consumedInputIds = []
    }
    return success(fresh.length > 0)
  }

  private async execute(call: ToolCall, state: Session, signal: AbortSignal): Promise<Result<unknown>> {
    const { tools } = this.options
    if (call.name === "spawn_agent") {
      const spawn = this.options.delegation?.spawn
      if (!spawn) return failure("当前实例未开放 spawn_agent")
      const runChild = (task: SpawnRequest) => invokeDelegation("spawn_agent", parseReport,
        () => spawn(task, this.origin!, signal, tools.permission))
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
      const args = search.safeParse(call.args)
      return args.success ? success(tools.search(args.data.query)) : failure(args.error.message)
    }
    if (call.name === "expand_tool") {
      const args = expand.safeParse(call.args)
      if (!args.success || !tools.has(args.data.name)) return failure("没有可开放的匹配工具")
      if (!state.expanded.includes(args.data.name)) state.expanded.push(args.data.name)
      return success(args.data.name)
    }
    let running = true
    try {
      return await tools.execute(call.name, call.args, state.expanded, signal, text => {
        if (running && !signal.aborted) this.toolEvent("tool_progress", call, text)
      }, state.operationId, { sessionId: this.options.sessionId, executionId: state.taskId! })
    } finally { running = false }
  }

  private async save(state: Session) {
    const result = await this.options.sessions.save(this.options.sessionId, state)
    if (result.ok && state.active && this.startedTask && state.taskId === this.startedTask) this.markInputReady?.()
    return result
  }

  private toolEvent(type: "tool_call" | "tool_progress", call: ToolCall, detail: string) {
    this.options.events?.emit({ sessionId: this.options.sessionId, type, callId: call.id, detail }, this.origin)
  }

  private event(type: "context_ready" | "waiting_user_reply" | "waiting_approval" | "done" | "model_capabilities" | "model_start" | "model_delta" | "model_end" | "error" | "stopped", detail: string) {
    this.options.events?.emit({ sessionId: this.options.sessionId, type, detail }, this.origin)
  }
}
