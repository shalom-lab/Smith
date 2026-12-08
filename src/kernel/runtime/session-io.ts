import { checkCheckpoint } from "../session/checkpoint.js"
import { failure } from "../result.js"
import { isPagedSessionStore } from "../../session/store.js"
import { liveContextUsage } from "../session/context-usage.js"
import type { Result } from "../../interfaces/result.js"
import type { EventOrigin } from "../../interfaces/events.js"
import type { Session, SessionStore, PagedSessionStore } from "../../interfaces/session.js"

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
  if (loaded.ok && loaded.data) return checkCheckpoint(loaded.data)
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
    const full = await options.sessions.load(options.sessionId, origin)
    return full.ok && full.data ? checkCheckpoint(full.data) : full
  }
  return loaded
}

export async function saveSession(
  options: SessionIoOptions & {
    startedTask?: string
    onActiveCheckpoint?: () => void
  },
  state: Session
): Promise<Result<void>> {
  const { sessions, sessionId } = options
  const checked = checkCheckpoint(state)
  if (!checked.ok) return checked
  const usage = liveContextUsage(sessions, sessionId)
  if (usage === null) delete state.contextUsage
  else if (usage !== undefined) state.contextUsage = usage
  const result = state.historyOffset !== undefined && isPagedSessionStore(sessions)
    ? await sessions.saveRecent(sessionId, state)
    : await sessions.save(sessionId, state)
  if (result.ok && state.active && options.startedTask && state.taskId === options.startedTask) {
    options.onActiveCheckpoint?.()
  }
  return result
}

export type { PagedSessionStore }
