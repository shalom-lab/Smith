import { failure, type Result } from "../core/result.js"
import type { EventOrigin } from "../core/events.js"
import type { Session, SessionStore, PagedSessionStore } from "../session/store.js"
import { isPagedSessionStore } from "../session/store.js"
import { liveContextUsage } from "../session/context-usage.js"

export type SessionIoOptions = {
  sessions: SessionStore
  sessionId: string
  requireExisting?: boolean
}

export async function readRecent(
  options: SessionIoOptions,
  origin?: EventOrigin
): Promise<Result<Session | null>> {
  const { sessions, sessionId, requireExisting } = options
  if (requireExisting && !sessions.ownership) return failure("受管会话需要共享会话锁")
  const loaded = await (isPagedSessionStore(sessions)
    ? sessions.loadRecent(sessionId, origin)
    : sessions.load(sessionId, origin))
  return loaded.ok && !loaded.data && requireExisting
    ? failure("会话已删除或不存在", 404)
    : loaded
}

export async function loadForUpdate(
  options: SessionIoOptions,
  origin?: EventOrigin
): Promise<Result<Session | null>> {
  const loaded = await readRecent(options, origin)
  if (!loaded.ok) return loaded
  const state = loaded.data
  if (state?.historyOffset !== undefined && (state.inFlight || state.pendingOperations?.length)) {
    return options.sessions.load(options.sessionId, origin)
  }
  return loaded
}

export type SaveHooks = {
  startedTask?: string
  onActiveCheckpoint?: () => void
}

export async function saveSession(
  state: Session,
  options: SessionIoOptions,
  hooks?: SaveHooks
): Promise<Result<void>> {
  const { sessions, sessionId } = options
  const usage = liveContextUsage(sessions, sessionId)
  if (usage === null) delete state.contextUsage
  else if (usage !== undefined) state.contextUsage = usage
  const result = state.historyOffset !== undefined && isPagedSessionStore(sessions)
    ? await sessions.saveRecent(sessionId, state)
    : await sessions.save(sessionId, state)
  if (result.ok && state.active && hooks?.startedTask && state.taskId === hooks.startedTask) {
    hooks.onActiveCheckpoint?.()
  }
  return result
}

export type { PagedSessionStore }
