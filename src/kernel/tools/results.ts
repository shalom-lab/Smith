import { z } from "zod"
import { createResultParser, failedResultSchema, resultSchema } from "../result-schema.js"
import { failure, success } from "../result.js"
import { toJsonValue } from "../storage/storage.js"
import { TOOL_ERRORS } from "../../interfaces/tools.js"
import type { Result } from "../../interfaces/result.js"

export { createResultParser as createToolResultParser }

// Only tool values cross the model/history boundary. Other Result<T> values can carry live host objects.
const toolData = z.unknown().transform((value, ctx) => {
  if (value === undefined) return undefined
  const json = toJsonValue(value)
  if (json.ok) return json.data
  ctx.addIssue({ code: "custom", message: json.msg })
  return z.NEVER
})

const parseData = createResultParser(toolData)
export function parseToolResult(raw: unknown, source: string): Result<unknown> {
  const parsed = parseData(raw, source)
  return parsed.ok || failedResultSchema.safeParse(raw).success ? parsed : failure(parsed.msg, TOOL_ERRORS.failed)
}

// Preserve the exact preview and token the tool supplied, including meaningful whitespace.
const nonBlank = z.string().refine(text => text.trim().length > 0)
export const parsePreviewResult = createResultParser(z.object({ preview: nonBlank, preconditionToken: nonBlank }))
export const parseOutcomeResult = createResultParser(z.discriminatedUnion("status", [
  z.object({ status: z.literal("completed"), result: resultSchema(toolData) }),
  z.object({ status: z.literal("not_completed") }), z.object({ status: z.literal("unknown") })
]))

/** 单次工具结果进入历史前的字符上限。超出时截断，并提示模型缩小范围。 */
export const MAX_RESULT_CHARS = 32_000

export function capResult(result: Result<unknown>, limit = MAX_RESULT_CHARS): Result<unknown> {
  if (!result.ok || result.data === undefined) return result
  const text = JSON.stringify(result.data)
  if (text.length <= limit) return result
  return success({ truncated: true, text: text.slice(0, limit),
    hint: `结果有 ${text.length} 个字符，超过 ${limit} 的上限，已截断。请缩小范围或分页读取。` })
}
