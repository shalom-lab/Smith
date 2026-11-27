import { z } from "zod"
import { createResultParser, resultSchema } from "../core/result-schema.js"
import { toJsonValue } from "../storage/storage.js"

export { createResultParser as createToolResultParser }

// Only tool values cross the model/history boundary. Other Result<T> values can carry live host objects.
const toolData = z.unknown().transform((value, ctx) => {
  if (value === undefined) return undefined
  const json = toJsonValue(value)
  if (json.ok) return json.data
  ctx.addIssue({ code: "custom", message: json.msg })
  return z.NEVER
})

export const parseToolResult = createResultParser(toolData)
export const parsePreHookResult = createResultParser(z.boolean())

// Preserve the exact preview and token the tool supplied, including meaningful whitespace.
const nonBlank = z.string().refine(text => text.trim().length > 0)
export const parsePreviewResult = createResultParser(z.object({ preview: nonBlank, preconditionToken: nonBlank }))
export const parseOutcomeResult = createResultParser(z.discriminatedUnion("status", [
  z.object({ status: z.literal("completed"), result: resultSchema(toolData) }),
  z.object({ status: z.literal("not_completed") }), z.object({ status: z.literal("unknown") })
]))
