import { z } from "zod"
import { failure } from "./result.js"
import { modelErrorKinds, type Result } from "../interfaces/result.js"

export const failedResultSchema = z.object({
  ok: z.literal(false), errorKind: z.enum(modelErrorKinds).optional().catch(undefined), code: z.number().refine(code => code !== 0),
  data: z.null(), msg: z.string(), notifyType: z.enum(["toast", "alert"])
})

export function resultSchema<T>(payload: z.ZodType<T>) {
  const succeeded = z.object({
    ok: z.literal(true), code: z.literal(0), data: payload, msg: z.string(), notifyType: z.literal("silent")
  }).refine(result => Object.hasOwn(result, "data"), { path: ["data"], message: "缺少 data 字段" })
  return z.discriminatedUnion("ok", [succeeded, failedResultSchema])
}

export function createResultParser<T>(payload: z.ZodType<T>) {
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
