import { failure, success } from "../kernel/result.js"
import { splitsCharacter } from "../kernel/text.js"
import type { Result } from "../interfaces/result.js"
import type { SessionStore } from "../interfaces/persistence.js"
import {
  type HistorySearch, searchHistorySchema, type MessageRead, readMessageSchema,
  type HistoryMatch, type HistorySearchPage, type MessageExcerpt
} from "../interfaces/session.js"

export {
  searchHistorySchema, readMessageSchema, type HistorySearch, type MessageRead, type HistoryMatch,
  type HistorySearchPage, type MessageExcerpt
} from "../interfaces/session.js"

type TextRow = Pick<MessageExcerpt, "messageId" | "role" | "text">
const PAGE = 64

/** Read-only view of conversation text. System messages, call arguments and tool results are private. */
export class SessionHistoryReader {
  constructor(private readonly sessions: Pick<SessionStore, "read" | "readHistory">) {}

  /** 从新到旧逐条读取。先读头记录里的近期窗口，再向前分页。 */
  private async *rows(id: string, signal?: AbortSignal): AsyncGenerator<Result<TextRow>> {
    if (signal?.aborted) { yield failure("历史读取已取消", 499); return }
    const loaded = await this.sessions.read(id)
    if (!loaded.ok) { yield loaded; return }
    if (!loaded.data) { yield failure("会话不存在", 404); return }
    let { messages, offset } = loaded.data.snapshot.conversation
    while (true) {
      for (let i = messages.length - 1; i >= 0; i--) {
        if (signal?.aborted) { yield failure("历史读取已取消", 499); return }
        const row = messages[i]
        if ((row.role === "user" || row.role === "assistant") && row.content.length)
          yield success({ messageId: row.id, role: row.role, text: row.content })
      }
      if (!offset) return
      if (signal?.aborted) { yield failure("历史读取已取消", 499); return }
      const page = await this.sessions.readHistory(id, offset, PAGE)
      if (!page.ok) { yield page; return }
      if (page.data.offset >= offset || page.data.messages.length !== offset - page.data.offset) {
        yield failure("历史分页结果无效"); return
      }
      messages = page.data.messages
      offset = page.data.offset
    }
  }

  async search(sessionId: string, input: HistorySearch, signal?: AbortSignal): Promise<Result<HistorySearchPage>> {
    const parsed = searchHistorySchema.safeParse(input)
    if (!parsed.success) return failure("历史检索参数无效")
    const { query, role, limit = 5, beforeId } = parsed.data
    const items: HistoryMatch[] = []
    let afterCursor = beforeId === undefined
    for await (const row of this.rows(sessionId, signal)) {
      if (!row.ok) return row
      const { messageId, role: rowRole, text } = row.data
      if (!afterCursor) { afterCursor = beforeId === messageId; continue }
      if (role && role !== rowRole) continue
      if (query === undefined && !/\S/.test(text)) continue
      const match = query === undefined ? 0 : text.indexOf(query)
      if (match < 0) continue
      if (items.length === limit) return success({ items, nextBeforeId: items[items.length - 1].messageId })
      let offset = Math.max(0, match - 32)
      if (splitsCharacter(text, offset)) offset--
      let end = Math.min(text.length, offset + 192)
      if (splitsCharacter(text, end)) end--
      items.push({ messageId, role: rowRole, offset, snippet: text.slice(offset, end) })
    }
    return afterCursor ? success({ items }) : failure("历史检索游标已失效", 409)
  }

  async readMessage(sessionId: string, input: MessageRead, signal?: AbortSignal): Promise<Result<MessageExcerpt>> {
    const parsed = readMessageSchema.safeParse(input)
    if (!parsed.success) return failure("消息读取参数无效")
    const { messageId, offset = 0, length = 1024 } = parsed.data
    for await (const row of this.rows(sessionId, signal)) {
      if (!row.ok) return row
      if (row.data.messageId !== messageId) continue
      const { text, role } = row.data
      if (offset > text.length || splitsCharacter(text, offset)) return failure("消息偏移量超出范围或位于字符中间")
      let end = Math.min(text.length, offset + length)
      if (splitsCharacter(text, end)) end--
      return success({ messageId, role, text: text.slice(offset, end), offset, totalLength: text.length,
        ...(end < text.length ? { nextOffset: end } : {}) })
    }
    return failure("找不到可读取的消息", 404)
  }
}
