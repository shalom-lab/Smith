import { startsTurn } from "../kernel/model/adapter.js"
import type { Message } from "../interfaces/model.js"

/** Conversation totals over the saved transcript, independent of the current task's request budget. */
export function countConversationProgress(history: readonly Message[]) {
  let turns = 0
  let steps = 0
  for (const message of history) {
    if (startsTurn(message)) turns++
    else if (message.role === "assistant") steps++
  }
  return { turns, steps }
}
