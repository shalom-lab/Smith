import { smithToolCategories } from "../../kernel/tools/categories.js"
import type { ToolDefinition } from "../../interfaces/tools.js"
import { searchHistorySchema, readMessageSchema, type HistorySearch, type MessageRead } from "../../interfaces/session.js"
import type { SessionHistoryReader } from "../history-reader.js"

export function historyTools(history: Pick<SessionHistoryReader, "search" | "readMessage">): ToolDefinition[] {
  return [
    {
      name: "search_history", category: smithToolCategories.history, readOnly: true, inputSchema: searchHistorySchema,
      description: "检索当前会话的历史消息，找回刚提到的文件名或话题。Omit query to browse recent user or assistant text, newest first. Use the message ID with read_message for the full text.",
      execute: (input, { task, signal }) => history.search(task.sessionId, input, signal)
    } satisfies ToolDefinition<HistorySearch>,
    {
      name: "read_message", category: smithToolCategories.history, readOnly: true, inputSchema: readMessageSchema,
      description: "按消息 ID 分段读取会话历史正文。Read user or assistant text in this conversation. Continue with nextOffset.",
      execute: (input, { task, signal }) => history.readMessage(task.sessionId, input, signal)
    } satisfies ToolDefinition<MessageRead>
  ]
}
