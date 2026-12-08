import { describe, failure, success } from "../../kernel/result.js"
import type { Smith, SmithSessionOptions } from "../../smith.js"
import type { AgentRuntime } from "../../kernel/runtime/agent.js"
import type { Result } from "../../interfaces/result.js"
import type { EventOrigin } from "../../interfaces/events.js"
import type { Outcome } from "../../interfaces/runtime.js"
import type { Answer, ToolScope, Grant } from "../../interfaces/tools.js"
import {
  type SpawnRequest, spawnSchema, type AgentRole, type AgentReport, type CallerPermissions,
  type Delegation
} from "../../interfaces/orchestration.js"
import { validateAnswers } from "../../kernel/tools/questions.js"

type Grants = NonNullable<SmithSessionOptions["grants"]>
export type { AgentRole } from "../../interfaces/orchestration.js"
export {
  spawnSchema, spawnToolSchema, type SpawnRequest, type CallerPermissions, type AgentReport, type Delegation
} from "../../interfaces/orchestration.js"

/** 配置多 Agent 的调度方式，包括可用角色、同时执行的任务数、排队上限及等待时的处理方式。 */
export interface OrchestratorOptions {
  roles: ReadonlyMap<string, AgentRole>
  concurrency: number
  /** 顶层委派等待空位的数量上限。池已满时拒绝嵌套任务继续排队等待。 */
  maxQueued?: number
  maxDepth?: number
  handleWaiting?: (runtime: AgentRuntime, outcome: Extract<Outcome, { pending: unknown }>, signal: AbortSignal) => Promise<Result<Outcome>>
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

function narrow(parent: Grants, role: Grants, requested?: readonly string[], caller?: CallerPermissions): Grants {
  const allowed = requested && new Set(requested)
  const normalized = (grant: Grant) => typeof grant === "string" ? { permission: "allow" as const, visibility: grant } : grant
  return { get(name, registrationId) {
    const outer = parent.get(name, registrationId), inner = role.get(name, registrationId)
    if (!outer || !inner || allowed && !allowed.has(name)) return undefined
    const a = normalized(outer), b = normalized(inner)
    const ceiling = caller?.(name)
    if (a.permission === "deny" || b.permission === "deny" || ceiling === "deny") return undefined
    const visibility = a.visibility === "internal" || b.visibility === "internal" ? "internal" :
      a.visibility === "discoverable" || b.visibility === "discoverable" ? "discoverable" : "resident"
    return { visibility, permission: a.permission === "ask" || b.permission === "ask" || ceiling === "ask" ? "ask" : "allow" }
  } }
}

/** The host registers bounded role profiles. Model arguments can only reduce their authority. */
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

  delegation(parent: Grants, roles: readonly string[], lineage: readonly string[] = []): Delegation {
    const initialRoles = [...new Set(roles)]
    const allowed = (role: string) => initialRoles.includes(role) && roles.includes(role)
    const ancestors = [...lineage]
    const spawn: NonNullable<Delegation["spawn"]> = (request, origin, signal, caller, scope) =>
      this.dispatch(parent, allowed, ancestors, request, origin, signal, caller, scope)
    return {
      get roles() { return initialRoles.filter(role => roles.includes(role)) }, spawn,
      async answer(role, ask, origin, signal, caller, scope) {
        const task = "回答以下问题。仅输出 JSON 答案数组，每项含 questionId，文本用 text，选择用 optionIds，可选 otherText。\n" +
          JSON.stringify({ questions: ask.questions, ...(ask.context && { context: ask.context }) })
        const report = await spawn({ role, task }, origin, signal, caller, scope)
        if (!report.ok) return report
        try {
          const answers: Answer[] = JSON.parse(report.data.text)
          if (!Array.isArray(answers)) return failure("回答者未返回答案数组")
          return validateAnswers(ask, answers)
        } catch { return failure("回答者返回的 JSON 答案无效") }
      }
    }
  }

