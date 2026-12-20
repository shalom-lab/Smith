import { z } from "zod"
import type { EventOrigin } from "./events.js"
import type { Result } from "./result.js"
import type { ModelBinding } from "./model.js"
import type { Ask, Answer, OperationOutcome, ToolAccess, ToolGrantRules, ToolScope } from "./tools.js"

export const spawnSchema = z.object({
  task: z.string().trim().min(1), role: z.string().trim().min(1),
  systemPrompt: z.string().trim().min(1).optional(), tools: z.array(z.string()).optional(),
  maxSteps: z.number().int().positive().optional(), temperature: z.number().min(0).max(2).optional()
}).strict()

/** spawn_agent 的参数：单项任务，或一次并行派发的一组任务。 */
export const spawnToolSchema = spawnSchema.partial().extend({
  tasks: z.array(spawnSchema).min(1).max(32).optional()
}).strict()

/** 委派给子 Agent 的任务说明，至少给出角色和要做的事。 */
export type SpawnRequest = z.infer<typeof spawnSchema>

/** 子 Agent 交回的结果，带上会话和子链路 ID，方便父任务定位这次执行。 */
export interface AgentReport { agentId: string; sessionId: string; subTraceId: string; text: string }

/** 发起委派的父任务：事件来源、取消信号、父任务的工具授权和授权范围。 */
export interface DelegationContext {
  readonly origin: EventOrigin
  readonly signal: AbortSignal
  /** 子任务的授权不能超过父任务。 */
  readonly access: ToolAccess
  readonly toolScope?: ToolScope
  /** 子会话的 ID，由父调用的 operationId 推出，核实时据此找到子会话。 */
  readonly childSessionId: string
}

/** 运行时通过这个接口请求协作。宿主提供可用角色，并决定如何派发任务或取得回答。 */
export interface Delegation {
  readonly roles: readonly string[]
  spawn?(request: SpawnRequest, context: DelegationContext): Promise<Result<AgentReport>>
  answer?(role: string, ask: Ask, context: DelegationContext): Promise<Result<Answer[]>>
  /** 父任务停止或崩溃后，按子会话 ID 核实子任务是否已经完成。 */
  outcome?(request: SpawnRequest, childSessionId: string, signal: AbortSignal): Promise<Result<OperationOutcome>>
}

/** 一个角色的工作范围，由系统提示、工具授权、步数预算和可委派角色等共同决定。 */
export interface AgentRole {
  systemPrompt: string
  grants: ToolGrantRules
  maxSteps: number
  currentModel?: () => ModelBinding
  /** 此角色可以委派给哪些角色。无需再向下委派时可省略。 */
  delegates?: readonly string[]
  allowAskUser?: boolean
  /** 关闭后不提供 search_tools 和 expand_tool，也拒绝模型直接请求这两项。 */
  allowToolDiscovery?: boolean
  allowNetwork?: boolean
  allowDelete?: boolean
}
