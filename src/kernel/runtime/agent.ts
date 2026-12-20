import { agentInputSchema, type AgentInput } from "../../interfaces/model.js"
import { checkInput } from "../model/input.js"
import { describe, failure, success } from "../result.js"
import { bindingRoute, selectModel } from "./model.js"
import { taskState } from "../session/status.js"
import { sameRoute } from "../session/route.js"
import { askUserTool } from "../tools/builtins/ask-user.js"
import { spawnAgentTool } from "../tools/builtins/spawn-agent.js"
import { resolveCommand, resolveWithMessages } from "./commands.js"
import { previewUsage } from "./context.js"
import { checkOperation } from "./operations.js"
import { liveTask, runTask, startTask } from "./runner.js"
import { outcomeOf } from "./records.js"
import { closeStopped } from "./stop.js"
import type { Approved } from "./tool-calls.js"
import type { RuntimeEnv } from "./env.js"
import type { Result } from "../../interfaces/result.js"
import type { AgentContext, RuntimeOptions } from "../../interfaces/runtime.js"
import type { DelegationContext } from "../../interfaces/orchestration.js"
import type { ApprovalRule, OperationOutcome, ToolContext, ToolDefinition, ToolDispatcher } from "../../interfaces/tools.js"
import {
  INVALID_COMMAND, taskCommandSchema, type ModelRoute, type TaskCommand, type TaskControl, type TaskOutcome, type TaskState
} from "../../interfaces/task.js"

/** 运行时按会话提供的工具：ask_user，以及有委派时的 spawn_agent。 */
function localTools(options: RuntimeOptions, origin: RuntimeEnv["origin"]): ToolDefinition[] {
  const { delegation } = options
  const context = (ctx: ToolContext, childSessionId: string): DelegationContext => ({
    origin, signal: ctx.signal, access: options.tools, childSessionId,
    ...(ctx.task.toolScope && { toolScope: ctx.task.toolScope })
  })
  const tools: ToolDefinition[] = []
  if (options.allowAskUser !== false) {
    const answer = delegation?.answer
    tools.push(askUserTool(delegation?.roles ?? [], answer && ((role, ask, ctx) =>
      answer.call(delegation, role, ask, context(ctx, ctx.operationId)))))
  }
  const spawn = delegation?.spawn
  if (spawn && delegation.roles.length) {
    tools.push(spawnAgentTool({
      roles: delegation.roles,
      spawn: (request, childSessionId, ctx) => spawn.call(delegation, request, context(ctx, childSessionId)),
      ...(delegation.outcome && { outcome: delegation.outcome.bind(delegation) })
    }))
  }
  return tools
}

function unavailable(reason: Result<never>): ToolDispatcher {
  return {
    describe: () => [], dispatch: async () => ({ kind: "done", result: reason }),
    checkOutcome: async () => reason, receipt: () => undefined
  }
}

/**
 * 一个会话的运行时。用户的话经 send 进入输入队列，按钮类操作经 command 直接作用于任务。
 * 执行任务需要持有会话锁：等锁就是等任务停下来，所以每个改变任务的方法都在任务停下来时返回。
 */
export class AgentRuntime implements TaskControl {
  private readonly lifetime = new AbortController()
  private readonly env: RuntimeEnv
  private readonly ready: Result<void>
  readonly context: AgentContext

  constructor(options: RuntimeOptions) {
    options = { ...options, abortSignal: options.abortSignal ? AbortSignal.any([options.abortSignal, this.lifetime.signal]) : this.lifetime.signal }
    if (options.mode === "plan") options = { ...options, delegation: undefined, tools: { ...options.tools, allowDelete: false, planOnly: true } }
    const origin = { agentId: options.agentId ?? "main", traceId: options.traceId ?? crypto.randomUUID(),
      ...(options.subTraceId && { subTraceId: options.subTraceId }) }
    if (options.allowToolDiscovery === false) options = { ...options, tools: { ...options.tools, allowToolDiscovery: false } }
    const tools = options.catalog.dispatcher(options.tools, localTools(options, origin))
    this.ready = tools.ok ? success(undefined) : tools
    this.env = { options, sessionId: options.sessionId, origin, tools: tools.ok ? tools.data : unavailable(tools) }
    this.context = {
      getUsage: async () => {
        const read = await options.sessions.read(this.sessionId)
        return read.ok ? success(structuredClone(read.data?.snapshot.contextUsage ?? null)) : read
      },
      previewUsage: async (draft = "", signal?: AbortSignal) => {
        const signals = [signal, options.abortSignal].filter((item): item is AbortSignal => Boolean(item))
        const combined = signals.length ? AbortSignal.any(signals) : new AbortController().signal
        try { return await previewUsage(this.env, draft, combined) }
        catch (error) { return failure(describe(error), combined.aborted ? 499 : 1) }
      }
    }
  }

