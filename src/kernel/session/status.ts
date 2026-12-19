import { success } from "../result.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionStatus } from "../../interfaces/session.js"
import type { SessionRecord, SessionStore } from "../../interfaces/persistence.js"
import type { TaskState } from "../../interfaces/task.js"

export type { SessionStatus } from "../../interfaces/session.js"

/** 由快照和锁推导任务状态：存储里是运行中、但没有人持锁的任务视为失联。 */
export function taskState(record: SessionRecord | null, held: boolean): TaskState {
  const task = record?.snapshot.task
  if (!task) return { status: "idle" }
  if (task.suspension) return { status: "suspended", taskId: task.taskId, suspension: structuredClone(task.suspension) }
  return held ? { status: "running", taskId: task.taskId } : { status: "stalled", taskId: task.taskId }
}

/** 宿主读取的会话摘要。会话不存在时 data 为 null。 */
export async function getSessionStatus(sessions: Pick<SessionStore, "read" | "lock">, sessionId: string): Promise<Result<SessionStatus | null>> {
  const read = await sessions.read(sessionId)
  if (!read.ok || !read.data) return read.ok ? success(null) : read
  const held = await sessions.lock.isHeld(sessionId)
  if (!held.ok) return held
  const { snapshot, queue } = read.data
  return success({
    state: taskState(read.data, held.data),
    ...(snapshot.task && { mode: snapshot.task.mode ?? "execute" }),
    unverified: snapshot.unverified.map(({ operationId, call }) => ({ operationId, toolName: call.name })),
    ...(snapshot.contextUsage && { contextUsage: structuredClone(snapshot.contextUsage) }),
    messageCount: snapshot.conversation.offset + snapshot.conversation.messages.length,
    queued: queue.length
  })
}
