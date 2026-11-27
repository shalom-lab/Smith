import { describe, failure, success, type Result } from "../core/result.js"
import type { Message, ModelBinding, ModelRequest, ToolSpec } from "./adapter.js"

export interface Budget {
  window: number
  reserve: number
  count(request: ModelRequest): number
}
export type ContextBuilder = (prompt: string, history: readonly Message[], tools: readonly ToolSpec[],
  selection: Budget | ModelBinding, signal: AbortSignal) => Result<ModelRequest> | Promise<Result<ModelRequest>>
// Keep an assistant's tool calls together with all subsequent results in this turn.
function exchanges(messages: readonly Message[]): Message[][] {
  const groups: Message[][] = []
  for (const message of messages) {
    const group = groups.at(-1)
    if (group && message.role === "tool" && group[0].role === "assistant" && group[0].calls?.length) {
      group.push(message)
    } else {
      groups.push([message])
    }
  }
  return groups
}

function textHistory(messages: readonly Message[]): Message[] {
  return exchanges(messages).flatMap((group): Message[] => {
    const first = group[0]
    if (first.role === "assistant" && first.calls?.length || first.role === "tool") {
      return [{ role: "assistant", content: "历史工具调用记录\n" + JSON.stringify(group) }]
    }
    return group
  })
}

export function buildContext(prompt: string, history: readonly Message[], tools: readonly ToolSpec[],
  selection: Budget | ModelBinding): Result<ModelRequest> {
  const binding = "adapter" in selection ? selection : undefined
  const budget = "adapter" in selection ? selection.budget : selection
  const model = binding?.model
  const reserve = Math.max(budget.reserve, model?.maxTokens ?? 0)
  if (!Number.isSafeInteger(budget.window) || budget.window <= 0 || !Number.isSafeInteger(budget.reserve) ||
      budget.reserve < 0 || !Number.isSafeInteger(reserve) || reserve >= budget.window) {
    return failure("模型上下文预算无效")
  }
  const requestTools = binding?.supportsTools === false ? [] : tools
  const request = (messages: Message[]): ModelRequest => ({
    ...(model && { model }), messages, tools: requestTools
  })
  const fits = (messages: Message[]) => {
    const tokens = budget.count(request(messages))
    if (!Number.isSafeInteger(tokens) || tokens < 0) throw new RangeError("模型 token 计数无效")
    return tokens <= budget.window - reserve
  }
  try {
    const turns: Message[][] = []
    const messages = binding?.supportsTools === false ? textHistory(history) : history
    for (const message of messages) {
      if ((message.role === "user" && !message.steer) || !turns.length) turns.push([])
      turns[turns.length - 1].push(message)
    }
    const system: Message = { role: "system", content: prompt }
    if (fits([system, ...messages])) return success(request([system, ...messages]))

    const current = turns.pop() ?? []
    const groups = exchanges(current)
    const required = new Set(groups.filter(group => group[0].role === "user"))
    const lastExchange = groups.filter(group => group[0].role !== "user").at(-1)
    if (lastExchange) required.add(lastExchange)
    const selected = () => groups.filter(group => required.has(group)).flat()
    let recent = selected()
    if (!fits([system, ...recent])) return failure("当前输入、工具和输出预留超出模型窗口")
    for (let index = groups.length - 1; index >= 0; index--) {
      if (required.has(groups[index])) continue
      required.add(groups[index])
      const candidate = selected()
      if (!fits([system, ...candidate])) return success(request([system, ...recent]))
      recent = candidate
    }
    while (turns.length) {
      const candidate = [...turns.pop()!, ...recent]
      if (!fits([system, ...candidate])) break
      recent = candidate
    }
    return success(request([system, ...recent]))
  } catch (error) { return failure(describe(error)) }
}
