import { queuedInput } from "../model/input.js"
import { success } from "../result.js"
import { emit } from "./events.js"
import { closeCalls, historyEnd, messagesFor } from "./records.js"
import type { RuntimeEnv } from "./env.js"
import type { Result } from "../../interfaces/result.js"
import type { StoredMessage, TaskOutcome } from "../../interfaces/task.js"

/** 停止时调用方最多等待有副作用的工具这么久，之后把它记为结果未知。 */
export const STOP_GRACE_MS = 2_000

/**
 * 按停止表结束当前任务：保留已经生成的文字，收尾还没写入结果的调用，退回还没被取走的消息。
 * 调用方须持有会话锁。没有任务时视为已经停止。
 */
export async function closeStopped(env: RuntimeEnv, partial = ""): Promise<Result<TaskOutcome>> {
  let drafts: ReturnType<typeof queuedInput>[] = []
  const committed = await env.options.sessions.commit(env.sessionId, current => {
    const task = current.snapshot.task
    drafts = []
    if (!task) return success({})
    const append: StoredMessage[] = partial.trim()
      ? [{ id: crypto.randomUUID(), role: "assistant", content: partial, stopReason: "stopped" }] : []
    const closed = closeCalls(task.pending, task.taskId, task.toolScope, historyEnd(current) + append.length)
    append.push(...closed.append)
    const queued = messagesFor(current, task.taskId)
    drafts = queued.map(queuedInput)
    return success({ append, task: null, unverified: [...current.snapshot.unverified.filter(op => !closed.unverified.some(x => x.operationId === op.operationId)), ...closed.unverified],
      ...(queued.length && { dequeue: queued.map(item => item.id) }) })
  })
  if (!committed.ok) return committed
  emit(env, "stopped", "任务已停止")
  return success({ status: "stopped", drafts })
}
