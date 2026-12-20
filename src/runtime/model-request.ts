import { prepareOutput } from "../model/features.js"
import { modelHistory, userMessage } from "../model/input.js"
import { waitWithSignal } from "../core/abort.js"
import { alertFailure, failure, success } from "../core/result.js"
import { buildContext as defaultBuildContext, buildPagedContext, textHistory } from "../model/context.js"
import { insertSections, prepareSections } from "../model/context-sections.js"
import { applyModelLimits, countRequest, outputReserve } from "../model/context-budget.js"
import { forContinuationScope } from "../model/continuation.js"
import type { ModelSource } from "../interfaces/runtime.js"
import type { Result } from "../interfaces/result.js"
import type {
  AgentInput, Message, ModelBinding, ModelRequest, ToolSpec, ContextBuilder, ContextSections
} from "../interfaces/model.js"
import type { InputRoute, Session, SessionStore } from "../interfaces/session.js"
import { sameInputRoute } from "../session/input-queue.js"

export function finalModelRequest(request: ModelRequest, scope?: string): ModelRequest {
  return { ...request, ...(request.model && { model: { ...request.model } }),
    messages: request.messages.map(message => forContinuationScope(message, scope)) }
}

export async function modelContext(
  options: { mode?: import("../interfaces/session.js").AgentMode; sessions: SessionStore; sessionId: string; buildContext?: ContextBuilder; contextSections?: ContextSections },
  state: Session, tools: ToolSpec[], selection: ModelBinding, signal: AbortSignal, preview?: { draft: AgentInput }
) {
  const { sessions, sessionId, buildContext, contextSections } = options
  const prompt = options.mode === "plan"
    ? state.prompt + "\n\n[Plan] 当前为规划模式。只分析需求、读取资料、提问和制定计划。不得修改文件、执行外部变更或委派执行。可用 plan 记录本任务的步骤。最终回复列出可执行步骤和验证方式，等待用户切换到执行模式。"
    : state.prompt
  let input = typeof preview?.draft === "string" ? preview.draft : preview?.draft.text ?? ""
  if (!preview && typeof contextSections === "function") {
    for (let i = state.history.length - 1; i >= 0; i--) {
      const row = state.history[i]
      if (row.role === "user") { input = row.content; break }
    }
  }
  const materials = typeof contextSections === "function"
    ? await contextSections({ sessionId, input, taskId: preview ? undefined : state.taskId, signal, mode: preview ? "preview" : "request" })
    : contextSections ?? []
  signal.throwIfAborted()
  const draft: Message[] = preview?.draft ? [userMessage(preview.draft)] : []
  const view = preview ? { history: [...state.history, ...draft], historyOffset: state.historyOffset } : state
  const prepend = async (pages?: number) => {
    const page = await sessions.prependHistory?.(sessionId, state, pages) ?? failure("会话仓库未提供历史分页")
    if (page.ok && preview) {
      view.history = [...state.history, ...draft]
      view.historyOffset = state.historyOffset
    }
    return page
  }
  if (!buildContext || buildContext === defaultBuildContext) return buildPagedContext(prompt, view, tools, selection, signal, prepend, materials)
  if (!selection.capabilities.tools) tools = []
  while (state.historyOffset) {
    signal.throwIfAborted()
    const before = state.historyOffset
    const page = await prepend(Infinity)
    if (!page.ok) return page
    if ((state.historyOffset ?? 0) >= before) return failure("会话历史分页游标未前移")
  }
  const scope = selection.capabilities.tools && selection.adapter.continuationScope?.(selection.model)
  const scoped = modelHistory(state.history, selection.capabilities, scope || undefined)
  const history = selection.capabilities.tools ? scoped : textHistory(scoped)
  if (!materials.length) return buildContext(prompt, structuredClone(history), tools, selection, signal)
  const { pinned, references } = prepareSections(materials)
  const budget = selection.budget
  const wrapped = { ...budget, count: (request: ModelRequest) => budget.count(insertSections(request, pinned)) }
  const composed = await buildContext(prompt, structuredClone(history), tools, { ...selection, budget: wrapped }, signal)
  if (!composed.ok) return composed
  const reserve = outputReserve(budget, composed.data.model)
  if (!reserve.ok) return reserve
  const fits = (request: ModelRequest) => countRequest(budget, request) <= budget.window - reserve.data
  let result = insertSections(composed.data, pinned)
  if (!fits(result)) return failure("自定义上下文与任务指导超出模型窗口")
  const admitted = [...pinned]
  for (const reference of references) {
    const candidate = insertSections(composed.data, [...admitted, reference])
    if (fits(candidate)) { admitted.push(reference); result = candidate }
  }
  return success(result)
}

export function bindingRoute(selection: ModelBinding): InputRoute {
  const { providerId, modelId } = selection.model
  return { providerId, modelId, ...(selection.routeKey !== undefined && { routeKey: selection.routeKey }) }
}

export async function selectModel(options: ModelSource & { expectedModel?: InputRoute }, signal: AbortSignal, stored?: InputRoute): Promise<Result<ModelBinding>> {
  const selected = options.resolveModel
    ? await waitWithSignal(signal, () => options.resolveModel(signal))
    : success(options.currentModel())
  if (!selected.ok) return selected
  const route = bindingRoute(selected.data)
  if (!sameInputRoute(route, options.expectedModel) || !sameInputRoute(route, stored))
    return alertFailure("会话使用的模型或服务地址已变更，请核对后重新发送", 409)
  const prepared = prepareOutput(selected.data.model, selected.data.capabilities)
  if (!prepared.ok) return prepared
  return success(applyModelLimits(selected.data))
}
