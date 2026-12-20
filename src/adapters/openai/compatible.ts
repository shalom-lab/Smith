import { prepareRequest, validateReply } from "../../kernel/model/features.js"
import { abortedRequest, modelFailure } from "../../kernel/model/errors.js"
import { modelMessage } from "../../kernel/model/adapter.js"
import { z } from "zod"
import { failure, success } from "../../kernel/result.js"
import { OpenAITransport, ModelResponseError, isEventStream, readJson, readSseData, hasProviderError, providerFailure } from "./transport.js"
import type { Result } from "../../interfaces/result.js"
import type { LLMAdapter, Message, ModelConfig, ModelRequest, Reply, ToolCall } from "../../interfaces/model.js"
export type { OpenAICompatibleOptions } from "./transport.js"

const textField = z.string().nullish()
const callPart = z.object({
  index: z.number().int().nonnegative().optional(), id: z.string().optional(), type: z.literal("function").optional(),
  function: z.object({ name: z.string().optional(), arguments: z.string().optional() }).optional()
})
const message = z.object({
  role: z.literal("assistant").optional(), content: textField, reasoning_content: textField, refusal: textField, tool_calls: z.array(callPart).optional()
})
const usage = z.object({ prompt_tokens: z.int().nonnegative(), completion_tokens: z.int().nonnegative() })
  .transform(raw => ({ inputTokens: raw.prompt_tokens, outputTokens: raw.completion_tokens }))
const choices = z.object({ usage: usage.optional().catch(undefined), choices: z.array(z.object({
  index: z.literal(0).optional(), message: message.optional(), delta: message.optional(), finish_reason: textField
})).max(1) })

function wireMessage(source: Message, scope: string | undefined) {
  const msg = modelMessage(source)
  if (msg.role === "tool") return { role: msg.role, tool_call_id: msg.callId, content: JSON.stringify(msg.result) }
  if (msg.role === "user" && msg.images) return { role: msg.role, content: [
    ...(msg.content ? [{ type: "text", text: msg.content }] : []),
    ...msg.images.map(({ url, detail = "auto" }) => ({ type: "image_url", image_url: { url, detail } }))
  ] }
  const reasoning = msg.role === "assistant" && msg.continuation && msg.continuation.scope === scope &&
    typeof msg.continuation.data === "string" ? { reasoning_content: msg.continuation.data } : {}
  if (msg.role === "assistant" && msg.calls?.length) {
    return { role: msg.role, content: msg.content || null, ...reasoning, tool_calls: msg.calls.map(call => ({
      id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) }
    })) }
  }
  return { role: msg.role, content: msg.content, ...reasoning }
}

class Completion {
  private refused = false
  private usage?: Reply["usage"]
  private content = ""
  private reasoning?: string
  private reason?: string
  private readonly calls = new Map<number, { id: string; name: string; args: string }>()

  append(payload: unknown, stream: boolean, onText?: (text: string) => void) {
    const parsed = choices.safeParse(payload)
    if (!parsed.success) throw new ModelResponseError("模型响应格式无效")
    if (parsed.data.usage) this.usage = parsed.data.usage
    const choice = parsed.data.choices[0]
    if (!choice && stream) return // Optional usage-only chunk.
    const part = stream ? choice?.delta : choice?.message
    if (!choice || !part || this.reason || (!stream && part.role !== "assistant")) throw new ModelResponseError("模型响应缺少有效消息")
    if (part.refusal != null) this.refused = true
    const text = (part.content ?? "") + (part.refusal ?? "")
    if (part.reasoning_content != null) this.reasoning = (this.reasoning ?? "") + part.reasoning_content
    this.content += text
    if (text) onText?.(text)
    for (const [position, fragment] of (part.tool_calls ?? []).entries()) {
      const index = stream ? fragment.index : position
      if (index === undefined) throw new ModelResponseError("模型工具调用缺少索引")
      const call = this.calls.get(index) ?? { id: "", name: "", args: "" }
      call.id += fragment.id ?? ""
      call.name += fragment.function?.name ?? ""
      call.args += fragment.function?.arguments ?? ""
      this.calls.set(index, call)
    }
    if (choice.finish_reason != null) this.reason = choice.finish_reason
  }

