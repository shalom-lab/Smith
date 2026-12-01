import { z } from "zod"
import type { EventOrigin } from "../core/events.js"
import type { Result } from "../core/result.js"
import type { Answer, Ask } from "../tools/questions.js"
import type { Permission, ToolScope } from "../tools/registry.js"

export const spawnSchema = z.object({
  task: z.string().trim().min(1), role: z.string().trim().min(1),
  systemPrompt: z.string().trim().min(1).optional(), tools: z.array(z.string()).optional(),
  maxModelRequests: z.number().int().positive().optional(), temperature: z.number().min(0).max(2).optional()
}).strict()
export type SpawnRequest = z.infer<typeof spawnSchema>
export const spawnToolSchema = spawnSchema.partial().extend({
  tasks: z.array(spawnSchema).min(1).max(32).optional()
}).strict()
export type CallerPermissions = (name: string) => Permission
export interface AgentReport { agentId: string; sessionId: string; subTraceId: string; text: string }
export interface Delegation {
  roles: readonly string[]
  /** The host supplies the parent's task scope, including when dispatch waits for a pool slot. */
  spawn?(request: SpawnRequest, origin: EventOrigin, signal: AbortSignal, caller?: CallerPermissions, scope?: ToolScope): Promise<Result<AgentReport>>
  answer?(role: string, ask: Ask, origin: EventOrigin, signal: AbortSignal, caller?: CallerPermissions, scope?: ToolScope): Promise<Result<Answer[]>>
}
