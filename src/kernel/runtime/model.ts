import { waitWithSignal } from "../abort.js"
import { alertFailure, success } from "../result.js"
import { measureContextUsage } from "../model/context-usage.js"
import { parseModelReply } from "../model/reply.js"
import { sameRoute } from "../session/route.js"
import { finalModelRequest } from "./context.js"
import { emit, emitEvent } from "./events.js"
import type { RuntimeEnv } from "./env.js"
import type { Result } from "../../interfaces/result.js"
import type { ModelBinding, ModelRequest, Reply } from "../../interfaces/model.js"
import type { ModelSource } from "../../interfaces/runtime.js"
import type { ContextUsageSnapshot } from "../../interfaces/session.js"
import type { ModelRoute } from "../../interfaces/task.js"

export function bindingRoute(binding: ModelBinding): ModelRoute {
  return { providerId: binding.model.providerId, modelName: binding.model.modelName,
    ...(binding.routeKey !== undefined && { routeKey: binding.routeKey }) }
}

/** 取得模型绑定。任务已经绑定模型连接时，当前选择必须与它一致。 */
export async function selectModel(source: ModelSource, signal: AbortSignal, route?: ModelRoute): Promise<Result<ModelBinding>> {
  const selected = source.resolveModel
    ? await waitWithSignal(signal, () => source.resolveModel(signal, route))
    : success(source.currentModel())
  if (!selected.ok) return selected
  return sameRoute(bindingRoute(selected.data), route) ? selected
    : alertFailure("会话使用的模型或服务地址已变更，请核对后重新发送", 409)
}

export interface ModelReply {
  readonly reply: Reply
  /** 流式输出已经收到的文字。回复因长度截断且没有正文时用它代替。 */
  readonly streamed: string
  readonly usage: ContextUsageSnapshot | null
}

/** 发送一次模型请求。onText 收到流式文字，停止时运行时用它保存已经生成的部分。 */
export async function callModel(env: RuntimeEnv, step: number, request: ModelRequest, binding: ModelBinding,
  signal: AbortSignal, onText: (text: string) => void): Promise<Result<ModelReply>> {
  const scope = binding.supportsTools ? binding.adapter.continuationScope?.(request.model) : undefined
  const final = finalModelRequest(request, scope)
  const measured = measureContextUsage(final, binding.budget)
  const usage: ContextUsageSnapshot | null = measured.ok ? { usage: measured.data, measuredAt: Date.now(),
    ...(final.model && { providerId: final.model.providerId, modelName: final.model.modelName }) } : null
  emitEvent(env, { type: "context_ready", sessionId: env.sessionId, contextUsage: structuredClone(usage),
    detail: `第 ${step} 步，发送 ${final.messages.length} 条消息和 ${final.tools.length} 个工具定义` })
  emit(env, "model_start")
  let streaming = true
  let streamed = ""
  const raw = await waitWithSignal(signal, () => binding.adapter.generate(final, signal, text => {
    if (!streaming || signal.aborted) return
    streamed += text
    onText(text)
    emit(env, "model_delta", text)
  })).finally(() => { streaming = false })
  signal.throwIfAborted()
  const reply = parseModelReply(raw, "LLMAdapter.generate")
  if (!reply.ok) return reply
  emitEvent(env, { type: "model_end", sessionId: env.sessionId, detail: "", ...(reply.data.usage && { usage: reply.data.usage }) })
  return success({ reply: reply.data, streamed, usage })
}
