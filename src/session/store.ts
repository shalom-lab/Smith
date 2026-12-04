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

export function isPagedSessionStore(store: SessionStore): store is PagedSessionStore {
  return typeof store.loadRecent === "function" && typeof store.saveRecent === "function" &&
    typeof store.prependHistory === "function" && typeof store.archivedCallIds === "function"
}
const localAccess = new MemoryOwnership()
// Older directories stored one direct link. Derive its ID so repeated reads agree before the next write.
const directoryEntry = z.preprocess(row => {
  if (row && typeof row === "object" && !("workspaces" in row) && !("projectId" in row) &&
      "workspaceId" in row && "id" in row && typeof row.workspaceId === "string") {
    return { ...row, workspaces: [{ id: "session-" + row.id, workspaceId: row.workspaceId,
      label: row.workspaceId, mode: "read-write" }] }
  }
  return row
}, sessionMetaSchema)
export class StoredSessionDirectory extends Catalog<SessionMeta[]> implements SessionDirectoryStore {
  constructor(storage: IStorage, ownership?: SessionOwnership) {
    super(storage, "smith:session-directory", z.array(directoryEntry), () => [], ownership)
  }
}

export class StoredSessions implements PagedSessionStore, ManagedSessionStore {
  readonly inputQueue: StoredSessionInputQueue
  private readonly pages: SessionHistoryPages
  private readonly incremental = new WeakSet<Session>()
  protected pageOwner?: SessionOwnership
  readonly activityIndex?: () => Promise<Result<Map<string, number>>>
  readonly indexActivity?: (id: string) => Promise<Result<number | null>>
  constructor(private readonly storage: SessionStorage, private readonly events?: EventSink,
    readonly ownership?: SessionOwnership) {
    this.inputQueue = new StoredSessionInputQueue(storage, ownership ?? new MemoryOwnership())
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

