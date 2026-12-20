import { failure, success } from "../core/result.js"
import { splitsCharacter } from "../core/text.js"
import type { Result } from "../interfaces/result.js"
import {
  type HistorySearch, searchHistorySchema, type MessageRead, readMessageSchema, type Session,
  type SessionStore, type HistoryMatch, type HistorySearchPage, type MessageExcerpt
} from "../interfaces/session.js"

export {
  searchHistorySchema, readMessageSchema, type HistorySearch, type MessageRead, type HistoryMatch,
  type HistorySearchPage, type MessageExcerpt
} from "../interfaces/session.js"

type IndexedSession = Session & { messageIds: string[] }
function indexed(state: Session): Result<IndexedSession> {
  const messageIds = state.messageIds ?? []
  if (messageIds.length !== state.history.length || new Set(messageIds).size !== messageIds.length || messageIds.some(messageId => !messageId))
    return failure("会话消息标识与历史不一致")
  state.messageIds = messageIds
  return success(state as IndexedSession)
}

/** Legacy migration requires exclusive access. Tool calls may already hold the turn lease. */
export async function loadIndexedHistory(sessions: SessionStore, sessionId: string,
  mode: "full" | "recent"): Promise<Result<IndexedSession>> {
  const loaded = mode === "recent" && sessions.loadRecent && (sessions.readPreviousHistoryPage || sessions.prependHistory)
    ? await sessions.loadRecent(sessionId) : await sessions.load(sessionId)
  if (!loaded.ok) return loaded
  if (!loaded.data) return failure("会话不存在")
  if ((loaded.data.messageIds?.length ?? 0) >= loaded.data.history.length) return indexed(loaded.data)

  const owner = sessions.ownership
  if (!owner) return failure("旧会话分配消息标识时需要共享锁")
  const migrate = async (): Promise<Result<IndexedSession>> => {
    const latest = await sessions.load(sessionId)
    if (!latest.ok) return latest
    if (!latest.data) return failure("会话不存在")
    const state = latest.data
    if ((state.messageIds?.length ?? 0) >= state.history.length) return indexed(state)
    const messageIds = [...(state.messageIds ?? [])]
    while (messageIds.length < state.history.length) messageIds.push(crypto.randomUUID())
    state.messageIds = messageIds
    const valid = indexed(state)
    if (!valid.ok) return valid
    const saved = await sessions.save(sessionId, state)
    return saved.ok ? valid : saved
  }
  if (mode === "full") return owner.runExclusive(sessionId, migrate)
  return await owner.tryRunExclusive?.(sessionId, migrate) ?? failure("旧会话需要分配消息标识，请在宿主空闲时读取完整历史后重试", 409)
}

type TextRow = Pick<MessageExcerpt, "messageId" | "role" | "text">

/** Read-only view of conversation text. System messages, call arguments and tool results are private. */
export class SessionHistoryReader {
  constructor(private readonly sessions: SessionStore) {}

  private async *rows(sessionId: string, signal?: AbortSignal): AsyncGenerator<Result<TextRow>> {
    if (signal?.aborted) { yield failure("历史读取已取消", 499); return }
    const loaded = await loadIndexedHistory(this.sessions, sessionId, "recent")
    if (!loaded.ok) { yield loaded; return }
    const snapshot = loaded.data
    let page: Pick<IndexedSession, "history" | "messageIds" | "historyOffset"> = snapshot
    let count = page.history.length
    while (true) {
      for (let i = count - 1; i >= 0; i--) {
        if (signal?.aborted) { yield failure("历史读取已取消", 499); return }
        const row = page.history[i]
        if ((row.role === "user" || row.role === "assistant") && row.content.length)
          yield success({ messageId: page.messageIds[i], role: row.role, text: row.content })
      }
      const offset = page.historyOffset
      if (!offset) return
      if (signal?.aborted) { yield failure("历史读取已取消", 499); return }
      if (this.sessions.readPreviousHistoryPage) {
        const previous = await this.sessions.readPreviousHistoryPage(sessionId, snapshot, offset)
        if (!previous.ok) { yield previous; return }
        page = previous.data
        count = page.history.length
      } else if (this.sessions.prependHistory) {
        const previous = await this.sessions.prependHistory(sessionId, snapshot, 1)
        if (!previous.ok) { yield previous; return }
        count = offset - (snapshot.historyOffset ?? 0)
      } else { yield failure("会话仓库缺少历史分页读取能力"); return }
      const nextOffset = page.historyOffset ?? 0
      if (!Number.isSafeInteger(nextOffset) || nextOffset < 0 || count <= 0 ||
          count !== offset - nextOffset || count > page.history.length || page.messageIds.length !== page.history.length) {
        yield failure("历史分页游标或消息标识无效")
        return
      }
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
