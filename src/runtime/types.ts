import type { Pending, PendingApproval } from "../session/store.js"

/** Terminal and waiting outcomes returned by AgentRuntime public methods. */
export type Outcome =
  | { status: "done"; text: string }
  | { status: "truncated"; text: string }
  | { status: "waiting_user_reply"; pending: Pending }
  | { status: "waiting_approval"; pending: PendingApproval }