  dispose() { this.lifetime.abort() }

  get mode() { return this.env.options.mode ?? "execute" }
  get sessionId() { return this.env.sessionId }
  private get sessions() { return this.env.options.sessions }
  private get signal() { return this.env.options.abortSignal ?? new AbortController().signal }

  async state(): Promise<Result<TaskState>> {
    const read = await this.sessions.read(this.sessionId)
    if (!read.ok) return read
    const held = await this.sessions.lock.isHeld(this.sessionId)
    return held.ok ? success(taskState(read.data, held.data)) : held
  }

  /** 会话不存在时按需创建。受管会话（requireExisting）只能由会话目录创建。 */
  private async ensureSession(): Promise<Result<void>> {
    const read = await this.sessions.read(this.sessionId)
    if (!read.ok) return read
    if (read.data) return success(undefined)
    const { requireExisting, systemPrompt } = this.env.options
    if (requireExisting) return failure("会话已删除或不存在", 404)
    const created = await this.sessions.lock.tryRun(this.sessionId, async () => {
      const latest = await this.sessions.read(this.sessionId)
      if (!latest.ok || latest.data) return latest.ok ? success(undefined) : latest
      return this.sessions.replace(this.sessionId, {
        conversation: { prompt: systemPrompt, messages: [], offset: 0 }, task: null, unverified: [], approvalRules: [] })
    })
    return created ?? success(undefined)
  }

  async enqueue(texts: readonly AgentInput[], route?: ModelRoute): Promise<Result<void>> {
    if (!this.ready.ok) return this.ready
    if (this.signal.aborted) return failure("运行时已关闭", 499)
    const inputs = agentInputSchema.array().nonempty().safeParse(texts)
    if (!inputs.success) return failure("消息不能为空", 400)
    const images = inputs.data.some(item => typeof item !== "string")
    if (route || images) {
      const model = await selectModel(this.env.options, this.signal)
      if (!model.ok) return model
      if (!sameRoute(bindingRoute(model.data), route)) return failure("排队消息绑定的模型已变更", 409)
      for (const input of inputs.data) {
        const valid = checkInput(input, model.data.capabilities)
        if (!valid.ok) return valid
      }
      if (images) route = bindingRoute(model.data)
    }
    const exists = await this.ensureSession()
    if (!exists.ok) return exists
    const saved = await this.sessions.commit(this.sessionId, { enqueue: inputs.data.map(text => ({
      id: crypto.randomUUID(), ...(typeof text === "string" ? { text } : text), mode: this.mode, taskId: null, ...(route && { route }), createdAt: Date.now()
    })) })
    return saved.ok ? success(undefined) : saved
  }

  /** Move one independent input into the current task without changing its binding or receipt. */
  async steer(messageId: string): Promise<Result<void>> {
    if (this.signal.aborted) return failure("运行时已关闭", 499)
    if (!this.ready.ok) return this.ready
    const held = await this.sessions.lock.isHeld(this.sessionId)
    if (!held.ok) return held
    const saved = await this.sessions.commit(this.sessionId, record => {
      const task = record.snapshot.task
      const item = record.queue.find(entry => entry.id === messageId && entry.taskId === null)
      if (!item) return failure("消息已被取走或撤回", 404)
      if (!task || taskState(record, held.data).status !== "running") return failure("当前没有运行中的任务", 409)
      if ((item.mode ?? "execute") !== this.mode || (task.mode ?? "execute") !== this.mode || !sameRoute(task.route, item.route))
        return failure("消息模式或模型与当前任务不一致", 409)
      return success({ dequeue: [item.id], enqueue: [{ ...item, taskId: task.taskId }] })
    })
    if (!saved.ok) return saved
    liveTask(this.env)?.interruptModel()
    return success(undefined)
  }

