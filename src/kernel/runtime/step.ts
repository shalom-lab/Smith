import { failure, success } from "../result.js"
import { buildRequest } from "./context.js"
import { callModel, selectModel } from "./model.js"
import { sameTask } from "./records.js"
import type { RuntimeEnv } from "./env.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionRecord } from "../../interfaces/persistence.js"
import type { StoredMessage, TaskCheckpoint } from "../../interfaces/task.js"

/** 一步的结果：回复已经提交，或模型生成被插话打断（不计步数，下一步带上插话重来）。 */
export type StepResult = "replied" | "interrupted"

export interface StepControl {
  readonly signal: AbortSignal
  /** 每次模型请求一个新的打断信号。插话到达时触发，只中止这次生成。 */
  interruption(): AbortSignal
  /** 流式文字。停止时保存已经生成的部分。 */
  onText(text: string): void
}

/** 已经出现在近期窗口里的调用 ID。模型重复使用旧 ID 时换成新的，避免结果配错。 */
function usedCallIds(messages: readonly StoredMessage[]): Set<string> {
  const used = new Set<string>()
  for (const message of messages) {
    if (message.role === "assistant") for (const call of message.calls ?? []) used.add(call.id)
    if (message.role === "tool") used.add(message.callId)
  }
  return used
}

/**
 * 一次模型请求：选模型、构建上下文、调用模型，然后在一次提交里追加回复、步数加一、
 * 记下待执行的调用（各带新的 operationId）和这次请求的上下文用量。失败结果由调用方转为挂起。
 */
export async function modelStep(env: RuntimeEnv, record: SessionRecord, task: TaskCheckpoint,
  control: StepControl): Promise<Result<StepResult>> {
  const { signal } = control
  const binding = await selectModel(env.options, signal, task.route)
  if (!binding.ok) return binding
  const visible = env.tools.describe(task.expanded).map(tool => tool.spec)
  const tools = binding.data.capabilities.tools ? visible : []
  const request = await buildRequest(env, record, tools, binding.data, signal)
  if (!request.ok) return request
  const interrupt = control.interruption()
  const generation = AbortSignal.any([signal, interrupt])
  let replied
  try {
    replied = await callModel(env, task.steps + 1, request.data, binding.data, generation, control.onText)
  } catch (error) {
    if (signal.aborted) throw error
    if (interrupt.aborted) return success("interrupted")
    throw error
  }
  if (!replied.ok) return replied
  const { reply, streamed, usage } = replied.data
  const truncated = reply.stopReason === "length"
  const content = truncated && !reply.content ? streamed : reply.content
  if (truncated && !content.trim()) return failure("模型达到输出上限，尚未返回可显示的正文")
  let calls = truncated ? [] : reply.calls ?? []
  if (!calls.length && !content.trim()) return failure("模型没有返回正文或工具调用")
  if (calls.length && !tools.length) return failure("当前模型不支持工具调用，或本任务没有可用工具")
  if (new Set(calls.map(call => call.id)).size !== calls.length) return failure("模型返回了重复的调用 ID")
  const used = usedCallIds(record.snapshot.conversation.messages)
  calls = calls.map(call => used.has(call.id) ? { ...call, id: crypto.randomUUID() } : call)
  const scope = binding.data.capabilities.tools ? binding.data.adapter.continuationScope?.(request.data.model) : undefined
  const message: StoredMessage = {
    id: crypto.randomUUID(), role: "assistant", content, ...(reply.structured && { structured: reply.structured }), ...(calls.length && { calls }),
    ...(truncated && { stopReason: "length" as const }),
    ...(!truncated && reply.continuation && reply.continuation.scope === scope && { continuation: reply.continuation })
  }
  const saved = await env.options.sessions.commit(env.sessionId, current => {
    const latest = sameTask(current, task.taskId)
    if (!latest.ok) return latest
    if (latest.data.steps !== task.steps || latest.data.suspension || latest.data.pending.length)
      return failure("任务已被其他执行方推进", 409)
    return success({
      append: [message],
      task: { ...latest.data, steps: latest.data.steps + 1,
        pending: calls.map(call => ({ call, operationId: crypto.randomUUID() })) },
      contextUsage: usage
    })
  })
  return saved.ok ? success("replied") : saved
}
