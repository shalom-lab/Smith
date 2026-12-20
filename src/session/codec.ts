import { storedSelection } from "../storage/model-selection.js"
import { checkCheckpoint } from "./checkpoint.js"
import { z } from "zod"
import { failure, success } from "../core/result.js"
import { failedResultSchema } from "../core/result-schema.js"
import { assistantMessageSchema, toolCallSchema as toolCall } from "../model/reply.js"
import type { Result } from "../interfaces/result.js"
import type { JsonValue } from "../interfaces/storage.js"
import {
  agentModeSchema, contextUsageSnapshotSchema, expectedModelSchema, pendingQuestionSchema, type Session
} from "../interfaces/session.js"
import { messageImagesSchema } from "../interfaces/model.js"
import { toolScopeSchema } from "../interfaces/tools.js"

export { pendingQuestionSchema, type Pending } from "../interfaces/session.js"

const toolResult = z.discriminatedUnion("ok", [
  // Older Web Storage records omitted data when a tool succeeded without a payload.
  z.object({ ok: z.literal(true), code: z.literal(0), data: z.json().default(null),
    msg: z.string(), notifyType: z.literal("silent") }),
  failedResultSchema
])
export const storedMessageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: z.string() }),
  z.object({ role: z.literal("user"), content: z.string(), images: messageImagesSchema.optional(), steer: z.literal(true).optional(), retry: z.literal(true).optional() }),
  assistantMessageSchema,
  z.object({ role: z.literal("tool"), callId: z.string(), result: toolResult })
])
export const pendingApprovalSchema = z.object({
  inputKey: z.string().optional(), kind: z.enum(["invocation", "conditional"]).optional(),
  approvalId: z.string(), call: toolCall, preview: z.string(), preconditionToken: z.string()
})
const session = z.object({
  mode: agentModeSchema.optional(),
  contextUsage: z.preprocess(storedSelection, contextUsageSnapshotSchema).optional().catch(undefined),
  taskId: z.string().optional(),
  toolScope: toolScopeSchema.optional(),
  expectedModel: z.preprocess(storedSelection, expectedModelSchema).optional(),
  consumedInputIds: z.array(z.string()).optional(),
  operationId: z.string().optional(),
  pendingOperations: z.array(z.object({ operationId: z.string(), call: toolCall, historyIndex: z.number().int().nonnegative(),
    executionId: z.string().optional(), toolScope: toolScopeSchema.optional(),
    retryCallId: z.string().optional(), retryOperationId: z.string().optional(), retryVerified: z.boolean().optional() })).optional(),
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
  return checkCheckpoint(parsed.data)
}
