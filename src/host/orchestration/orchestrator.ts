import { describe, failure, success } from "../../kernel/result.js"
import { narrowAccess } from "../../kernel/tools/access.js"
import { validateAnswers } from "../../kernel/tools/questions.js"
import type { Smith } from "../../smith.js"
import type { AgentRuntime } from "../../kernel/runtime/agent.js"
import type { Result } from "../../interfaces/result.js"
import type { TaskOutcome } from "../../interfaces/task.js"
import type { Answer, OperationOutcome, ToolAccess } from "../../interfaces/tools.js"
import {
  type SpawnRequest, spawnSchema, type AgentRole, type AgentReport, type Delegation, type DelegationContext
} from "../../interfaces/orchestration.js"

export type { AgentRole } from "../../interfaces/orchestration.js"
export {
  spawnSchema, spawnToolSchema, type SpawnRequest, type AgentReport, type Delegation, type DelegationContext
} from "../../interfaces/orchestration.js"

type Suspended = Extract<TaskOutcome, { status: "suspended" }>

/** 配置多 Agent 的调度方式，包括可用角色、同时执行的任务数、排队上限及子任务挂起时的处理方式。 */
export interface OrchestratorOptions {
  roles: ReadonlyMap<string, AgentRole>
  resolveRole?: (name: string, signal: AbortSignal) => Promise<Result<import("../../interfaces/model.js").ModelBinding>>
  concurrency: number
  /** 顶层委派等待空位的数量上限。池已满时拒绝嵌套任务继续排队等待。 */
  maxQueued?: number
  maxDepth?: number
  /** 子任务挂起时由宿主给出决定，例如转给用户审批。不提供时停止子任务并报告失败。 */
  handleSuspended?: (runtime: AgentRuntime, outcome: Suspended, signal: AbortSignal) => Promise<Result<TaskOutcome>>
}

class AgentPool {
  private active = 0
  private waiting: (() => void)[] = []
  constructor(private readonly limit: number, private readonly maxQueued: number) {}
  async run<T>(nested: boolean, signal: AbortSignal, work: () => Promise<Result<T>>): Promise<Result<T>> {
    try {
      signal.throwIfAborted()
      if (this.active >= this.limit) {
        if (nested) return failure("并发池已满，当前子 Agent 无法再委派")
        if (this.waiting.length >= this.maxQueued) return failure("委派队列已满", 429)
        await new Promise<void>((resolve, reject) => {
          const grant = () => { signal.removeEventListener("abort", cancel); resolve() }
          const cancel = () => { this.waiting = this.waiting.filter(w => w !== grant); reject(signal.reason) }
          this.waiting.push(grant)
          signal.addEventListener("abort", cancel, { once: true })
        })
      } else this.active++
      try { signal.throwIfAborted(); return await work() }
      finally {
        const next = this.waiting.shift()
        if (next) next()
        else this.active--
      }
    } catch (error) { return failure(describe(error)) }
  }
}

function only(access: ToolAccess, names?: readonly string[]): ToolAccess {
  if (!names) return access
  const tools = Object.fromEntries(Object.entries(access.tools).filter(([name]) => names.includes(name)))
  return { ...access, tools }
}

/** 宿主登记有边界的角色。模型给出的参数只能缩小这些角色的权限。 */
export class Orchestrator {
  private readonly pool: AgentPool
  private readonly maxDepth: number
  constructor(private readonly smith: Smith, private readonly options: OrchestratorOptions) {
    if (!Number.isSafeInteger(options.concurrency) || options.concurrency < 1) throw new RangeError("并发数必须为正整数")
    this.maxDepth = options.maxDepth ?? 1
    if (!Number.isSafeInteger(this.maxDepth) || this.maxDepth < 1) throw new RangeError("委派深度必须为正整数")
    const maxQueued = options.maxQueued ?? 64
    if (!Number.isSafeInteger(maxQueued) || maxQueued < 0) throw new RangeError("等待队列上限须为非负整数")
    this.pool = new AgentPool(options.concurrency, maxQueued)
  }

  delegation(roles: readonly string[], lineage: readonly string[] = []): Delegation {
    const allowed = [...new Set(roles)]
    const ancestors = [...lineage]
    const spawn = (request: SpawnRequest, ctx: DelegationContext) => this.dispatch(allowed, ancestors, request, ctx)
    return {
      roles: allowed, spawn,
      async answer(role, ask, ctx) {
        const task = "回答以下问题。仅输出 JSON 答案数组，每项含 questionId，文本用 text，选择用 optionIds，可选 otherText。\n" +
          JSON.stringify({ questions: ask.questions, ...(ask.context && { context: ask.context }) })
        const report = await spawn({ role, task }, ctx)
        if (!report.ok) return report
        try {
          const answers: Answer[] = JSON.parse(report.data.text)
          if (!Array.isArray(answers)) return failure("回答者未返回答案数组")
          return validateAnswers(ask, answers)
        } catch { return failure("回答者返回的 JSON 答案无效") }
      },
      outcome: (request, childSessionId) => this.outcome(request, childSessionId)
    }
  }

