import { z } from "zod"
import { failure, success, type Result } from "../core/result.js"
import type { JsonValue } from "../storage/storage.js"
import { askSchema } from "../tools/questions.js"
import type { Session } from "./store.js"

const toolCall = z.object({ id: z.string(), name: z.string(), args: z.json() })
const toolResult = z.discriminatedUnion("ok", [
  // Older Web Storage records omitted data when a tool succeeded without a payload.
  z.object({ ok: z.literal(true), code: z.literal(0), data: z.json().default(null),
    msg: z.string(), notifyType: z.literal("silent") }),
  z.object({ ok: z.literal(false), code: z.number(), data: z.null(),
    msg: z.string(), notifyType: z.enum(["toast", "alert"]) })
])
export const storedMessageSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("system"), content: z.string() }),
  z.object({ role: z.literal("user"), content: z.string(), steer: z.literal(true).optional() }),
  z.object({ role: z.literal("assistant"), content: z.string(), calls: z.array(toolCall).optional() }),
  z.object({ role: z.literal("tool"), callId: z.string(), result: toolResult })
])
const session = z.object({
  taskId: z.string().optional(),
  consumedInputIds: z.array(z.string()).optional(),
  operationId: z.string().optional(),
  pendingOperations: z.array(z.object({ operationId: z.string(), call: toolCall, historyIndex: z.number().int().nonnegative() })).optional(),
  origin: z.object({ agentId: z.string(), traceId: z.string(), subTraceId: z.string().optional() }).optional(),
  prompt: z.string(),
  history: z.array(storedMessageSchema),
  updatedAt: z.number().optional(),
  messageIds: z.array(z.string().min(1)).optional(),
  expanded: z.array(z.string()),
  pending: askSchema.extend({ callId: z.string() }).nullable(),
  approval: z.object({ approvalId: z.string(), call: toolCall, preview: z.string(),
    preconditionToken: z.string() }).nullish(),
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
  return success(parsed.data)
}
