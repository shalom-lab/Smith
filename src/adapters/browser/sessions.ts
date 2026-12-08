import { StoredSessions } from "../../session/store.js"
import { BrowserLock } from "./lock.js"
import { WebStorage, WebStorageReaderWriter } from "./web-storage.js"
import type { EventSink } from "../../interfaces/events.js"
import type { SessionLock } from "../../interfaces/persistence.js"

type SessionWebStorage = Pick<Storage, "getItem" | "setItem"> & Partial<Pick<Storage, "removeItem">>
function hasRemoveItem(storage: SessionWebStorage): storage is Required<SessionWebStorage> {
  return typeof storage.removeItem === "function"
}
export class BrowserSessions extends StoredSessions {
  constructor(storage: SessionWebStorage, events?: EventSink, lock?: SessionLock) {
    super(hasRemoveItem(storage) ? new WebStorage(storage) : new WebStorageReaderWriter(storage), events, lock ?? new BrowserLock())
    // Legacy direct snapshot access also works in hosts without the Web Locks API.
    if (!lock && !globalThis.navigator?.locks) this.pageOwner = undefined
  }
}

