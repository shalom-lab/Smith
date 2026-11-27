import { z } from "zod"
import { createResultParser } from "../core/result-schema.js"

export const toolCallSchema = z.object({ id: z.string().min(1), name: z.string().min(1), args: z.json() })
export const assistantMessageSchema = z.object({
  role: z.literal("assistant"), content: z.string(), calls: z.array(toolCallSchema).optional()
})
export const parseModelReply = createResultParser(assistantMessageSchema.extend({
  stopReason: z.enum(["complete", "length"]).optional()
}))
