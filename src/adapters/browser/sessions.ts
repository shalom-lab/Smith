import { StoredSessions } from "../../session/store.js"
import { BrowserOwnership } from "./ownership.js"
import { WebStorage, WebStorageReaderWriter } from "./web-storage.js"
import type { EventSink } from "../../interfaces/events.js"
import type { SessionOwnership } from "../../interfaces/session.js"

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

