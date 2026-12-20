import type { AgentInput } from "../interfaces/model.js"
import type { InputRoute } from "../interfaces/session.js"
import type { Answer } from "../interfaces/tools.js"

export type { Outcome, RuntimeOptions, ModelSource } from "../interfaces/runtime.js"

export type TaskAction =
  | { kind: "input"; input: AgentInput; receipt?: string; expectedModel?: InputRoute }
  | { kind: "resumeTask"; taskId: string }
  | { kind: "answer"; callId: string; answers: Answer[] }
  | { kind: "approval"; approvalId: string; approved: boolean }
  | { kind: "retry"; retryId: string; requireNotCompleted: boolean }
  | { kind: "recoverSteering" }
