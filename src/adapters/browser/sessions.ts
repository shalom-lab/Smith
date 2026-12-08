import { StoredSessions } from "../../session/store.js"
import { BrowserLock } from "./lock.js"
import { WebStorage } from "./web-storage.js"
import type { EventSink } from "../../interfaces/events.js"
import type { SessionLock } from "../../interfaces/persistence.js"

/** 存在 localStorage 或 sessionStorage 中的会话。默认用 Web Locks 协调同源的多个标签页。 */
export class BrowserSessions extends StoredSessions {
  constructor(storage: ConstructorParameters<typeof WebStorage>[0], events?: EventSink, lock: SessionLock = new BrowserLock()) {
    super(new WebStorage(storage), events, lock)
  }
}