  async drain(): Promise<Result<TaskOutcome>> {
    if (this.signal.aborted) return failure("运行时已关闭", 499)
    if (!this.ready.ok) return this.ready
    return this.sessions.lock.run(this.sessionId, () => this.drive())
  }

  async send(text: AgentInput, route?: ModelRoute): Promise<Result<TaskOutcome>> {
    if (!this.ready.ok) return this.ready
    const parsed = agentInputSchema.safeParse(text)
    if (!parsed.success) return failure("消息不能为空", 400)
    const message = typeof parsed.data === "string" ? { text: parsed.data } : parsed.data
    if (this.signal.aborted) return failure("运行时已关闭", 499)
    try {
      if ("images" in message) {
        const current = await this.sessions.read(this.sessionId)
        if (!current.ok) return current
        const model = await selectModel(this.env.options, this.signal, current.data?.snapshot.task?.route)
        if (!model.ok) return model
        if (!sameRoute(bindingRoute(model.data), route)) return failure("图片绑定的模型已变更", 409)
        const valid = checkInput(message, model.data.capabilities)
        if (!valid.ok) return valid
        route = bindingRoute(model.data)
      }
      const exists = await this.ensureSession()
      if (!exists.ok) return exists
      if (route && !("images" in message)) {
        const current = await this.sessions.read(this.sessionId)
        if (!current.ok) return current
        if (!current.data?.snapshot.task) {
          const model = await selectModel(this.env.options, this.signal)
          if (!model.ok) return model
          if (!sameRoute(bindingRoute(model.data), route)) return failure("消息绑定的模型已变更", 409)
        }
      }
      const held = await this.sessions.lock.isHeld(this.sessionId)
      if (!held.ok) return held
      const queued = await this.sessions.commit(this.sessionId, current => {
        if (taskState(current, held.data).status === "stalled") return failure("任务已失联，请先恢复或停止它", INVALID_COMMAND)
        const task = current.snapshot.task
        if (task && (task.mode ?? "execute") !== this.mode) return failure("任务模式不一致", 409)
        if (task && route && !sameRoute(task.route, route)) return failure("消息绑定的模型与当前任务不一致", 409)
        return success({ enqueue: [{ id: crypto.randomUUID(), ...message, mode: this.mode, taskId: task?.taskId ?? null,
          ...(route && { route }), createdAt: Date.now() }] })
      })
      if (!queued.ok) return queued
      liveTask(this.env)?.interruptModel()
      return await this.sessions.lock.run(this.sessionId, () => this.drive())
    } catch (error) { return failure(describe(error)) }
  }

  /**
   * 持锁推进会话，直到没有可以推进的事：空闲时用新消息开始任务，挂起时把消息当作回应，运行中的任务执行到停下来。
   * 只有命令（resume 等）可以接手运行中的任务；从 send 进来时运行中的任务说明它已失联。
   */
  private async drive(approved?: Approved, takeOver = false): Promise<Result<TaskOutcome>> {
    let outcome: TaskOutcome | undefined
    for (let first = true; ; first = false) {
      const read = await this.sessions.read(this.sessionId)
      if (!read.ok) return read
      if (!read.data) return failure("会话不存在", 404)
      const record = read.data
      const task = record.snapshot.task
      if (task && (task.mode ?? "execute") !== this.mode) return failure("任务模式不一致", 409)
      if (!task) {
        const next = record.queue.find(item => item.taskId === null)
        if (!next) return success(outcome ?? outcomeOf(record))
        if ((next.mode ?? "execute") !== this.mode) return failure("排队消息模式不一致", 409)
        const started = await startTask(this.env, next, this.signal)
        if (!started.ok) return started
        if (started.data) return success(started.data)
      } else if (task.suspension) {
        const change = resolveWithMessages(this.env, record)
        if (!change.ok) return success(outcomeOf(record))
        const saved = await this.sessions.commit(this.sessionId, change.data)
        if (!saved.ok) return saved
      } else if (task.stopRequested) {
        return closeStopped(this.env)
      } else if (first && !takeOver) {
        return failure("任务已失联，请先恢复或停止它", INVALID_COMMAND)
      }
      const ran = await runTask(this.env, approved)
      approved = undefined
      if (!ran.ok || ran.data.status !== "done") return ran
      outcome = ran.data
    }
  }

