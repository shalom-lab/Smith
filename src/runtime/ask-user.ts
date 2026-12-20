import { setCheckpoint } from "../session/checkpoint.js"
import { saveSession } from "./session-io.js"
import { failure, success } from "../core/result.js"
import { markOperation } from "./operations.js"
import type { RuntimeServices } from "./services.js"
import { emitToolEvent, emitRuntime } from "./services.js"
import { invokeDelegation, parseAnswers } from "./tool-builtins.js"
import type { Result } from "../interfaces/result.js"
import type { ToolCall } from "../interfaces/model.js"
import type { Session } from "../interfaces/session.js"
import type { Outcome } from "../interfaces/runtime.js"
import { askSchema } from "../interfaces/tools.js"
import { validateAnswers } from "../tools/questions.js"

export type AskUserHandled =
  | { status: "waiting"; outcome: Extract<Outcome, { status: "waiting_user_reply" }> }
  | { status: "continued"; result: Result<unknown> }

/** Handle builtin ask_user: human wait, agent delegation, or validation failure. */
export async function handleAskUser(
  services: RuntimeServices,
  state: Session,
  call: ToolCall,
  signal: AbortSignal
): Promise<Result<AskUserHandled>> {
  if (services.allowAskUser === false) {
    return success({ status: "continued", result: failure("当前实例未开放 ask_user") })
  }
  const parsed = askSchema.safeParse(call.args)
  if (!parsed.success) {
    return success({ status: "continued", result: failure(parsed.error.message) })
  }
  if (parsed.data.responder && parsed.data.responder !== "human") {
    const delegation = services.delegation
    const answer = delegation?.answer
    const responder = parsed.data.responder
    if (!answer || !delegation.roles.includes(responder)) {
      return success({ status: "continued", result: failure("当前实例未开放该 Agent 回答者") })
    }
    if (!services.origin) return failure("缺少事件来源")
    const marked = await markOperation(services, state, call)
    if (!marked.ok) return marked
    emitToolEvent(services, "tool_start", call, call.name)
    signal.throwIfAborted()
    const reply = await invokeDelegation("ask_user.answer", parseAnswers,
      () => answer.call(delegation, responder, parsed.data, services.origin!, signal, services.tools.permission,
        state.toolScope && Object.freeze({ ...state.toolScope })))
    let result: Result<unknown> = reply
    if (reply.ok) {
      const matched = validateAnswers(parsed.data, reply.data)
      if (!matched.ok) result = matched
    }
    setCheckpoint(state, { kind: "running" })
    return success({ status: "continued", result })
  }
  emitToolEvent(services, "tool_start", call, call.name)
  signal.throwIfAborted()
  const pending = { callId: call.id, questions: parsed.data.questions }
  setCheckpoint(state, { kind: "question", pending })
  const saved = await saveSession(services, state)
  if (!saved.ok) return saved
  emitRuntime(services, "waiting_user_reply", call.id)
  return success({
    status: "waiting",
    outcome: { status: "waiting_user_reply", pending }
  })
}
