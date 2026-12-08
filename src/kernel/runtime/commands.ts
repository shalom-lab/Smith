import { failure, success } from "../result.js"
import { approvalRuleFor, callKey } from "../tools/approval.js"
import { validateAnswers } from "../tools/questions.js"
import { closeCalls, historyEnd, messagesFor, newTask, toolMessage, userMessage } from "./records.js"
import type { Approved } from "./tool-calls.js"
import type { RuntimeEnv } from "./env.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionChange, SessionRecord } from "../../interfaces/persistence.js"
import { INVALID_COMMAND, type StoredMessage, type TaskCheckpoint, type TaskCommand } from "../../interfaces/task.js"

/** 命令解除挂起后要提交的变化，以及批准时下一次分发要带的凭据。 */
export interface Resolution { readonly change: SessionChange; readonly approved?: Approved }

const invalid = (msg: string) => failure(msg, INVALID_COMMAND)

function describeState(task: TaskCheckpoint | null, held: boolean): string {
  if (!task) return "当前空闲"
  if (task.suspension) return "任务挂起，原因是" + { question: "等待回答", approval: "等待审批", budget: "步数预算用完", error: "出错" }[task.suspension.reason]
  return held ? "任务正在运行" : "任务已失联"
}

/** 解除挂起：继续同一任务，pending 第一项的处理方式由挂起原因决定。 */
function resume(task: TaskCheckpoint, rest: Partial<TaskCheckpoint>, append: StoredMessage[] = []): SessionChange {
  return { task: { ...task, suspension: null, ...rest }, ...(append.length && { append }) }
}

/**
 * 在会话锁下按当前状态校验命令，返回要提交的变化。held 表示调用方之外还有执行方，
 * 运行中的任务只有在无人持锁（失联）时才能 resume。
 */
export function resolveCommand(env: RuntimeEnv, record: SessionRecord, command: TaskCommand): Result<Resolution> {
  const task = record.snapshot.task
  const suspension = task?.suspension
  switch (command.kind) {
    case "answer": {
      if (!task || suspension?.reason !== "question" || suspension.callId !== command.callId)
        return invalid("没有等待这个回答的问题：" + describeState(task ?? null, true))
      const answers = validateAnswers(suspension.ask, command.answers)
      if (!answers.ok) return failure(answers.msg, 400)
      return success({ change: resume(task, { pending: task.pending.slice(1) }, [toolMessage(command.callId, answers)]) })
    }
    case "approve": {
      if (!task || suspension?.reason !== "approval" || suspension.callId !== command.callId)
        return invalid("没有等待这个审批的调用：" + describeState(task ?? null, true))
      const rule = command.remember ? approvalRuleFor(task.pending[0].call, task.toolScope) : undefined
      return success({
        change: { ...resume(task, {}), ...(rule && { approvalRules: [...record.snapshot.approvalRules, rule] }) },
        approved: { callId: command.callId, token: suspension.token }
      })
    }
    case "deny": {
      if (!task || suspension?.reason !== "approval" || suspension.callId !== command.callId)
        return invalid("没有等待这个审批的调用：" + describeState(task ?? null, true))
      const reason = command.reason?.trim()
      const denied = failure("用户拒绝了本次操作" + (reason ? "：" + reason : ""), 403)
      return success({ change: resume(task, { pending: task.pending.slice(1), denied: [...task.denied, callKey(task.pending[0].call)] },
        [toolMessage(command.callId, denied)]) })
    }
    case "continue": {
      if (!task || suspension?.reason !== "budget") return invalid("任务没有因为步数预算挂起：" + describeState(task ?? null, true))
      const extra = command.extraSteps ?? env.options.maxSteps
      if (!Number.isSafeInteger(extra) || extra < 1) return failure("追加的步数必须是正整数", 400)
      return success({ change: resume(task, { stepLimit: task.stepLimit + extra }) })
    }
    case "retry": {
      if (!task || suspension?.reason !== "error") return invalid("任务没有因为出错挂起：" + describeState(task ?? null, true))
      return success({ change: resume(task, {}) })
    }
    case "resume": {
      if (!task || suspension) return invalid("没有失联的任务：" + describeState(task ?? null, false))
      const closed = closeCalls(task.pending, task.taskId, task.toolScope, historyEnd(record), true)
      return success({ change: { task: { ...task, pending: closed.rest }, ...(closed.append.length && { append: closed.append }),
        unverified: [...record.snapshot.unverified, ...closed.unverified] } })
    }
    case "retryOperation": {
      if (task) return invalid("请在任务结束后重试操作：" + describeState(task, true))
      const op = record.snapshot.unverified.find(item => item.operationId === command.operationId)
      if (!op) return failure("没有这个待核实的操作", 404)
      const next = newTask(env.options.maxSteps, op.toolScope, undefined, env.origin)
      const call = { ...op.call, id: crypto.randomUUID() }
      return success({ change: {
        append: [userMessage("重试之前结果未知的操作：" + op.call.name),
          { id: crypto.randomUUID(), role: "assistant", content: "", calls: [call] }],
        prompt: env.options.systemPrompt,
        task: { ...next, pending: [{ call, operationId: op.operationId }] },
        unverified: record.snapshot.unverified.filter(item => item.operationId !== op.operationId)
      } })
    }
    case "stop":
      return invalid("停止不在会话锁下处理")
  }
}

/**
 * 挂起时收到用户消息：把消息当作用户的回应。问题记为未回答，审批记为拒绝，
 * 预算挂起按默认步数追加，出错时重试；消息作为插话追加，任务带着它继续。
 */
export function resolveWithMessages(env: RuntimeEnv, record: SessionRecord): Result<SessionChange> {
  const task = record.snapshot.task
  const suspension = task?.suspension
  if (!task || !suspension) return invalid("任务没有挂起")
  const queued = messagesFor(record, task.taskId)
  if (!queued.length) return invalid("没有用户回应")
  const append: StoredMessage[] = []
  let next: TaskCheckpoint = { ...task, suspension: null }
  if (suspension.reason === "question") {
    append.push(toolMessage(suspension.callId, failure("用户没有回答这个问题，而是发来了新消息", 409)))
    next = { ...next, pending: task.pending.slice(1) }
  } else if (suspension.reason === "approval") {
    append.push(toolMessage(suspension.callId, failure("用户没有批准这个操作，而是发来了新消息", 403)))
    next = { ...next, pending: task.pending.slice(1), denied: [...task.denied, callKey(task.pending[0].call)] }
  } else if (suspension.reason === "budget") {
    next = { ...next, stepLimit: task.stepLimit + env.options.maxSteps }
  }
  append.push(...queued.map(item => userMessage(item.text, true)))
  return success({ task: next, append, dequeue: queued.map(item => item.id) })
}
