import { z } from "zod"
import { compileJsonSchema } from "../core/json-schema.js"
import { success } from "../core/result.js"
import { messageImagesSchema, reasoningEffortSchema, type ModelCapabilities, type ModelConfig,
  type ModelRequest, type Reply, type ResponseFormat } from "../interfaces/model.js"
import type { Result } from "../interfaces/result.js"
import { modelFailure } from "./errors.js"
import { checkInput } from "./input.js"

const formatSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("json_object") }),
  z.strictObject({ type: z.literal("json_schema"), name: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    schema: z.record(z.string(), z.json()) })
])
const jsonObject = z.record(z.string(), z.json())

interface Output {
  format?: ResponseFormat
  validator?: z.ZodType
}

export function prepareOutput(model?: ModelConfig, capabilities?: ModelCapabilities): Result<Output> {
  if (capabilities?.outputModalities && !capabilities.outputModalities.includes("text"))
    return modelFailure("invalid_request", "当前模型不支持文本输出", 400)
  if (model?.reasoningEffort !== undefined) {
    if (!reasoningEffortSchema.safeParse(model.reasoningEffort).success)
      return modelFailure("invalid_request", "推理强度无效", 400)
    if (capabilities && !capabilities.reasoning)
      return modelFailure("invalid_request", "当前模型未启用推理强度设置", 400)
  }
  if (model?.responseFormat === undefined) return success({})
  if (capabilities && !capabilities.structuredOutput)
    return modelFailure("invalid_request", "当前模型未启用结构化输出", 400)
  try {
    const format = formatSchema.parse(model.responseFormat)
    if (format.type === "json_object") return success({ format })
    if (format.schema.type !== "object") return modelFailure("invalid_request", "结构化输出的根类型须为对象", 400)
    return success({ format, validator: compileJsonSchema(format.schema, true) })
  } catch {
    return modelFailure("invalid_request", "结构化输出格式无效或使用了不支持的 JSON Schema 约束", 400)
  }
}

export function prepareRequest(request: ModelRequest, capabilities?: ModelCapabilities): Result<Output> {
  if (!Array.isArray(request?.messages)) return modelFailure("invalid_request", "模型消息列表无效", 400)
  for (const message of request.messages) {
    if (!message || typeof message !== "object" || ("images" in message && message.role !== "user"))
      return modelFailure("invalid_request", "模型消息无效", 400)
    if (message.role !== "user") continue
    if (typeof message.content !== "string" || (message.images !== undefined && !messageImagesSchema.safeParse(message.images).success))
      return modelFailure("invalid_request", "图片输入无效", 400)
    if (capabilities) {
      const valid = checkInput(message.images ? { text: message.content, images: message.images } : message.content, capabilities)
      if (!valid.ok) return valid
    }
  }
  return prepareOutput(request.model, capabilities)
}

/** Only a final reply can satisfy a structured response contract. Never trust adapter-provided parsed data. */
export function validateReply(reply: Result<Reply>, output: Output): Result<Reply> {
  if (!reply.ok || !output.format) return reply
  if (reply.data.stopReason === "length") return modelFailure("invalid_response", "结构化回复已截断")
  if (reply.data.calls?.length) return reply
  try {
    const value: unknown = JSON.parse(reply.data.content)
    const parsed = jsonObject.safeParse(value)
    if (parsed.success && (!output.validator || output.validator.safeParse(value).success))
      return success({ ...reply.data, structured: parsed.data })
  } catch { /* Do not expose model content or validation details. */ }
  return modelFailure("invalid_response", "模型回复不符合要求的 JSON 对象格式")
}