  async command(input: TaskCommand): Promise<Result<TaskOutcome>> {
    if (this.lifetime.signal.aborted) return failure("运行时已关闭", 499)
    if (!this.ready.ok) return this.ready
    try {
      const parsed = taskCommandSchema.safeParse(input)
      if (!parsed.success) return failure("任务命令格式无效", 400)
      const command = parsed.data
      if (command.kind === "stop") return await this.stop()
      return await this.sessions.lock.run(this.sessionId, async () => {
        const read = await this.sessions.read(this.sessionId)
        if (!read.ok) return read
        if (!read.data) return failure("会话不存在", 404)
        const task = read.data.snapshot.task
        if (task && (task.mode ?? "execute") !== this.mode) return failure("任务模式不一致", 409)
        if (command.kind === "retryOperation" && !task) {
          if (this.mode === "plan") return failure("规划模式不能重试写入", 409)
          const checked = await checkOperation(this.env, command.operationId, this.signal, true)
          if (!checked.ok) return checked
          if (command.requireNotCompleted && checked.data.status !== "not_completed") return failure("尚未确认原操作未完成", 409)
          if (checked.data.status === "completed") return failure("已核实操作完成，无需重试", 409)
        }
        const resolved = resolveCommand(this.env, read.data, command)
        if (!resolved.ok) return resolved
        const saved = await this.sessions.commit(this.sessionId, current => {
          if (command.kind === "retryOperation" && !current.snapshot.unverified.some(op => op.operationId === command.operationId))
            return failure("操作已经核实或重试", 409)
          return success(resolved.data.change)
        })
        if (!saved.ok) return saved
        return this.drive(resolved.data.approved, true)
      })
    } catch (error) { return failure(describe(error)) }
  }

  /**
   * 停止当前任务。本进程正在执行时直接中止并等它收尾；没有执行方时（挂起或失联）就地收尾；
   * 另一个进程在执行时记下 stopRequested，等它在下一步开始前自行收尾。
   */
  private async stop(): Promise<Result<TaskOutcome>> {
    const read = await this.sessions.read(this.sessionId)
    if (!read.ok) return read
    const running = liveTask(this.env)
    if (running) {
      running.abort()
      return running.settled
    }
    if (!read.data?.snapshot.task) return failure("没有可以停止的任务", INVALID_COMMAND)
    const closed = await this.sessions.lock.tryRun(this.sessionId, () => closeStopped(this.env))
    if (closed) return closed
    const marked = await this.sessions.commit(this.sessionId, current => {
      const task = current.snapshot.task
      return success(task ? { task: { ...task, stopRequested: true as const } } : {})
    })
    if (!marked.ok) return marked
    return this.sessions.lock.run(this.sessionId, async () => {
      const latest = await this.sessions.read(this.sessionId)
      if (!latest.ok) return latest
      return latest.data?.snapshot.task ? closeStopped(this.env) : success({ status: "stopped" as const, drafts: [] })
    })
  }

  async checkOperation(operationId: string): Promise<Result<OperationOutcome>> {
    if (this.lifetime.signal.aborted) return failure("运行时已关闭", 499)
    if (!this.ready.ok) return this.ready
    try { return await checkOperation(this.env, operationId, this.signal) }
    catch (error) { return failure(describe(error)) }
  }

  async listApprovalRules(): Promise<Result<ApprovalRule[]>> {
    const read = await this.sessions.read(this.sessionId)
    return read.ok ? success(structuredClone([...read.data?.snapshot.approvalRules ?? []])) : read
  }

  async revokeApprovalRule(rule: Pick<ApprovalRule, "tool" | "mountId">): Promise<Result<void>> {
    const saved = await this.sessions.commit(this.sessionId, current => {
      const rules = current.snapshot.approvalRules
      const kept = rules.filter(item => item.tool !== rule.tool || item.mountId !== rule.mountId)
      return kept.length === rules.length ? failure("没有这条审批规则", 404) : success({ approvalRules: kept })
    })
    return saved.ok ? success(undefined) : saved
  }
}