  private dispatch(parent: Grants, allowed: (role: string) => boolean, lineage: readonly string[], input: SpawnRequest,
    origin: EventOrigin, signal: AbortSignal, caller?: CallerPermissions, scope?: ToolScope): Promise<Result<AgentReport>> {
    const parsed = spawnSchema.safeParse(input)
    if (!parsed.success) return Promise.resolve(failure(parsed.error.message))
    const request = parsed.data
    if (!this.options.roles.has(request.role) || !allowed(request.role) || lineage.includes(request.role) || lineage.length >= this.maxDepth) {
      return Promise.resolve(failure("该角色不在本次委派范围内"))
    }
    const inherited = scope && Object.freeze({ ...scope })
    return this.pool.run(lineage.length > 0, signal, async () => {
      const profile = this.options.roles.get(request.role)
      if (!profile || !allowed(request.role)) return failure("该角色不在本次委派范围内")
      const grants = narrow(parent, profile.grants, request.tools, caller)
      const sessionId = crypto.randomUUID(), subTraceId = crypto.randomUUID()
      const child = this.smith.open({
        sessionId, requireExisting: false, agentId: request.role, subTraceId, traceId: origin.traceId, grants, abortSignal: signal,
        ...(inherited && { captureToolScope: async () => success(inherited) }),
        systemPrompt: [profile.systemPrompt, request.systemPrompt].filter(Boolean).join("\n\n"),
        maxModelRequests: Math.min(profile.maxModelRequests, request.maxModelRequests ?? profile.maxModelRequests),
        allowAskUser: profile.allowAskUser ?? false,
        allowNetwork: profile.allowNetwork, allowDelete: profile.allowDelete,
        currentModel: () => {
          const binding = profile.currentModel?.() ?? this.smith.model()
          return request.temperature === undefined ? binding : { ...binding, model: { ...binding.model, temperature: request.temperature } }
        },
        delegation: profile.delegates?.length && lineage.length + 1 < this.maxDepth
          ? this.delegation(grants, profile.delegates, [...lineage, request.role]) : undefined
      })
      let result = await child.run(request.task)
      if (result.ok && "pending" in result.data) {
        // A waiting child has already released its runtime controller. Close its
        // durable pending call even when the host abandons the interaction.
        let cancel!: () => void
        const aborted = new Promise<Result<Outcome>>(resolve => {
          cancel = () => resolve(failure("子 Agent 等待已取消"))
        })
        signal.addEventListener("abort", cancel, { once: true })
        try {
          while (result.ok && "pending" in result.data) {
            signal.throwIfAborted()
            if (!this.options.handleWaiting) return failure("子 Agent 等待宿主处理：" + result.data.status)
            result = await Promise.race([this.options.handleWaiting(child, result.data, signal), aborted])
          }
        } finally {
          signal.removeEventListener("abort", cancel)
          await child.stop()
        }
      }
      if (!result.ok) return result
      if (result.data.status === "truncated") return failure("子 Agent 达到输出上限，部分回复：" + result.data.text)
      if (result.data.status !== "done") return failure("子 Agent 尚未完成")
      return success({ agentId: request.role, sessionId, subTraceId, text: result.data.text })
    })
  }

  /** Each speaker sees the recorded public replies; child tool history stays in its own session. */
  async discuss(topic: string, speakers: readonly string[], grants: Grants, signal: AbortSignal,
    traceId: string = crypto.randomUUID()): Promise<Result<AgentReport[]>> {
    const transcript: AgentReport[] = []
    for (const role of speakers) {
      const task = topic + "\n\n" + JSON.stringify(transcript.map(({ agentId, text }) => ({ speaker: agentId, text })))
      const reply = await this.dispatch(grants, name => speakers.includes(name), [], { role, task }, { agentId: "host", traceId }, signal)
      if (!reply.ok) return reply
      transcript.push(reply.data)
    }
    return success(transcript)
  }
}
