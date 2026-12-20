import { omitImages } from "./input.js"
import { failure, success } from "../result.js"
import { startsTurn } from "./adapter.js"
import { buildContext } from "./context.js"
import { forContinuationScope } from "./continuation.js"
import { countRequest, outputReserve } from "./context-budget.js"
import type { HistorySummarizer, Message, ModelBinding, ModelRequest, ToolSpec } from "../../interfaces/model.js"
import type { Result } from "../../interfaces/result.js"

export type { HistorySummarizer } from "../../interfaces/model.js"

// Older/interrupted snapshots can include unpaired tool messages. Skip that entire turn.
function completeTurn(turn: readonly Message[]): boolean {
  const pending = new Set<string>()
  let answered = false
  for (const message of turn) {
    if (message.role === "tool") {
      if (!pending.delete(message.callId)) return false
    } else if (message.role === "assistant") {
      if (pending.size) return false
      answered = true
      for (const call of message.calls ?? []) {
        if (pending.has(call.id)) return false
        pending.add(call.id)
      }
    }
  }
  return answered && !pending.size
}

export function createSummarizingContextBuilder(summarize: HistorySummarizer) {
  return async (prompt: string, history: readonly Message[], tools: readonly ToolSpec[],
    selection: ModelBinding, signal: AbortSignal): Promise<Result<ModelRequest>> => {
    const cancelled = () => failure("上下文摘要已取消")
    if (signal.aborted) return cancelled()
    const baseline = buildContext(prompt, history, tools, selection)
    if (!baseline.ok) return baseline

    // buildContext pins the current user input and retains a suffix of complete older turns.
    // Counting their boundaries also works when text-only models flatten tool exchanges.
    const starts = history.flatMap((row, index) => startsTurn(row) ? [index] : [])
    const kept = baseline.data.messages.filter(startsTurn).length
    const omitted: Message[] = []
    for (let turn = 0; turn < starts.length - kept && turn + 1 < starts.length; turn++) {
      const rows = history.slice(starts[turn], starts[turn + 1]).filter(row => row.role !== "system")
      if (completeTurn(rows)) for (const row of rows) omitted.push(omitImages(forContinuationScope(row)))
    }
    if (!omitted.length) return baseline

    let abort!: () => void
    const interruption = new Promise<Result<string>>(resolve => { abort = () => resolve(cancelled()) })
    signal.addEventListener("abort", abort, { once: true })
    try {
      if (signal.aborted) return cancelled()
      const summary = await Promise.race([interruption, summarize(structuredClone(omitted), signal)])
      if (signal.aborted) return cancelled()
      if (!summary.ok || !summary.data.trim()) return baseline
      const note: Message = { role: "assistant", content: "本会话较早轮次的历史摘要（由宿主摘要器生成）\n" + summary.data.trim() }
      const [system, ...recent] = baseline.data.messages
      const candidate: ModelRequest = { ...baseline.data, messages: [system, note, ...recent] }
      const budget = "adapter" in selection ? selection.budget : selection
      const reserve = outputReserve(budget, candidate.model)
      if (!reserve.ok) return baseline
      const count = countRequest(budget, candidate)
      if (signal.aborted) return cancelled()
      return count <= budget.window - reserve.data
        ? success(candidate) : baseline
    } catch { return signal.aborted ? cancelled() : baseline }
    finally { signal.removeEventListener("abort", abort) }
  }
}
