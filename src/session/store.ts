import { failure, type Result } from "../core/result.js"
import type { EventSink, EventOrigin } from "../core/events.js"
import { MemoryStorage, toJsonValue, WebStorage, WebStorageReaderWriter, type IStorage } from "../storage/storage.js"
import { decodeSession } from "./codec.js"
import type { Message, ToolCall } from "../model/adapter.js"
import type { Ask } from "../tools/questions.js"
import { BrowserOwnership, MemoryOwnership, type SessionOwnership } from "./ownership.js"
import { SessionInbox } from "./inbox.js"
export interface Pending extends Ask { callId: string }
export interface PendingApproval {
  approvalId: string
  call: ToolCall
  preview: string
  preconditionToken: string
}
export interface Session {
  taskId?: string
  consumedInputIds?: string[]
  operationId?: string
  pendingOperations?: { operationId: string; call: ToolCall; historyIndex: number;
    retryCallId?: string; retryOperationId?: string }[]
  origin?: EventOrigin
  prompt: string
  history: Message[]
  /** Assigned lazily for snapshots created before the history manager was installed. */
  messageIds?: string[]
  updatedAt?: number
  expanded: string[]
  pending: Pending | null
  approval?: PendingApproval | null
  denied?: string[]
  /** A dispatched call whose outcome has not yet been committed. */
  inFlight?: ToolCall | null
  remaining: ToolCall[]
  rounds: number
  active: boolean
}
export interface SessionStore {
  readonly inbox?: Pick<SessionInbox, "read" | "append" | "acknowledge" | "finish" | "interrupt" | "removeSession">
  readonly ownership?: SessionOwnership
  load(id: string, origin?: EventOrigin): Promise<Result<Session | null>>
  save(id: string, session: Session): Promise<Result<void>>
}
export class StoredSessions implements SessionStore {
  readonly inbox: SessionInbox
  constructor(private readonly storage: Pick<IStorage, "get" | "set"> & Partial<Pick<IStorage, "remove">>, private readonly events?: EventSink,
    readonly ownership?: SessionOwnership) { this.inbox = new SessionInbox(storage, ownership ?? new MemoryOwnership()) }
  async load(id: string, origin?: EventOrigin) {
    const stored = await this.storage.get("smith:session:" + id)
    const result = stored.ok ? decodeSession(stored.data) : stored
    this.events?.emit({ type: result.ok ? "session_loaded" : "session_error", sessionId: id, detail: result.msg },
      origin ?? result.data?.origin)
    return result
  }
  async save(id: string, session: Session) {
    const messageIds = [...(session.messageIds ?? [])]
    if (messageIds.length > session.history.length || new Set(messageIds).size !== messageIds.length)
      return failure("会话消息标识与历史不一致")
    while (messageIds.length < session.history.length) messageIds.push(crypto.randomUUID())
    const updatedAt = Date.now()
    const encoded = toJsonValue({ ...session, messageIds, updatedAt })
    const checked = encoded.ok ? decodeSession(encoded.data) : encoded
    const result = checked.ok && encoded.ok ? await this.storage.set("smith:session:" + id, encoded.data) : failure(checked.msg)
    if (result.ok) { session.messageIds = messageIds; session.updatedAt = updatedAt }
    this.events?.emit({ type: result.ok ? "session_saved" : "session_error", sessionId: id, detail: result.msg }, session.origin)
    return result
  }
  async remove(id: string): Promise<Result<void>> {
    const key = "smith:session:" + id
    return this.storage.remove ? this.storage.remove(key) : this.storage.set(key, null)
  }
}
export class MemorySessions extends StoredSessions {
  constructor(events?: EventSink) { super(new MemoryStorage(), events, new MemoryOwnership()) }
}
type SessionWebStorage = Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>
function hasRemoveItem(storage: SessionWebStorage): storage is Required<SessionWebStorage> {
  return typeof storage.removeItem === "function"
}
export class BrowserSessions extends StoredSessions {
  constructor(storage: SessionWebStorage, events?: EventSink, ownership?: SessionOwnership) {
    super(hasRemoveItem(storage) ? new WebStorage(storage) : new WebStorageReaderWriter(storage), events, ownership ?? new BrowserOwnership())
  }
}

