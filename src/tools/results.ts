import { z } from "zod"
import { failure, type Result } from "../core/result.js"
import { toJsonValue } from "../storage/storage.js"

const failedResult = z.object({
  ok: z.literal(false), code: z.number().refine(code => code !== 0),
  data: z.null(), msg: z.string(), notifyType: z.enum(["toast", "alert"])
})

function resultSchema<T>(payload: z.ZodType<T>) {
  const succeeded = z.object({
    ok: z.literal(true), code: z.literal(0), data: payload, msg: z.string(), notifyType: z.literal("silent")
  }).refine(result => Object.hasOwn(result, "data"), { path: ["data"], message: "缺少 data 字段" })
  return z.discriminatedUnion("ok", [succeeded, failedResult])
}

// Only tool values cross the model/history boundary. Other Result<T> values can carry live host objects.
const toolData = z.unknown().transform((value, ctx) => {
  if (value === undefined) return undefined
  const json = toJsonValue(value)
  if (json.ok) return json.data
  ctx.addIssue({ code: "custom", message: json.msg })
  return z.NEVER
})

export function createToolResultParser<T>(payload: z.ZodType<T>) {
  const schema = resultSchema(payload)
  return (raw: unknown, source: string): Result<T> => {
    try {
      const parsed = schema.safeParse(raw)
      if (parsed.success) return parsed.data
      const field = parsed.error.issues[0]?.path.join(".")
      return failure(`${source} 返回的 Result 无效${field ? "，请检查 " + field : ""}`)
    } catch {
      return failure(`${source} 返回的 Result 无法读取`)
    }
  }
}

export const parseToolResult = createToolResultParser(toolData)
export const parsePreHookResult = createToolResultParser(z.boolean())

// Preserve the exact preview and token the tool supplied, including meaningful whitespace.
const nonBlank = z.string().refine(text => text.trim().length > 0)
export const parsePreviewResult = createToolResultParser(z.object({ preview: nonBlank, preconditionToken: nonBlank }))
export const parseOutcomeResult = createToolResultParser(z.discriminatedUnion("status", [
  z.object({ status: z.literal("completed"), result: resultSchema(toolData) }),
  z.object({ status: z.literal("not_completed") }), z.object({ status: z.literal("unknown") })
]))
