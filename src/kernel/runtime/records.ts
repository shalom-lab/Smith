import { userMessage as toUserMessage } from "../model/input.js"
import type { AgentInput } from "../../interfaces/model.js"
import { failure, success } from "../result.js"
import type { Result } from "../../interfaces/result.js"
import type { EventOrigin } from "../../interfaces/events.js"
import type { QueuedMessage, SessionRecord } from "../../interfaces/persistence.js"
import type { ToolScope } from "../../interfaces/tools.js"
import {
  STOPPED_CALL, UNKNOWN_OUTCOME, type ModelRoute, type PlannedCall, type StoredMessage, type TaskCheckpoint,
  type TaskOutcome, type UnverifiedOperation
} from "../../interfaces/task.js"

export const stoppedResult = (): Result<never> => failure("任务已停止，这个调用没有执行", STOPPED_CALL)
export const unknownResult = (why = "任务停止或中断时调用仍在执行"): Result<never> =>
  failure(why + "，结果未知。可以核实或重试这个操作", UNKNOWN_OUTCOME)

export function toolMessage(callId: string, result: Result<unknown>): StoredMessage {
  return { id: crypto.randomUUID(), role: "tool", callId, result: result.ok && result.data === undefined ? success(null) : result }
}

export function userMessage(text: AgentInput, steer = false): Extract<StoredMessage, { role: "user" }> {
  return { id: crypto.randomUUID(), ...toUserMessage(text, steer) }
}

export function newTask(stepLimit: number, toolScope?: ToolScope, route?: ModelRoute, origin?: EventOrigin): TaskCheckpoint {
  return { taskId: crypto.randomUUID(), steps: 0, stepLimit, ...(toolScope && { toolScope }), ...(route && { route }),
    ...(origin && { origin }), expanded: [], pending: [], denied: [], suspension: null }
}

/** 完整历史的长度。新追加的消息从这个位置开始。 */
export function historyEnd(record: SessionRecord): number {
  return record.snapshot.conversation.offset + record.snapshot.conversation.messages.length
}

export function lastMessage(record: SessionRecord): StoredMessage | undefined {
  return record.snapshot.conversation.messages.at(-1)
}

/** 当前任务的插话，或挂起时用户的回应。 */
export function messagesFor(record: SessionRecord, taskId: string): QueuedMessage[] {
  return record.queue.filter(item => item.taskId === taskId)
}

/** 由记录推导任务停下来的样子。等待会话锁的调用方据此得知结果。 */
export function outcomeOf(record: SessionRecord): TaskOutcome {
  const task = record.snapshot.task
  if (task?.suspension) return { status: "suspended", suspension: structuredClone(task.suspension) }
  const last = [...record.snapshot.conversation.messages].reverse().find(message => message.role === "assistant")
  if (last?.role === "assistant" && last.stopReason === "stopped") return { status: "stopped", drafts: [] }
  return { status: "done", text: last?.role === "assistant" ? last.content : "",
    ...(last?.role === "assistant" && last.structured && { structured: last.structured }),
    ...(last?.role === "assistant" && last.stopReason === "length" && { truncated: true as const }) }
}

/**
 * 停止或恢复时收尾还没写入结果的调用：已经开始的记为结果未知并列入待核实，没开始的记为已停止。
 * base 是这批消息在完整历史中的起始位置。
 */
export function closeCalls(pending: readonly PlannedCall[], taskId: string, toolScope: ToolScope | undefined,
  base: number, onlyStarted = false): { append: StoredMessage[]; unverified: UnverifiedOperation[]; rest: PlannedCall[] } {
  const append: StoredMessage[] = []
  const unverified: UnverifiedOperation[] = []
  const rest: PlannedCall[] = []
  for (const item of pending) {
    if (onlyStarted && !item.started) { rest.push(item); continue }
    if (item.started) unverified.push({ operationId: item.operationId, taskId, call: item.call,
      ...(toolScope && { toolScope }), historyIndex: base + append.length })
    append.push(toolMessage(item.call.id, item.started ? unknownResult() : stoppedResult()))
  }
  return { append, unverified, rest }
}

export function sameTask(record: SessionRecord, taskId: string): Result<TaskCheckpoint> {
  const task = record.snapshot.task
  return task?.taskId === taskId ? success(task) : failure("任务已经结束或被替换", 409)
}