  finish(scope: string | undefined, structured: boolean): Result<Reply> {
    if (structured && this.refused) return failure("模型拒绝了结构化输出请求")
    const reply: Reply = { role: "assistant", content: this.content, stopReason: "complete" }
    if (this.usage) reply.usage = this.usage
    if (this.reason === "length") return success({ ...reply, stopReason: "length" })
    if (this.reason !== "stop" && this.reason !== "tool_calls") return failure("模型回复未正常结束")
    if ((this.reason === "tool_calls") !== (this.calls.size > 0)) return failure("模型工具调用与结束标记不一致")
    if (!this.calls.size && !this.content.trim()) return failure("模型没有返回正文或工具调用")
    if (this.calls.size) {
      const calls: ToolCall[] = []
      const callIds = new Set<string>()
      for (let index = 0; index < this.calls.size; index++) {
        const call = this.calls.get(index)
        if (!call?.id.trim() || !call.name.trim() || callIds.has(call.id)) return failure("模型工具调用标识无效")
        let args: ToolCall["args"]
        try { args = JSON.parse(call.args) } catch { return failure("模型工具参数不是合法 JSON") }
        if (!args || typeof args !== "object" || Array.isArray(args)) return failure("模型工具参数必须为对象")
        callIds.add(call.id)
        calls.push({ id: call.id, name: call.name, args })
      }
      reply.calls = calls
    }
    if (scope && this.reasoning !== undefined) reply.continuation = { scope, data: this.reasoning }
    return success(reply)
  }
}

export class OpenAICompatibleAdapter extends OpenAITransport implements LLMAdapter {
  continuationScope(model?: ModelConfig) {
    return JSON.stringify(["chat-completions", this.options.baseUrl.replace(/\/+$/, ""),
      model?.providerId ?? "", model?.modelId ?? this.options.modelId ?? ""])
  }

  async generate(request: ModelRequest, signal: AbortSignal, onTextDelta?: (text: string) => void): Promise<Result<Reply>> {
    if (signal.aborted) return abortedRequest(signal)
    const model = request?.model?.modelId ?? this.options.modelId
    if (typeof model !== "string" || !model.trim()) return modelFailure("configuration", "缺少模型名称")
    const prepared = prepareRequest(request, this.options.capabilities)
    if (!prepared.ok) return prepared
    const { format } = prepared.data
    const effort = request.model?.reasoningEffort
    const stream = this.options.stream ?? Boolean(onTextDelta)
    if (format) onTextDelta = undefined
    const scope = request.tools.length ? this.continuationScope(request.model) : undefined
    const result = await this.request<Reply>("/chat/completions", signal, async (response, active) => {
      const output = new Completion()
      if (isEventStream(response, stream)) {
        for await (const frame of readSseData(response, active)) {
          if (frame === "[DONE]") break
          const payload: unknown = JSON.parse(frame)
          if (hasProviderError(payload)) return providerFailure(payload)
          output.append(payload, true, onTextDelta)
        }
      } else {
        const payload = await readJson(response, active)
        if (hasProviderError(payload)) return providerFailure(payload)
        output.append(payload, false, onTextDelta)
      }
      return output.finish(scope, !!format)
    }, () => JSON.stringify({
      stream_options: stream && (this.options.includeStreamUsage ?? new URL(this.options.baseUrl).origin === "https://api.openai.com")
        ? { include_usage: true } : undefined,
      model, stream, messages: request.messages.map(msg => wireMessage(msg, scope)),
      reasoning_effort: effort,
      response_format: format?.type === "json_schema"
        ? { type: format.type, json_schema: { name: format.name, schema: format.schema, strict: true } } : format,
      temperature: request.model?.temperature, top_p: request.model?.topP,
      [this.options.maxTokensField ?? (new URL(this.options.baseUrl).origin === "https://api.deepseek.com" ? "max_tokens" : "max_completion_tokens")]: request.model?.maxTokens,
      tools: request.tools.length ? request.tools.map(tool => ({
        type: "function", function: { name: tool.name, description: tool.description, parameters: tool.inputSchema }
      })) : undefined
    }))
    return validateReply(result, prepared.data)
  }
}
