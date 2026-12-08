import { smithToolCategories } from "../../kernel/tools/categories.js"
import { failure } from "../../kernel/result.js"
import type { ToolRegistry } from "../../kernel/tools/registry.js"
import type { Result } from "../../interfaces/result.js"
import { searchHistorySchema, readMessageSchema } from "../../interfaces/session.js"
import type { SessionHistoryReader } from "../history-reader.js"

export function registerHistoryTools(registry: ToolRegistry,
  history: Pick<SessionHistoryReader, "search" | "readMessage">): Result<void> {
  return registry.registerBuiltinGroup(smithToolCategories.history, group => {
    const search = group.register("search_history",
      "检索当前会话的历史消息，找回刚提到的文件名或话题。Omit query to browse recent user or assistant text, newest first. Use the message ID with read_message for the full text.",
      searchHistorySchema, async (input, signal, _progress, { execution }) => execution?.sessionId
        ? history.search(execution.sessionId, input, signal) : failure("历史检索工具需要绑定当前会话"))
    if (!search.ok) return search
    return group.register("read_message",
      "按消息 ID 分段读取会话历史正文。Read user or assistant text in this conversation. Continue with nextOffset.",
      readMessageSchema, async (input, signal, _progress, { execution }) => execution?.sessionId
        ? history.readMessage(execution.sessionId, input, signal) : failure("消息读取工具需要绑定当前会话"))
  })
}
