import { describe, failure, success, type Result } from "../core/result.js"
import type { Message, ModelBinding, ModelRequest, ToolSpec } from "./adapter.js"
import { forContinuationScope } from "./continuation.js"
import { prepareSections, type ContextSection } from "./context-sections.js"
import { countRequest, outputReserve, type BudgetUnit } from "./context-budget.js"

export interface Budget {
  /** Unit shared by window, reserve and count(). Unspecified counters report generic units. */
  unit?: BudgetUnit
  window: number
  reserve: number
  /** When inserting messages cannot reduce count(), selection can stop before reading older turns. */
  monotonic?: boolean
  count(request: ModelRequest): number
}
export type ContextBuilder = (prompt: string, history: readonly Message[], tools: readonly ToolSpec[],
  selection: Budget | ModelBinding, signal: AbortSignal) => Result<ModelRequest> | Promise<Result<ModelRequest>>
const startsTurn = (message: Message) => message.role === "user" && !message.steer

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

// Compress only a completed historical turn. Its durable transcript still contains the full
// arguments and results; the request keeps the conversation and a receipt for each tool call.
function compactToolTurn(turn: readonly Message[]): Message[] | undefined {
  const last = turn.at(-1)
  if (!turn.length || !startsTurn(turn[0]) || last?.role !== "assistant" ||
      last.calls?.length || last.stopReason === "length" || !last.content.trim()) return undefined

  let usedTools = false
  const compact: Message[] = []
  for (const [first, ...results] of exchanges(turn)) {
    if (first.role === "tool") return undefined
    if (first.role !== "assistant" || !first.calls?.length) {
      compact.push(forContinuationScope(first))
      continue
    }
    usedTools = true
    const pending = new Map(first.calls.map(call => [call.id, call.name]))
    if (pending.size !== first.calls.length || results.length !== pending.size) return undefined
    const receipts = []
    for (const row of results) {
      if (row.role !== "tool") return undefined
      const name = pending.get(row.callId)
      if (!name) return undefined
      pending.delete(row.callId)
      const { ok, code, data } = row.result
      if (ok && data && typeof data === "object" && "path" in data && typeof data.path === "string") {
        const revision = "revision" in data && typeof data.revision === "string" ? data.revision : undefined
        if (!("rootId" in data)) receipts.push({ name, ok, path: data.path, revision })
        else if (typeof data.rootId === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(data.rootId))
          receipts.push({ name, ok, rootId: data.rootId, path: data.path, revision })
        else receipts.push({ name, ok })
      } else {
        receipts.push(ok ? { name, ok } : { name, ok, code })
      }
    }
    compact.push({ role: "assistant", content: "历史工具回执（参数和正文已省略）\n" + JSON.stringify(receipts) })
  }
  return usedTools ? compact : undefined
}

function selectContext(prompt: string, history: readonly Message[], tools: readonly ToolSpec[],
  selection: Budget | ModelBinding, hasOlder: boolean, sections: ReturnType<typeof prepareSections>): Result<ModelRequest> | undefined {
  const binding = "adapter" in selection ? selection : undefined
  const budget = "adapter" in selection ? selection.budget : selection
  const model = binding?.model
  const reserve = outputReserve(budget, model)
  if (!reserve.ok) return reserve
  const requestTools = binding?.supportsTools === false ? [] : tools
  const request = (messages: Message[]): ModelRequest => ({
    ...(model && { model }), messages, tools: requestTools
  })
  const fits = (messages: Message[]) => {
    return countRequest(budget, request(messages)) <= budget.window - reserve.data
  }
  try {
    const turns: Message[][] = []
    const scope = binding?.supportsTools ? binding.adapter.continuationScope?.(model) : undefined
    const scoped = binding ? history.map(message => forContinuationScope(message, scope)) : history
    const project = (rows: readonly Message[]) => binding?.supportsTools === false ? textHistory(rows) : rows
    for (const message of scoped) {
      if (startsTurn(message) || !turns.length) turns.push([])
      turns[turns.length - 1].push(message)
    }
    const system: Message = { role: "system", content: prompt }
    const prefix = [system, ...sections.pinned]
    const full = [...prefix, ...sections.references, ...project(scoped)]
    if (fits(full)) return hasOlder ? undefined : success(request(full))

    const current = project(turns.pop() ?? [])
    const groups = exchanges(current)
    const required = new Set(groups.filter(group => group[0].role === "user"))
    const lastExchange = groups.filter(group => group[0].role !== "user").at(-1)
    if (lastExchange) required.add(lastExchange)
    const selected = () => groups.filter(group => required.has(group)).flat()
    let recent = selected()
    if (!fits([...prefix, ...recent])) return failure("当前输入、工具和输出预留超出模型窗口")
    // Try whole reference sections in host order. A large optional file cannot evict the active exchange.
    const addReferences = () => {
      for (const reference of sections.references) {
        if (fits([...prefix, reference, ...recent])) prefix.push(reference)
      }
    }
    for (let index = groups.length - 1; index >= 0; index--) {
      if (required.has(groups[index])) continue
      required.add(groups[index])
      const candidate = selected()
      if (!fits([...prefix, ...candidate])) {
        addReferences()
        return success(request([...prefix, ...recent]))
      }
      recent = candidate
    }
    const priorCount = turns.length
    while (turns.length) {
      const turn = turns.pop()!
      const candidate = [...project(turn), ...recent]
      if (fits([...prefix, ...candidate])) {
        recent = candidate
      } else {
        const compact = compactToolTurn(turn)
        if (!compact || !fits([...prefix, ...compact, ...recent])) {
          if (turns.length === priorCount - 1) addReferences()
          return success(request([...prefix, ...recent]))
        }
        recent = [...compact, ...recent]
      }
      // Keep the immediately preceding conversation before admitting material or still older turns.
      if (turns.length === priorCount - 1) addReferences()
    }
    if (!priorCount) addReferences()
    return hasOlder ? undefined : success(request([...prefix, ...recent]))
  } catch (error) { return failure(describe(error)) }
}

