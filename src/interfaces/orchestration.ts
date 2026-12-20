import { z } from "zod"
import type { AgentRuntime } from "../runtime/agent.js"
import type { EventOrigin } from "./events.js"
import type { Result } from "./result.js"
import type { ModelBinding } from "./model.js"
import type { Outcome } from "./runtime.js"
import type { ToolScope, Ask, Answer, Permission, ToolGrants } from "./tools.js"

export const spawnSchema = z.object({
  task: z.string().trim().min(1), role: z.string().trim().min(1),
  systemPrompt: z.string().trim().min(1).optional(), tools: z.array(z.string()).optional(),
  maxModelRequests: z.number().int().positive().optional(), temperature: z.number().min(0).max(2).optional()
}).strict()

/** 委派给子 Agent 的任务说明，至少给出角色和要做的事。 */
export type SpawnRequest = z.infer<typeof spawnSchema>
/** 查询发起委派的一方对某个工具拥有什么权限，供编排器限制子任务授权。 */
export type CallerPermissions = (name: string) => Permission

/** 子 Agent 交回的结果，带上会话和子链路 ID，方便父任务定位这次执行。 */
export interface AgentReport { agentId: string; sessionId: string; subTraceId: string; text: string }

/** 运行时通过这个接口请求协作。宿主提供可用角色，并决定如何派发任务或取得回答。 */
export interface Delegation {
  roles: readonly string[]
  /** 宿主传递父任务的授权范围，即使子任务要排队，也要保留这份范围。 */
  spawn?(request: SpawnRequest, origin: EventOrigin, signal: AbortSignal, caller?: CallerPermissions, scope?: ToolScope): Promise<Result<AgentReport>>
  answer?(role: string, ask: Ask, origin: EventOrigin, signal: AbortSignal, caller?: CallerPermissions, scope?: ToolScope): Promise<Result<Answer[]>>
}

/** 一个角色的工作范围，由系统提示、工具授权、模型请求预算和可委派角色等共同决定。 */
export interface AgentRole {
  systemPrompt: string
  grants: ToolGrants
  maxModelRequests: number
  currentModel?: () => ModelBinding
  /** 此角色可以委派给哪些角色。无需再向下委派时可省略。 */
  delegates?: readonly string[]
  allowAskUser?: boolean
  /** 关闭后不提供 search_tools 和 expand_tool，也拒绝模型直接请求这两项。 */
  allowToolDiscovery?: boolean
  allowNetwork?: boolean
  allowDelete?: boolean
}

/** 配置多 Agent 的调度方式，包括可用角色、同时执行的任务数、排队上限及等待时的处理方式。 */
export interface OrchestratorOptions {
  roles: ReadonlyMap<string, AgentRole>
  /** Resolve the parent's selected model for roles without an explicit binding. */
  resolveModel?: (signal: AbortSignal) => Promise<Result<ModelBinding>>
  /** Use a short-lived session store for each child; only the report returns to its parent. */
  ephemeral?: boolean
  concurrency: number
  /** 顶层委派等待空位的数量上限。池已满时拒绝嵌套任务继续排队等待。 */
  maxQueued?: number
  maxDepth?: number
  handleWaiting?: (runtime: AgentRuntime, outcome: Extract<Outcome, { pending: unknown }>, signal: AbortSignal) => Promise<Result<Outcome>>
}
