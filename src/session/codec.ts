import { z } from "zod"
import { failedResultSchema } from "../kernel/result-schema.js"
import { assistantMessageSchema } from "../kernel/model/reply.js"
import { contextUsageSnapshotSchema } from "../interfaces/session.js"
import { queuedMessageSchema } from "../interfaces/persistence.js"
import { approvalRuleSchema } from "../interfaces/tools.js"
import { taskCheckpointSchema, unverifiedOperationSchema } from "../interfaces/task.js"

const id = z.string().min(1)
const count = z.int().nonnegative()

const toolResult = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), code: z.literal(0), data: z.unknown().default(null), msg: z.string(), notifyType: z.literal("silent") }),
  failedResultSchema
])

/** 历史中的一条消息，带稳定 ID。 */
export const storedMessageSchema = z.discriminatedUnion("role", [
  z.object({ id, role: z.literal("system"), content: z.string() }),
  z.object({ id, role: z.literal("user"), content: z.string(), steer: z.literal(true).optional(), retry: z.literal(true).optional() }),
  assistantMessageSchema.extend({ id, stopReason: z.enum(["complete", "length", "stopped"]).optional() }),
  z.object({ id, role: z.literal("tool"), callId: z.string(), result: toolResult })
])

/** 历史按固定大小封存成页。头记录只保留最近不超过一页的消息。 */
export const PAGE_SIZE = 32

/**
 * 会话头记录：对话尾部、任务、待核实操作、审批规则和输入队列。
 * offset 是已封存的消息数，等于页数乘以 PAGE_SIZE；generation 标识当前这组页，整体重写时更换。
 */
export const headSchema = z.strictObject({
  format: z.literal(2),
  progress: z.strictObject({ turns: count, steps: count }).optional(),
  prompt: z.string(),
  tail: z.array(storedMessageSchema).max(PAGE_SIZE),
  offset: count.refine(offset => offset % PAGE_SIZE === 0, "已封存消息数应是整页"),
  generation: id,
  task: taskCheckpointSchema.nullable(),
  unverified: z.array(unverifiedOperationSchema),
  approvalRules: z.array(approvalRuleSchema),
  contextUsage: contextUsageSnapshotSchema.optional(),
  queue: z.array(queuedMessageSchema),
  updatedAt: count
})
export type Head = z.infer<typeof headSchema>

export const pageSchema = z.array(storedMessageSchema).length(PAGE_SIZE)
