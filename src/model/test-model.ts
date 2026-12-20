import { waitWithSignal } from "../core/abort.js"
import { modelFailure, abortedRequest, classifyModelError } from "./errors.js"
import { success } from "../core/result.js"
import { parseModelReply } from "./reply.js"
import type { Result } from "../interfaces/result.js"
import type { ModelBinding } from "../interfaces/model.js"

/** An explicit text-generation probe. It sends one request without session history or tools. */
export async function testModel(binding: Pick<ModelBinding, "model" | "adapter">, signal: AbortSignal): Promise<Result<void>> {
  try {
    // A business schema may require fields that a connectivity probe cannot produce.
    const model = binding.model.responseFormat ? { ...binding.model, responseFormat: undefined } : binding.model
    const raw = await waitWithSignal(signal, () => binding.adapter.generate({
      model, messages: [{ role: "user", content: "Reply with OK." }], tools: []
    }, signal))
    const reply = parseModelReply(raw, "LLMAdapter.generate")
    if (!reply.ok) {
      if (raw && raw.ok === false) return reply
      return modelFailure("invalid_response", "模型对话测试收到无效响应")
    }
    if (reply.data.stopReason === "length") return modelFailure("invalid_response", "模型对话测试的回复被截断")
    if (reply.data.calls?.length || !reply.data.content.trim()) return modelFailure("invalid_response", "模型对话测试未收到完整的纯文本回复")
    return success(undefined)
  } catch (error) {
    return signal.aborted ? abortedRequest(signal) : modelFailure(classifyModelError(error), "模型对话测试失败")
  }
}
