import type { TokenUsage } from "./model.js"
import type { ContextUsageSnapshot } from "./session.js"

/** 任务执行时发出的通知。运行时和工具目录只发这些。 */
export type KernelEvent =
  | { type: "tool_registered" | "tool_unregistered"; detail: string }
  | { sessionId: string; type: "context_ready"; detail: string; contextUsage?: ContextUsageSnapshot | null }
  | { sessionId: string; type: "model_end"; detail: string; usage?: TokenUsage }
  | { sessionId: string; type: "task_started" | "suspended" | "done" | "output_truncated" | "model_start" | "model_delta" | "error" | "stopped"; detail: string }
  | { sessionId: string; type: "tool_call" | "tool_start" | "tool_progress"; callId: string; detail: string }
  | { sessionId: string; type: "tool_result"; callId: string; detail: string; code: number }

/** 目录和会话管理的通知。运行时不根据这些事件做决定。 */
export type HostEvent =
  | { type: "workspace_files_changed"; workspaceId: string; detail: string }
  | { type: "config_changed" | "prompts_changed" | "providers_changed" | "default_model_changed" | "projects_changed"; detail: string }
  | { sessionId: string; type: "session_saved" | "session_error" | "session_model_changed" | "input_queue_changed"
      | "session_project_changed" | "session_workspaces_changed" | "session_pin_changed" | "session_archive_changed" | "session_created" | "session_renamed" | "session_cleared" | "session_deleted"; detail: string }
  | { owner: import("./memory.js").MemoryOwner; type: "memory_changed"; detail: "saved" | "deleted" | "cleared" }

/** 总线上的一条通知，是内核事件和宿主事件的并集。先看 type，再读这个事件携带的字段。 */
export type AgentEvent = KernelEvent | HostEvent
/** 标明事件来自哪个 Agent、属于哪次执行链路。子任务可用 subTraceId 单独追踪。 */
export interface EventOrigin { agentId: string; traceId: string; subTraceId?: string }
/** 供界面或日志统一消费的事件。type 是较粗的分类，phase 保留内核的具体事件名。 */
export interface AgentStandardEvent extends EventOrigin {
  contextUsage?: ContextUsageSnapshot | null
  usage?: TokenUsage
  sessionId?: string
  callId?: string
  type: "think" | "message" | "tool_call" | "error" | "status_change"
  content: string
  isInnerThought: boolean
  timestamp: number
  phase: KernelEvent["type"] | HostEvent["type"]
}
/** 内核通过 emit 发出通知。宿主可以接入事件总线，把同一条通知送给多个订阅者。 */
export interface EventSink { emit(event: AgentEvent, origin?: EventOrigin): void }
