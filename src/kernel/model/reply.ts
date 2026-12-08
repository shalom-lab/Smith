import { z } from "zod"
import { createResultParser } from "../result-schema.js"
import type { JsonValue } from "../../interfaces/storage.js"

export const toolCallSchema = z.object({ id: z.string().min(1), name: z.string().min(1), args: z.json() as unknown as z.ZodType<JsonValue> })
export const assistantMessageSchema = z.object({
  role: z.literal("assistant"), content: z.string(), calls: z.array(toolCallSchema).optional(),
  stopReason: z.enum(["complete", "length"]).optional(),
  continuation: z.object({ scope: z.string().min(1), data: z.json() as unknown as z.ZodType<JsonValue> }).optional()
})
export const parseModelReply = createResultParser(assistantMessageSchema.extend({
  usage: z.object({ inputTokens: z.int().nonnegative(), outputTokens: z.int().nonnegative() }).optional()
}))
