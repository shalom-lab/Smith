import type { Result } from "../core/result.js"
import { emitSafely, type EventSink, type EventOrigin } from "../core/events.js"
import { MemoryStorage, WebStorage, WebStorageReaderWriter } from "../storage/storage.js"
import { SessionHistoryPages, type SessionStorage } from "./history-pages.js"
import type { Message, ToolCall } from "../model/adapter.js"
import type { Ask } from "../tools/questions.js"
import { BrowserOwnership, MemoryOwnership, type SessionOwnership } from "./ownership.js"
import { SessionInbox, type InputRoute } from "./inbox.js"
import type { ContextUsageSnapshot } from "./context-usage.js"
import type { ToolScope } from "../tools/registry.js"
export interface Pending extends Ask { callId: string }
export interface PendingApproval {
  approvalId: string
  call: ToolCall
  preview: string
  preconditionToken: string
}
export interface Session {
  contextUsage?: ContextUsageSnapshot
  taskId?: string
  toolScope?: ToolScope
  expectedModel?: InputRoute
  consumedInputIds?: string[]
  operationId?: string
  pendingOperations?: { operationId: string; call: ToolCall; historyIndex: number;
    executionId?: string; toolScope?: ToolScope; retryCallId?: string; retryOperationId?: string }[]
  origin?: EventOrigin
  prompt: string
  history: Message[]
  /** Number of earlier messages omitted from a loadRecent view. */
  historyOffset?: number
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
export interface HistoryPage {
  history: Session["history"]
  messageIds: string[]
  historyOffset: number
}
export interface SessionStore {
  readonly inbox?: Pick<SessionInbox, "read" | "append" | "acknowledge" | "finish" | "interrupt" | "removeSession">
    & Partial<Pick<SessionInbox, "appendRouted" | "defer">>
  readonly ownership?: SessionOwnership
  load(id: string, origin?: EventOrigin): Promise<Result<Session | null>>
  save(id: string, session: Session): Promise<Result<void>>
  loadRecent?(id: string, origin?: EventOrigin): Promise<Result<Session | null>>
  /** Read a detached recent snapshot for UI estimates without publishing a runtime load event. */
  inspectRecent?(id: string): Promise<Result<Session | null>>
  /** Read the page ending at beforeOffset from this loadRecent snapshot without growing or moving its history. */
  readPreviousHistoryPage?(id: string, snapshot: Session, beforeOffset: number): Promise<Result<HistoryPage>>
  /** Prepend up to this many immutable pages. Infinity loads all earlier messages. */
  prependHistory?(id: string, state: Session, pages?: number): Promise<Result<void>>
  /** Checkpoint metadata and appended messages. Use full load/save to edit older messages. */
  saveRecent?(id: string, state: Session): Promise<Result<void>>
  archivedCallIds?(state: Session): readonly string[]
}
const localAccess = new MemoryOwnership()
export class StoredSessions implements SessionStore {
  readonly inbox: SessionInbox
  private readonly pages: SessionHistoryPages
  private readonly incremental = new WeakSet<Session>()
  protected pageOwner?: SessionOwnership
  readonly activityIndex?: () => Promise<Result<Map<string, number>>>
  readonly indexActivity?: (id: string) => Promise<Result<number | null>>
  constructor(private readonly storage: SessionStorage, private readonly events?: EventSink,
    readonly ownership?: SessionOwnership) {
    this.inbox = new SessionInbox(storage, ownership ?? new MemoryOwnership())
    this.pages = new SessionHistoryPages(storage)
    this.pageOwner = ownership
    if (storage.keys && storage.applyBatch) {
      this.activityIndex = () => this.pages.activityIndex()
      this.indexActivity = id => this.access(id, () => this.pages.indexActivity(id))
    }
  }
  // Short storage operations share a separate lock from the runtime's whole-turn lease.
  private access<T>(id: string, work: () => Promise<Result<T>>) {
    if (this.pageOwner) {
      // Resource IDs of Web Storage wrappers can differ between tabs. The host's
      // shared owner already identifies the backend; only the session belongs in this key.
      return this.pageOwner.runExclusive(JSON.stringify(["smith:history-access", id]), work)
    }
    return localAccess.runExclusive(JSON.stringify(["smith:history-access", this.storage.coordinationId ?? null, id]), work)
  }
  async load(id: string, origin?: EventOrigin, recent = false) {
    const result = await this.access(id, () => this.pages.load(id, recent))
    emitSafely(this.events, { type: result.ok ? "session_loaded" : "session_error", sessionId: id, detail: result.msg },
      origin ?? result.data?.origin)
    return result
  }
  loadRecent(id: string, origin?: EventOrigin) { return this.load(id, origin, true) }
  inspectRecent(id: string) { return this.access(id, () => this.pages.load(id, true)) }
  readPreviousHistoryPage(id: string, snapshot: Session, beforeOffset: number) {
    return this.access(id, () => this.pages.previous(id, snapshot, beforeOffset))
  }
  prependHistory(id: string, state: Session, pages = 1) { return this.access(id, () => this.pages.prepend(id, state, pages)) }
  archivedCallIds(state: Session) { return this.pages.archivedCallIds(state) }
  async saveRecent(id: string, state: Session) {
    this.incremental.add(state)
    try { return await this.save(id, state) }
    finally { this.incremental.delete(state) }
  }
  async save(id: string, session: Session) {
    const recent = this.incremental.delete(session)
    const result = await this.access(id, () => this.pages.save(id, session, recent))
    emitSafely(this.events, { type: result.ok ? "session_saved" : "session_error", sessionId: id, detail: result.msg }, session.origin)
    return result
  }
  async remove(id: string): Promise<Result<void>> {
    return this.access(id, () => this.pages.remove(id))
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
    // Legacy direct snapshot access also works in hosts without the Web Locks API.
    if (!ownership && !globalThis.navigator?.locks) this.pageOwner = undefined
  }
}

