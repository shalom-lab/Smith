import type { PagedSessionStore, SessionStore } from "../../interfaces/session.js"

export function isPagedSessionStore(store: SessionStore): store is PagedSessionStore {
  return typeof store.loadRecent === "function" && typeof store.saveRecent === "function" &&
    typeof store.prependHistory === "function" && typeof store.archivedCallIds === "function"
}
