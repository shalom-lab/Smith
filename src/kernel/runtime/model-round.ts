import { waitWithSignal } from "../abort.js"
import { failure, success } from "../result.js"
import { measureContextUsage } from "../model/context-usage.js"
import { parseModelReply } from "../model/reply.js"
import { publishContextUsage } from "../session/context-usage.js"
import { finalModelRequest } from "./model-request.js"
import { emitContextReady, emitRuntime, emitRuntimeEvent, type RuntimeEventSource } from "./services.js"
import type { Result } from "../../interfaces/result.js"
import type { ModelBinding, ModelRequest } from "../../interfaces/model.js"
import type { Outcome } from "../../interfaces/runtime.js"
import type { InputRoute, Session, SessionStore } from "../../interfaces/session.js"

type ModelOutcome = Extract<Outcome, { status: "done" | "truncated" }>

/** Record one model reply. A null outcome leaves its calls in state.remaining for the tool batch. */
export async function runModelRound(
  services: RuntimeEventSource & { sessions: SessionStore }, state: Session, selection: ModelBinding,
  request: ModelRequest, expectedModel: InputRoute | undefined, signal: AbortSignal
): Promise<Result<ModelOutcome | null>> {
  const model = selection.adapter
  signal.throwIfAborted()
  const allowsToolReply = selection.supportsTools && request.tools.length > 0
  if (expectedModel && (request.model?.providerId !== expectedModel.providerId ||
    request.model?.modelName !== expectedModel.modelName))
    return failure("请求模型与已确认的会话模型不一致", 409)
  const scope = selection.supportsTools ? model.continuationScope?.(request.model) : undefined
  const modelRequest = finalModelRequest(request, scope)
  let streaming = true
  let streamedText = ""
  const rawReply = await waitWithSignal(signal, () => {
    const measured = measureContextUsage(modelRequest, selection.budget)
    const identity = modelRequest.model
    const snapshot = measured.ok ? { usage: measured.data, measuredAt: Date.now(),
      ...(identity && { providerId: identity.providerId, modelName: identity.modelName }) } : null
    emitContextReady(services,
      `第 ${state.rounds + 1} 轮，发送 ${modelRequest.messages.length} 条消息和 ${modelRequest.tools.length} 个工具定义`,
      structuredClone(snapshot))
    emitRuntime(services, "model_start", "")
    signal.throwIfAborted()
    publishContextUsage(services.sessions, services.sessionId, snapshot)
    return model.generate(modelRequest, signal, text => {
      if (streaming && !signal.aborted) {
        streamedText += text
        emitRuntime(services, "model_delta", text)
      }
    })
  }).finally(() => { streaming = false })
  signal.throwIfAborted()
  const reply = parseModelReply(rawReply, "LLMAdapter.generate")
  if (!reply.ok) return reply
  emitRuntimeEvent(services, { type: "model_end", sessionId: services.sessionId, detail: "",
    ...(reply.data.usage && { usage: reply.data.usage }) })
  const truncated = reply.data.stopReason === "length"
  const content = truncated && !reply.data.content ? streamedText : reply.data.content
  if (truncated && !content.trim()) return failure("模型达到输出上限，尚未返回可显示的正文")
  state.rounds++
  let calls = truncated ? [] : reply.data.calls ?? []
  if (!calls.length && !content.trim()) return failure("模型没有返回正文或工具调用")
  if (calls.length && !allowsToolReply) return failure("当前模型不支持工具调用")
  if (new Set(calls.map(call => call.id)).size !== calls.length) return failure("模型返回了重复调用 ID")
  if (calls.length) {
    const used = new Set(services.sessions.archivedCallIds?.(state))
    for (const row of state.history) if (row.role === "assistant") {
      for (const call of row.calls ?? []) used.add(call.id)
    }
    calls = calls.map(call => used.has(call.id) ? { ...call, id: crypto.randomUUID() } : call)
  }
  const continuation = reply.data.continuation
  state.history.push({ role: "assistant", content, ...(calls.length && { calls }),
    ...(truncated && { stopReason: "length" as const }),
    ...(!truncated && continuation && continuation.scope === scope && { continuation }) })
  if (calls.length) {
    state.remaining = [...calls]
    return success(null)
  }
  return success({ status: truncated ? "truncated" : "done", text: content })
}
