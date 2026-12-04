import { waitWithSignal } from "../core/abort.js"
import { failure, success } from "../core/result.js"
import { parseModelReply } from "./reply.js"
import type { Result } from "../interfaces/result.js"
import type { ModelBinding } from "../interfaces/model.js"

/** An explicit text-generation probe. It sends one request without session history or tools. */
export async function testModel(binding: Pick<ModelBinding, "model" | "adapter">, signal: AbortSignal): Promise<Result<void>> {
  try {
    const raw = await waitWithSignal(signal, () => binding.adapter.generate({
      model: binding.model, messages: [{ role: "user", content: "Reply with OK." }], tools: []
    }, signal))
    const reply = parseModelReply(raw, "LLMAdapter.generate")
    if (!reply.ok) return reply
    if (reply.data.stopReason === "length") return failure("模型对话测试的回复被截断")
    if (reply.data.calls?.length || !reply.data.content.trim()) return failure("模型对话测试未收到完整的纯文本回复")
    return success(undefined)
  } catch {
    return failure(signal.aborted ? "模型对话测试已取消或超时" : "模型对话测试失败")
  }
}
