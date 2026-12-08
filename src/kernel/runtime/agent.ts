import { alertFailure, describe, failure, success } from "../result.js"
import { emitSafely } from "../events.js"
import { releaseContextUsage } from "../session/context-usage.js"
import { getSessionContextUsage } from "../session/status.js"
import { bindingRoute, selectModel } from "./model-request.js"
import { sameInputRoute } from "../../session/input-queue.js"
import { listTools, previewContextUsage } from "./session-view.js"
import { TurnExecution } from "./turn.js"
import { reconcile } from "./operations.js"
import { appendInput, createAgentInputQueue, drainQueuedInputs } from "./input-queue.js"
import { loadForUpdate, readRecent } from "./session-io.js"
import {
  emitRuntime,
  persistInterruptionWithServices,
  type RuntimeServices
} from "./services.js"
import type { TurnAction } from "./types.js"
import type { Result } from "../../interfaces/result.js"
import type { EventOrigin } from "../../interfaces/events.js"
import type { SessionStore, SessionOwnership } from "../../interfaces/session.js"
import type { AgentApprovals, AgentContext, AgentInputQueue, AgentOperations, Outcome, RuntimeOptions } from "../../interfaces/runtime.js"
import type { ToolCategory, Answer, OperationOutcome } from "../../interfaces/tools.js"

export type { Outcome, RuntimeOptions } from "./types.js"

const activeSessions = new WeakMap<SessionOwnership | SessionStore, Map<string, AgentRuntime>>()

export class AgentRuntime {
  private current?: AbortController
  private wakeQueue = false
  private draining?: Promise<Result<void>>
  private turnReleased?: Promise<void>
  private readonly hostServices: RuntimeServices
  private turn?: TurnExecution
  private inputReady?: Promise<void>
  private markInputReady?: () => void
  readonly inputQueue: AgentInputQueue
  constructor(private options: RuntimeOptions) {
    if (options.expectedModel) this.options = { ...options, expectedModel: { ...options.expectedModel } }
    const owner = () => activeSessions.get(options.sessions.ownership ?? options.sessions)?.get(this.sessionId)
    this.inputQueue = createAgentInputQueue(this.options, {
      add: text => this.queue(text),
      drain: () => this.runQueued(),
      interrupt: taskId => owner()?.turn?.interruptModel(taskId),
      checkTarget: async (taskId, route, activeRoute) => {
        const active = owner()
        if (!active?.current || active.current.signal.aborted || active.turn?.services.startedTask !== taskId)
          return failure("请在正在执行此任务的窗口立即发送", 409)
        if (!route) return success(undefined)
        const model = await selectModel(active.options, active.signalFor(active.current), activeRoute)
        if (!model.ok) return model
        return sameInputRoute(bindingRoute(model.data), route) ? success(undefined) : failure("输入绑定的模型与当前任务不一致", 409)
      }
    })
    this.hostServices = {
      sessionId: this.options.sessionId,
      sessions: this.options.sessions,
      tools: this.options.tools,
      events: this.options.events,
      allowAskUser: this.options.allowAskUser,
      delegation: this.options.delegation,
      origin: undefined,
      onActiveCheckpoint: () => this.markInputReady?.(),
      wakeAfterOwner: () => this.wakeAfterOwner()
    }
  }

  private services(): RuntimeServices { return this.turn?.services ?? this.hostServices }

  readonly context: AgentContext = {
    previewUsage: (draft = "", abort?: AbortSignal) => previewContextUsage(this.options, draft, abort),
    getUsage: () => getSessionContextUsage(this.options.sessions, this.sessionId)
  }
  get sessionId() { return this.options.sessionId }

  private async readRecent(origin?: EventOrigin) {
    try { return await readRecent(this.options, origin) }
    catch (error) { return failure(describe(error)) }
  }

  private loadForUpdate(origin?: EventOrigin) {
    return loadForUpdate(this.options, origin)
  }

  listTools(category?: ToolCategory) { return listTools(this.options, category) }

  private async supplement(text: string): Promise<Result<void>> {
    if (typeof text !== "string" || !text.trim()) return failure("补充输入需要非空文本")
    if (this.options.abortSignal?.aborted) return failure("执行已停止")
    await this.inputReady
    if (!this.options.sessions.inputQueue) return failure("会话仓库未配置输入队列")
    const loaded = await this.readRecent()
    if (!loaded.ok) return loaded
    if (!loaded.data?.active || !loaded.data.taskId) return failure("没有可补充的执行")
    const taskId = loaded.data.taskId
    return appendInput(this.services(), text, taskId, this.options.expectedModel, this.options.abortSignal,
      (signal, stored) => selectModel(this.options, signal, stored),
      async () => {
        const current = await this.readRecent()
        if (!current.ok) return current
        if (this.options.abortSignal?.aborted) return failure("执行已停止")
        return current.data?.active && current.data.taskId === taskId ? success(undefined) : failure("该执行已结束")
      })
  }

