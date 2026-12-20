import { storedSelection } from "../storage/model-selection.js"
import { failure, success } from "../core/result.js"
import { emitSafely } from "../core/events.js"
import { z } from "zod"
import { Catalog } from "../config/catalog.js"
import { sessionMetaSchema, type SessionMeta, type SessionDirectoryStore, type ManagedSessionStore } from "../interfaces/session.js"
import type { IStorage } from "../interfaces/storage.js"
import { MemoryStorage, WebStorage, WebStorageReaderWriter } from "../storage/storage.js"
import { SessionHistoryPages, type SessionStorage } from "./history-pages.js"
import { BrowserOwnership, MemoryOwnership } from "./ownership.js"
import { StoredSessionInputQueue } from "./input-queue.js"
import type { Session, SessionStore, PagedSessionStore, SessionOwnership } from "../interfaces/session.js"
import type { Result } from "../interfaces/result.js"
import type { EventSink, EventOrigin } from "../interfaces/events.js"
export type {
  Pending, PendingApproval, Session, SessionPending, HistoryPage, SessionStore, PagedSessionStore
} from "../interfaces/session.js"

const pagingMethods = ["loadRecent", "saveRecent", "prependHistory", "archivedCallIds"] as const

export function isPagedSessionStore(store: SessionStore): store is PagedSessionStore {
  return pagingMethods.every(key => typeof store[key] === "function")
}

/** Read-only status views can still accept a standalone loadRecent. Task execution needs the complete group. */
export function sessionPaging(store: SessionStore): Result<PagedSessionStore | null> {
  if (isPagedSessionStore(store)) return success(store)
  if (!pagingMethods.some(key => store[key] !== undefined)) return success(null)
  const missing = pagingMethods.filter(key => typeof store[key] !== "function")
  return failure("会话仓库分页接口不完整，缺少 " + missing.join("、"), 400)
}
const localAccess = new MemoryOwnership()
export class StoredSessionDirectory extends Catalog<SessionMeta[]> implements SessionDirectoryStore {
  constructor(storage: IStorage, ownership?: SessionOwnership) {
    super(storage, "smith:session-directory", z.array(z.preprocess(storedSelection, sessionMetaSchema)), () => [], ownership)
  }
}

export class StoredSessions implements PagedSessionStore, ManagedSessionStore {
  readonly inputQueue: StoredSessionInputQueue
  private readonly pages: SessionHistoryPages
  private readonly incremental = new WeakSet<Session>()
  protected pageOwner?: SessionOwnership
  readonly activityIndex?: () => Promise<Result<Map<string, number>>>
  readonly indexActivity?: (sessionId: string) => Promise<Result<number | null>>
  constructor(private readonly storage: SessionStorage, private readonly events?: EventSink,
    readonly ownership?: SessionOwnership) {
    this.inputQueue = new StoredSessionInputQueue(storage, ownership ?? new MemoryOwnership())
    this.pages = new SessionHistoryPages(storage)
    this.pageOwner = ownership
    if (storage.keys && storage.applyBatch) {
      this.activityIndex = () => this.pages.activityIndex()
      this.indexActivity = sessionId => this.access(sessionId, () => this.pages.indexActivity(sessionId))
    }
  }
  // Short storage operations share a separate lock from the runtime's whole-turn lease.
  private access<T>(sessionId: string, work: () => Promise<Result<T>>) {
    if (this.pageOwner) {
      // Resource IDs of Web Storage wrappers can differ between tabs. The host's
      // shared owner already identifies the backend; only the session belongs in this key.
      return this.pageOwner.runExclusive(JSON.stringify(["smith:history-access", sessionId]), work)
    }
    return localAccess.runExclusive(JSON.stringify(["smith:history-access", this.storage.coordinationId ?? null, sessionId]), work)
  }
  async load(sessionId: string, origin?: EventOrigin, recent = false) {
    const result = await this.access(sessionId, () => this.pages.load(sessionId, recent))
    emitSafely(this.events, { type: result.ok ? "session_loaded" : "session_error", sessionId, detail: result.msg },
      origin ?? result.data?.origin)
    return result
  }
  loadRecent(sessionId: string, origin?: EventOrigin) { return this.load(sessionId, origin, true) }
  inspectRecent(sessionId: string) { return this.access(sessionId, () => this.pages.load(sessionId, true)) }
  readPreviousHistoryPage(sessionId: string, snapshot: Session, beforeOffset: number) {
    return this.access(sessionId, () => this.pages.previous(sessionId, snapshot, beforeOffset))
  }
  prependHistory(sessionId: string, state: Session, pages = 1) { return this.access(sessionId, () => this.pages.prepend(sessionId, state, pages)) }
  historyProgress(state: Session) { return this.pages.historyProgress(state) }
  archivedCallIds(state: Session) { return this.pages.archivedCallIds(state) }
  async saveRecent(sessionId: string, state: Session) {
    this.incremental.add(state)
    try { return await this.save(sessionId, state) }
    finally { this.incremental.delete(state) }
  }
  async save(sessionId: string, session: Session) {
    const recent = this.incremental.delete(session)
    const result = await this.access(sessionId, () => this.pages.save(sessionId, session, recent))
    emitSafely(this.events, { type: result.ok ? "session_saved" : "session_error", sessionId, detail: result.msg }, session.origin)
    return result
  }
  async remove(sessionId: string): Promise<Result<void>> {
    return this.access(sessionId, () => this.pages.remove(sessionId))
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