interface HistoryWindow {
  readonly history: readonly Message[]
  /** Number of messages before the first loaded message. */
  readonly historyOffset?: number
}

function initialWindow(selection: Budget | ModelBinding): number {
  const budget = "adapter" in selection ? selection.budget : selection
  // A custom counter may give a smaller count for a longer request.
  return budget.monotonic === true ? 32 : Infinity
}

// An undefined result asks for an earlier turn. The leading partial turn may contain
// steering or one end of a tool exchange, so only evaluate from a known turn boundary.
function probeWindow(prompt: string, source: HistoryWindow, tools: readonly ToolSpec[], selection: Budget | ModelBinding,
  size: number, isolate: boolean, sections: ReturnType<typeof prepareSections>): Result<ModelRequest> | undefined {
  let start = Math.max(0, source.history.length - size)
  const hasOlder = start > 0 || (source.historyOffset ?? 0) > 0
  if (hasOlder) {
    while (start < source.history.length && !startsTurn(source.history[start])) start++
    if (start === source.history.length) return undefined
  }
  const recent = start ? source.history.slice(start) : source.history
  return selectContext(prompt, isolate ? structuredClone(recent) : recent, tools, selection, hasOlder, sections)
}

export function buildContext(prompt: string, history: readonly Message[], tools: readonly ToolSpec[],
  selection: Budget | ModelBinding, options?: AbortSignal | { sections: readonly ContextSection[] }): Result<ModelRequest> {
  try {
    if (options && "aborted" in options && options.aborted) return failure("上下文构建已取消", 499)
    const sections = prepareSections(options && "sections" in options ? options.sections : [])
    for (let size = initialWindow(selection); ; size *= 2) {
      const result = probeWindow(prompt, { history }, tools, selection, size, false, sections)
      if (result) return result
    }
  } catch (error) { return failure(describe(error)) }
}

/** prepend() reads one older page. prepend(Infinity) requests the full prefix when the counter requires it. */
export async function buildPagedContext(prompt: string, source: HistoryWindow, tools: readonly ToolSpec[],
  selection: Budget | ModelBinding, signal: AbortSignal, prepend: (pages?: number) => Promise<Result<void>>,
  materials: readonly ContextSection[] = []): Promise<Result<ModelRequest>> {
  try {
    const sections = prepareSections(materials)
    let size = initialWindow(selection)
    for (;;) {
      signal.throwIfAborted()
      if (size !== Infinity || !source.historyOffset) {
        const result = probeWindow(prompt, source, tools, selection, size, true, sections)
        if (result) return result
      }
      if (size < source.history.length) {
        size *= 2
        continue
      }
      // Grow in-memory windows geometrically, but try each new complete turn before asking storage
      // for another page. A page containing only the middle of a turn cannot change the projection.
      let addedTurn = false
      while (source.historyOffset && !addedTurn) {
        const offset = source.historyOffset
        const loaded = await prepend(size === Infinity ? Infinity : undefined)
        signal.throwIfAborted()
        if (!loaded.ok) return loaded
        const added = offset - (source.historyOffset ?? 0)
        if (added <= 0) return failure("读取会话历史未向前推进")
        if (size !== Infinity) {
          size = Math.max(size, source.history.length)
          addedTurn = source.history.slice(0, added).some(startsTurn)
        }
      }
    }
  } catch (error) { return failure(describe(error)) }
}