  private async queue(text: string | readonly string[]): Promise<Result<void>> {
    if (typeof text === "string") {
      if (!text.trim()) return failure("排队输入需要非空文本")
    } else {
      if (!Array.isArray(text) || !text.length) return failure("排队输入需要非空文本")
      // Snapshot before model selection or the input queue lock can yield to the host.
      const batch = [...text]
      if (batch.some(item => typeof item !== "string" || !item.trim())) return failure("排队输入需要非空文本")
      text = batch.length === 1 ? batch[0] : batch
    }
    if (!this.options.sessions.inputQueue) return failure("会话仓库未配置输入队列")
    const { abortSignal } = this.options
    if (abortSignal?.aborted) return failure("执行已停止")
    let waiting = false
    const queued = await appendInput(this.services(), text, null, this.options.expectedModel, abortSignal,
      (signal, stored) => selectModel(this.options, signal, stored),
      async () => {
        if (abortSignal?.aborted) return failure("执行已停止")
        if (this.options.requireExisting || !(this.current || this.draining)) {
          const state = await this.readRecent()
          if (!state.ok && this.options.requireExisting) return state
          waiting = Boolean(state.data?.pending || state.data?.approval)
        }
        return success(undefined)
      })
    if (!queued.ok) return queued
    if (this.current || this.draining) this.wakeQueue = true
    else if (!waiting) void this.runQueued()
    return queued
  }

  private runQueued(): Promise<Result<void>> {
    if (this.draining) return this.draining
    if (this.turnReleased) return this.turnReleased.then(() => this.runQueued())
    if (!this.options.sessions.inputQueue) return Promise.resolve(failure("会话仓库未配置输入队列"))
    this.draining = this.drainQueue()
    return this.draining
  }

  private async drainQueue(): Promise<Result<void>> {
    let firstFailure: Result<void> | undefined
    try {
      do {
        const result = await this.drainOnce()
        if (!result.ok) firstFailure ??= result
      } while (this.wakeQueue && !this.options.abortSignal?.aborted)
      return firstFailure ?? success(undefined)
    } finally { this.draining = undefined }
  }

  private async drainOnce(): Promise<Result<void>> {
    const controller = new AbortController()
    this.current = controller
    this.wakeQueue = false
    const signal = this.signalFor(controller)
    let firstTaskFailure: Result<void> | undefined
    try {
      const drained = await this.withController(async () => {
        return drainQueuedInputs({
          services: this.services(),
          readRecent: () => this.readRecent(),
          executeAction: (action, actionSignal) => this.executeAction(action, actionSignal),
          onTaskFailure: result => {
            firstTaskFailure ??= result
            emitRuntime(this.services(), signal.aborted ? "stopped" : "error", result.msg)
          }
        }, signal)
      })
      if (!drained.ok) {
        emitRuntime(this.services(), signal.aborted ? "stopped" : "error", drained.msg)
        return drained
      }
      return firstTaskFailure ?? drained
    } finally {
      this.current = undefined
      this.turn = undefined
      if (controller.signal.aborted) this.wakeQueue = true
    }
  }

  private signalFor(controller: AbortController) {
    return this.options.abortSignal ? AbortSignal.any([controller.signal, this.options.abortSignal]) : controller.signal
  }

  private wakeAfterOwner() {
    const { sessions, sessionId } = this.options
    if (!this.current && !activeSessions.get(sessions.ownership ?? sessions)?.has(sessionId)) {
      void this.runQueued()
    }
  }

  async stop(): Promise<Result<void>> {
    const { sessions, sessionId } = this.options
    const active = activeSessions.get(sessions.ownership ?? sessions)?.get(sessionId)?.current ?? this.current
    if (active) {
      active.abort()
      return success(undefined)
    }
    try {
      const owner = sessions.ownership
      // A blocking-only owner can outlive the task observed before the lock is granted.
      const observed = owner && !owner.tryRunExclusive ? await this.readRecent() : undefined
      if (observed && !observed.ok) return observed
      const stopCheckpoint = async () => {
        const loaded = await this.loadForUpdate()
        if (!loaded.ok) return loaded
        if (observed && (observed.data?.taskId !== loaded.data?.taskId || observed.data?.active !== loaded.data?.active))
          return failure("等待会话锁期间执行已变更", 409)
        if (!loaded.data?.active) return success(undefined)
        const state = loaded.data
        const saved = await persistInterruptionWithServices(this.services(), state)
        if (saved.ok) {
          emitSafely(this.options.events, { type: "stopped", sessionId, detail: "执行已停止" }, state.origin)
        }
        return saved
      }
      const result = owner?.tryRunExclusive
        ? await owner.tryRunExclusive(sessionId, stopCheckpoint) : await this.exclusive(stopCheckpoint)
      if (!result) return failure("另一宿主正在执行，请在执行宿主停止任务", 409)
      if (result.ok && sessions.inputQueue && !this.options.abortSignal?.aborted) return this.runQueued()
      return result
    } catch (error) { return failure(describe(error)) }
  }

