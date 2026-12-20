import { prepareOutput, prepareRequest, validateReply } from "../model/features.js"
import { applyModelLimits } from "../model/context-budget.js"
import { failure } from "../result.js"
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

export function bindingRoute(binding: ModelBinding & { fromHost?: true }): ModelRoute {
  return { providerId: binding.model.providerId, modelId: binding.model.modelId,
    ...(binding.fromHost && { fromHost: true as const }),
    ...(binding.routeKey !== undefined && { routeKey: binding.routeKey }) }
}

/** 取得模型绑定。任务已经绑定模型连接时，当前选择必须与它一致。 */
export async function selectModel(source: ModelSource, signal: AbortSignal, route?: ModelRoute): Promise<Result<ModelBinding>> {
  const selected = source.resolveModel
    ? await waitWithSignal(signal, () => source.resolveModel(signal, route))
    : success(source.currentModel())
  if (!selected.ok) return selected
  if (!sameRoute(bindingRoute(selected.data), route)) return alertFailure("会话使用的模型或服务地址已变更，请核对后重新发送", 409)
  const output = prepareOutput(selected.data.model, selected.data.capabilities)
  return output.ok ? success(applyModelLimits(selected.data)) : output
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
  const requested = request.model ?? binding.model
  if (requested.providerId !== binding.model.providerId || requested.modelId !== binding.model.modelId)
    return failure("请求与已绑定的模型不一致", 409)
  const { reasoningEffort, responseFormat } = binding.model
  const limit = binding.capabilities.maxOutputTokens === undefined ? undefined : binding.model.maxTokens
  const maxTokens = limit === undefined ? requested.maxTokens : Math.min(limit, requested.maxTokens ?? limit)
  if (maxTokens !== undefined && (!Number.isSafeInteger(maxTokens) || maxTokens <= 0)) return failure("模型输出长度无效", 400)
  request = { ...request, tools: binding.capabilities.tools ? request.tools : [], model: { ...requested,
    ...(reasoningEffort !== undefined && { reasoningEffort }), ...(responseFormat && { responseFormat }),
    ...(maxTokens !== undefined && { maxTokens }) } }
  const prepared = prepareRequest(request, binding.capabilities)
  if (!prepared.ok) return prepared
  const scope = binding.capabilities.tools ? binding.adapter.continuationScope?.(request.model) : undefined
  const final = finalModelRequest(request, scope)
  const measured = measureContextUsage(final, binding.budget)
  if (binding.budget.unit === "tokens" && binding.capabilities.contextWindowTokens !== undefined) {
    if (!measured.ok) return measured
    if (measured.data.used + measured.data.reserved > binding.budget.window) return failure("模型请求超出上下文窗口", 413)
  }
  const usage: ContextUsageSnapshot | null = measured.ok ? { usage: measured.data, measuredAt: Date.now(),
    ...(final.model && { providerId: final.model.providerId, modelId: final.model.modelId }) } : null
  emitEvent(env, { type: "context_ready", sessionId: env.sessionId, contextUsage: structuredClone(usage),
    detail: `第 ${step} 步，发送 ${final.messages.length} 条消息和 ${final.tools.length} 个工具定义` })
  emit(env, "model_start")
  let streaming = !prepared.data.format
  let streamed = ""
  const raw = await waitWithSignal(signal, () => binding.adapter.generate(final, signal, text => {
    if (!streaming || signal.aborted) return
    streamed += text
    onText(text)
    emit(env, "model_delta", text)
  })).finally(() => { streaming = false })
  signal.throwIfAborted()
  const reply = validateReply(parseModelReply(raw, "LLMAdapter.generate"), prepared.data)
  if (!reply.ok) return reply
  emitEvent(env, { type: "model_end", sessionId: env.sessionId, detail: "", ...(reply.data.usage && { usage: reply.data.usage }) })
  return success({ reply: reply.data, streamed, usage })
}