  /** 子会话里已经有最终回复就算完成；子会话不存在说明还没开始；其余情况无法确认。 */
  private async outcome(request: SpawnRequest, sessionId: string): Promise<Result<OperationOutcome>> {
    const report = await this.finished(request.role, sessionId)
    if (!report.ok) return report
    if (report.data === undefined) return success({ status: "not_completed" })
    return success(report.data ? { status: "completed", result: success(report.data) } : { status: "unknown" })
  }

  /** undefined 表示子会话不存在，null 表示存在但还没有最终回复。 */
  private async finished(role: string, sessionId: string): Promise<Result<AgentReport | null | undefined>> {
    const read = await this.smith.sessions.read(sessionId)
    if (!read.ok) return read
    if (!read.data) return success(undefined)
    const { task, conversation } = read.data.snapshot
    const last = conversation.messages[conversation.messages.length - 1]
    if (task || last?.role !== "assistant" || last.calls?.length || last.stopReason === "stopped") return success(null)
    if (last.stopReason === "length") return failure("子 Agent 达到输出上限，部分回复：" + last.content)
    return success({ agentId: role, sessionId, subTraceId: sessionId, text: last.content })
  }

  private dispatch(allowed: readonly string[], lineage: readonly string[], input: SpawnRequest,
    ctx: DelegationContext): Promise<Result<AgentReport>> {
    const parsed = spawnSchema.safeParse(input)
    if (!parsed.success) return Promise.resolve(failure(parsed.error.message, 400))
    const request = parsed.data
    const profile = this.options.roles.get(request.role)
    if (!profile || !allowed.includes(request.role) || lineage.includes(request.role) || lineage.length >= this.maxDepth)
      return Promise.resolve(failure("该角色不在本次委派范围内", 403))
    return this.pool.run(lineage.length > 0, ctx.signal, async () => {
      const selected = await this.options.resolveRole?.(request.role, ctx.signal)
      if (selected && !selected.ok) return selected
      const own = this.smith.registry.access(profile.grants, { allowNetwork: profile.allowNetwork, allowDelete: profile.allowDelete })
      if (!own.ok) return own
      const tools = only(narrowAccess(ctx.access, own.data), request.tools)
      const sessionId = ctx.childSessionId
      const done = await this.finished(request.role, sessionId)
      if (!done.ok || done.data) return done.ok ? success(done.data!) : done
      const inherited = ctx.toolScope && Object.freeze({ ...ctx.toolScope })
      const child = this.smith.open({
        sessionId, requireExisting: false, agentId: request.role, traceId: ctx.origin.traceId, subTraceId: sessionId,
        tools, abortSignal: ctx.signal, ...(inherited && { captureToolScope: async () => success(inherited) }),
        systemPrompt: [profile.systemPrompt, request.systemPrompt].filter(Boolean).join("\n\n"),
        maxSteps: Math.min(profile.maxSteps, request.maxSteps ?? profile.maxSteps),
        allowAskUser: profile.allowAskUser ?? false,
        allowToolDiscovery: profile.allowToolDiscovery,
        currentModel: () => {
          const binding = selected?.data ?? profile.currentModel?.() ?? this.smith.model()
          return request.temperature === undefined ? binding : { ...binding, model: { ...binding.model, temperature: request.temperature } }
        },
        ...(profile.delegates?.length && lineage.length + 1 < this.maxDepth &&
          { delegation: this.delegation(profile.delegates, [...lineage, request.role]) })
      })
      // A retried call finds the child it started before. Continue that task instead of sending the request again.
      const state = done.data === null ? await child.state() : undefined
      let result: Result<TaskOutcome> = !state ? await child.send(request.task)
        : !state.ok ? state
        : state.data.status === "suspended" ? success({ status: "suspended", suspension: state.data.suspension })
        : state.data.status === "idle" ? failure("子 Agent 已停止，未给出最终回复")
        : await child.command({ kind: "resume" })
      while (result.ok && result.data.status === "suspended") {
        if (!this.options.handleSuspended || ctx.signal.aborted) {
          await child.command({ kind: "stop" })
          return failure("子 Agent 挂起，等待宿主处理：" + result.data.suspension.reason)
        }
        result = await this.options.handleSuspended(child, result.data, ctx.signal)
      }
      if (!result.ok) return result
      if (result.data.status !== "done") return failure("子 Agent 已停止")
      if (result.data.truncated) return failure("子 Agent 达到输出上限，部分回复：" + result.data.text)
      return success({ agentId: request.role, sessionId, subTraceId: sessionId, text: result.data.text })
    })
  }

  /** 每位发言者看到此前公开的回复；子 Agent 的工具历史留在各自的会话里。 */
  async discuss(topic: string, speakers: readonly string[], access: ToolAccess, signal: AbortSignal,
    traceId: string = crypto.randomUUID()): Promise<Result<AgentReport[]>> {
    const transcript: AgentReport[] = []
    for (const role of speakers) {
      const task = topic + "\n\n" + JSON.stringify(transcript.map(({ agentId, text }) => ({ speaker: agentId, text })))
      const reply = await this.dispatch(speakers, [], { role, task },
        { origin: { agentId: "host", traceId }, signal, access, childSessionId: "agent-" + crypto.randomUUID() })
      if (!reply.ok) return reply
      transcript.push(reply.data)
    }
    return success(transcript)
  }
}