  run(input: string) { return this.start({ kind: "input", input }) }
  /** Continue an unfinished checkpoint under its original task ID and request budget. */
  resumeTask(taskId: string) { return this.start({ kind: "resumeTask", taskId }) }
  resume(callId: string, answers: Answer[]) { return this.start({ kind: "answer", callId, answers }) }
  readonly approvals: AgentApprovals = {
    approve: (approvalId: string) => this.start({ kind: "approval", approvalId, approved: true }),
    deny: (approvalId: string) => this.start({ kind: "approval", approvalId, approved: false })
  }
  readonly operations: AgentOperations = {
    retry: (operationId: string, options?: { requireNotCompleted?: boolean }) =>
      this.start({ kind: "retry", retryId: operationId, requireNotCompleted: options?.requireNotCompleted === true }),
    check: (operationId: string) => this.checkOperation(operationId)
  }

  private async checkOperation(operationId: string): Promise<Result<OperationOutcome>> {
    if (this.current) return failure("当前会话正在运行")
    return this.exclusive(async () => {
      const loaded = await this.readRecent()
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
          !activeSessions.get(sessions.ownership ?? sessions)?.has(sessionId)) {
        const owner = sessions.ownership
        if (owner?.tryRunExclusive) {
          try {
            const idle = await owner.tryRunExclusive(sessionId, async () => {
              const latest = await this.readRecent()
              if (!latest.ok) return latest
              return success(!latest.data?.pending && !latest.data?.approval)
            })
            if (idle && !idle.ok) return idle
            if (idle?.data) return this.run(text)
          } catch (error) { return failure(describe(error)) }
        } else if (!owner) {
          return failure("恢复中断的执行需要共享会话锁")
        } else if (!snapshot.taskId) {
          return this.run(text)
        }
      }
      const steered = await this.supplement(text)
      if (steered.ok && !snapshot?.pending && !snapshot?.approval) this.wakeAfterOwner()
      return steered.ok ? success({ status: "steered" }) : steered
    }
    return this.run(text)
  }

  private async exclusive<T>(work: () => Promise<Result<T>>): Promise<Result<T>> {
    const owner: SessionOwnership | undefined = this.options.sessions.ownership
    try { return owner ? await owner.runExclusive(this.options.sessionId, work) : await work() }
    catch (error) { return failure(describe(error)) }
  }

  private withController<T>(work: () => Promise<Result<T>>): Promise<Result<T>> {
    const { sessions, sessionId } = this.options
    return this.exclusive(async () => {
      let active = activeSessions.get(sessions.ownership ?? sessions)
      if (!active) { active = new Map(); activeSessions.set(sessions.ownership ?? sessions, active) }
      if (active.has(sessionId)) return alertFailure("当前会话正在运行")
      active.set(sessionId, this)
      try { return await work() }
      finally {
        active.delete(sessionId)
        releaseContextUsage(sessions, sessionId)
      }
    })
  }

  private async start(action: TurnAction): Promise<Result<Outcome>> {
    if (this.current || this.draining) return failure("当前会话正在运行")
    const controller = new AbortController()
    const signal = this.signalFor(controller)
    this.current = controller
    let release!: () => void
    this.turnReleased = new Promise<void>(resolve => { release = resolve })
    this.inputReady = new Promise<void>(resolve => { this.markInputReady = resolve })
    try {
      const result = await this.withController(() => this.executeAction(action, signal))
      if (!result.ok) emitRuntime(this.services(), signal.aborted ? "stopped" : "error", result.msg)
      return result
    } catch (error) {
      const message = signal.aborted ? "执行已停止" : describe(error)
      emitRuntime(this.services(), signal.aborted ? "stopped" : "error", message)
      return failure(message)
    } finally {
      // A rejected recovery must leave the checkpoint available for another attempt.
      const drain = action.kind !== "resumeTask" || this.turn?.services.startedTask !== undefined
      this.markInputReady?.()
      this.inputReady = undefined
      this.markInputReady = undefined
      this.current = undefined
      this.turn = undefined
      this.turnReleased = undefined
      release()
      if (drain && !this.options.abortSignal?.aborted && this.options.sessions.inputQueue) await this.runQueued()
    }
  }

  private executeAction(action: TurnAction, signal: AbortSignal) {
    this.turn = new TurnExecution(this.options, this.hostServices)
    return this.turn.run(action, signal)
  }
}
