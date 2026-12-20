import { agentInputSchema, type AgentInput } from "../interfaces/model.js"
import { checkInput } from "../model/input.js"
import { waitWithSignal } from "../core/abort.js"
import { describe, failure } from "../core/result.js"
import { buildContext as defaultBuildContext } from "../model/context.js"
import { isPagedSessionStore } from "../session/store.js"
import { finalModelRequest, modelContext, selectModel } from "./model-request.js"
import { readRecent } from "./session-io.js"
import { listBuiltinSpecs } from "./tool-builtins.js"
import type { Result } from "../interfaces/result.js"
import type { Session } from "../interfaces/session.js"
import type { RuntimeOptions } from "../interfaces/runtime.js"
import type { ContextUsage } from "../interfaces/model.js"
import type { ToolCategory, ToolInfo } from "../interfaces/tools.js"
import { measureContextUsage } from "../model/context-usage.js"
import { builtinToolCategory } from "../tools/categories.js"

/** Estimate a new user turn locally. Does not commit the draft or run a model, tool or summarizer. */
export async function previewContextUsage(options: RuntimeOptions, draft: AgentInput = "", abort?: AbortSignal): Promise<Result<ContextUsage>> {
  const { sessions, sessionId, requireExisting, abortSignal, buildContext, tools, systemPrompt } = options
  const signal = abort && abortSignal ? AbortSignal.any([abort, abortSignal]) : abort ?? abortSignal ?? new AbortController().signal
  try {
    signal.throwIfAborted()
    if (typeof draft !== "string") {
      const parsed = agentInputSchema.safeParse(draft)
      if (!parsed.success) return failure("草稿须为文本或有效图片", 400)
      draft = parsed.data
    }
    if (requireExisting && !sessions.ownership) return failure("受管会话需要共享会话锁")
    if (buildContext && buildContext !== defaultBuildContext) return failure("自定义上下文构建器在运行时执行，请查看最近一次请求", 501)
    const loaded = await waitWithSignal(signal, () => isPagedSessionStore(sessions) && sessions.inspectRecent
      ? sessions.inspectRecent(sessionId) : readRecent(options))
    if (!loaded.ok) return loaded
    if (!loaded.data && requireExisting) return failure("会话已删除或不存在", 404)
    if (loaded.data?.active || loaded.data?.pending || loaded.data?.approval) return failure("当前会话有执行中的任务，请查看最近一次请求", 409)
    const selected = await selectModel(options, signal)
    if (!selected.ok) return selected
    const valid = checkInput(draft, selected.data.capabilities)
    if (!valid.ok) return valid
    const state: Session = loaded.data ?? { prompt: systemPrompt, history: [], expanded: [], remaining: [], pending: null, rounds: 0, active: false }
    const visible = [...listBuiltinSpecs(options), ...tools.visible([])]
    const projection = await waitWithSignal(signal, () => modelContext(options, state, visible, selected.data, signal, { draft }))
    if (!projection.ok) return projection
    const binding = selected.data
    const adapter = binding.capabilities.tools ? binding.adapter : undefined
    const scope = adapter?.continuationScope?.(projection.data.model)
    return measureContextUsage(finalModelRequest(projection.data, scope), binding.budget)
  } catch (error) { return failure(describe(error), signal.aborted ? 499 : 1) }
}
export function listTools(options: RuntimeOptions, category?: ToolCategory): ToolInfo[] {
  const controls = listBuiltinSpecs(options).map(({ name, description }): ToolInfo =>
    ({ name, description, category: builtinToolCategory(name), source: { kind: "builtin" }, supportsApproval: false, approvalKind: "none" }))
  const installed = (options.tools.list?.(category) ?? []).map(tool => ({ ...tool, category: tool.category ?? "other" }))
  return [...controls, ...installed].filter(tool => category === undefined || tool.category === category)
}
