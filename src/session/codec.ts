import { z } from "zod"
import { failure, success, type Result } from "../core/result.js"
import type { JsonValue } from "../storage/storage.js"
import { askSchema } from "../tools/questions.js"
import { failedResultSchema } from "../core/result-schema.js"
import { assistantMessageSchema, toolCallSchema as toolCall } from "../model/reply.js"
import type { Session } from "./store.js"
import { expectedModelSchema } from "./inbox.js"
import { contextUsageSnapshotSchema } from "./context-usage.js"
import { toolScopeSchema } from "../tools/registry.js"

const toolResult = z.discriminatedUnion("ok", [
  // Older Web Storage records omitted data when a tool succeeded without a payload.
  z.object({ ok: z.literal(true), code: z.literal(0), data: z.json().default(null),
    msg: z.string(), notifyType: z.literal("silent") }),
  failedResultSchema
])
export const storedMessageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: z.string() }),
  z.object({ role: z.literal("user"), content: z.string(), steer: z.literal(true).optional() }),
  assistantMessageSchema,
  z.object({ role: z.literal("tool"), callId: z.string(), result: toolResult })
])
export const pendingQuestionSchema = askSchema.extend({ callId: z.string() })
export const pendingApprovalSchema = z.object({
  approvalId: z.string(), call: toolCall, preview: z.string(), preconditionToken: z.string()
})
const session = z.object({
  contextUsage: contextUsageSnapshotSchema.optional().catch(undefined),
  taskId: z.string().optional(),
  toolScope: toolScopeSchema.optional(),
  expectedModel: expectedModelSchema.optional(),
  consumedInputIds: z.array(z.string()).optional(),
  operationId: z.string().optional(),
  pendingOperations: z.array(z.object({ operationId: z.string(), call: toolCall, historyIndex: z.number().int().nonnegative(),
    executionId: z.string().optional(), toolScope: toolScopeSchema.optional(),
    retryCallId: z.string().optional(), retryOperationId: z.string().optional() })).optional(),
  origin: z.object({ agentId: z.string(), traceId: z.string(), subTraceId: z.string().optional() }).optional(),
  prompt: z.string(),
  history: z.array(storedMessageSchema),
  updatedAt: z.number().optional(),
  messageIds: z.array(z.string().min(1)).optional(),
  expanded: z.array(z.string()),
  pending: pendingQuestionSchema.nullable(),
  approval: pendingApprovalSchema.nullish(),
  denied: z.array(z.string()).optional(),
  inFlight: toolCall.nullish(),
  remaining: z.array(toolCall),
  rounds: z.number().int().nonnegative(),
  active: z.boolean()
})

export function decodeSession(value: JsonValue): Result<Session | null> {
  if (value === null) return success(null)
  const parsed = session.safeParse(value)
  if (!parsed.success) return failure("无法读取会话，存储数据与会话格式不符：" + parsed.error.message)
  if (parsed.data.contextUsage === undefined) delete parsed.data.contextUsage
  return success(parsed.data)
}
