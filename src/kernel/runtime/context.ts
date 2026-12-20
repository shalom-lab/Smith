import { agentInputSchema, type AgentInput } from "../../interfaces/model.js"
import { checkInput, modelHistory, userMessage } from "../model/input.js"
import { waitWithSignal } from "../abort.js"
import { failure, success } from "../result.js"
import { buildContext as defaultBuildContext, buildPagedContext } from "../model/context.js"
import { insertSections, prepareSections } from "../model/context-sections.js"
import { countRequest, outputReserve } from "../model/context-budget.js"
import { forContinuationScope } from "../model/continuation.js"
import { measureContextUsage } from "../model/context-usage.js"
import { taskState } from "../session/status.js"
import { selectModel } from "./model.js"
import type { RuntimeEnv } from "./env.js"
import type { Result } from "../../interfaces/result.js"
import type { ContextUsage, Message, ModelBinding, ModelRequest, ToolSpec } from "../../interfaces/model.js"
import type { SessionRecord } from "../../interfaces/persistence.js"
import type { StoredMessage } from "../../interfaces/task.js"

const HISTORY_PAGE = 32

export function toMessage({ id: _id, ...message }: StoredMessage): Message {
  return message as Message
}

/** 模型请求里给模型看的消息只保留本模型连接能读的续接数据。 */
export function finalModelRequest(request: ModelRequest, scope?: string): ModelRequest {
  return { ...request, ...(request.model && { model: { ...request.model } }),
    messages: request.messages.map(message => forContinuationScope(message, scope)) }
}

/** 按会话的近期窗口构建请求，需要更早的历史时向前分页读取。draft 是界面预览时尚未发送的输入。 */
export async function buildRequest(env: RuntimeEnv, record: SessionRecord, tools: readonly ToolSpec[],
  binding: ModelBinding, signal: AbortSignal, draft?: AgentInput): Promise<Result<ModelRequest>> {
  const { options, sessionId } = env
  const { prompt: base, messages, offset } = record.snapshot.conversation
  const prompt = options.mode === "plan" ? base + "\n规划模式：只调查和制定计划，不修改文件或执行有副作用的操作。" : base
  const taskId = record.snapshot.task?.taskId
  const input = draft === undefined
    ? [...messages].reverse().find(row => row.role === "user")?.content ?? ""
    : typeof draft === "string" ? draft : draft.text
  const materials = typeof options.contextSections === "function"
    ? await options.contextSections({ input, sessionId, ...(taskId && !draft && { taskId }), signal, mode: draft === undefined ? "request" : "preview" })
    : options.contextSections ?? []
  signal.throwIfAborted()
  const tail = [...messages.map(toMessage), ...(draft ? [userMessage(draft)] : [])]
  const window = { history: tail, historyOffset: offset }
  const prepend = async (pages?: number): Promise<Result<void>> => {
    const before = window.historyOffset
    const page = await env.options.sessions.readHistory(sessionId, before, pages === Infinity ? before : (pages ?? 1) * HISTORY_PAGE)
    if (!page.ok) return page
    window.history = [...page.data.messages.map(toMessage), ...window.history]
    window.historyOffset = page.data.offset
    return success(undefined)
  }
  const build = options.buildContext
  const receipts = (name: string, args: unknown, result: Result<unknown>) => env.tools.receipt(name, args, result)
  if (!build || build === defaultBuildContext) return buildPagedContext(prompt, window, tools, binding, signal, prepend, materials, receipts)
  if (window.historyOffset) {
    const loaded = await prepend(Infinity)
    if (!loaded.ok) return loaded
  }
  const scope = binding.capabilities.tools && binding.adapter.continuationScope?.(binding.model)
  const history = modelHistory(window.history, binding.capabilities, scope || undefined)
  if (!materials.length) return build(prompt, history, tools, binding, signal)
  const { pinned, references } = prepareSections(materials)
  const budget = binding.budget
  const wrapped = { ...budget, count: (request: ModelRequest) => budget.count(insertSections(request, pinned)) }
  const composed = await build(prompt, history, tools, { ...binding, budget: wrapped }, signal)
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

/** 估算发送 draft 时的上下文用量，不写入任何东西。任务进行中时请查看最近一次请求的用量。 */
export async function previewUsage(env: RuntimeEnv, draft: AgentInput, signal: AbortSignal): Promise<Result<ContextUsage>> {
  if (typeof draft !== "string") {
    const parsed = agentInputSchema.safeParse(draft)
    if (!parsed.success) return failure("草稿须为文本或有效图片", 400)
    draft = parsed.data
  }
  const { options } = env
  if (options.buildContext && options.buildContext !== defaultBuildContext)
    return failure("自定义上下文构建器在运行时执行，请查看最近一次请求", 501)
  const read = await options.sessions.read(env.sessionId)
  if (!read.ok) return read
  if (!read.data && options.requireExisting) return failure("会话已删除或不存在", 404)
  if (taskState(read.data, false).status !== "idle") return failure("当前会话有未结束的任务，请查看最近一次请求", 409)
  const binding = await selectModel(options, signal)
  if (!binding.ok) return binding
  const valid = checkInput(draft, binding.data.capabilities)
  if (!valid.ok) return valid
  const record: SessionRecord = read.data ?? { queue: [], snapshot: {
    conversation: { prompt: options.systemPrompt, messages: [], offset: 0 }, task: null, unverified: [], approvalRules: [] } }
  const tools = env.tools.describe([]).map(tool => tool.spec)
  const request = await waitWithSignal(signal, () => buildRequest(env, record, tools, binding.data, signal, draft))
  if (!request.ok) return request
  const scope = binding.data.capabilities.tools ? binding.data.adapter.continuationScope?.(request.data.model) : undefined
  return measureContextUsage(finalModelRequest(request.data, scope), binding.data.budget)
}
