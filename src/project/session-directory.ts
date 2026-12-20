import { storedSelection } from "../kernel/storage/model-selection.js"
import { z } from "zod"
import { Catalog } from "../kernel/storage/catalog.js"
import { sessionMetaSchema, type SessionDirectoryStore, type SessionMeta } from "../interfaces/session.js"
import type { IStorage } from "../interfaces/storage.js"
import type { SessionLock } from "../interfaces/persistence.js"

export class StoredSessionDirectory extends Catalog<SessionMeta[]> implements SessionDirectoryStore {
  constructor(storage: IStorage, lock?: SessionLock) {
    super(storage, "smith:session-directory", z.array(z.preprocess(storedSelection, sessionMetaSchema)), () => [], lock)
  }
}
