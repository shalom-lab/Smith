// Kernel: runtime, tool registry, context building, Result and events.
export * from "./kernel/index.js"
export * from "./smith.js"

// Contracts: the types every layer depends on, plus the codes and schemas hosts check against.
export * from "./interfaces/index.js"
export {
  STOPPED_CALL, UNKNOWN_OUTCOME, INVALID_COMMAND, SUSPEND_REASONS, taskCommandSchema, taskOutcomeSchema, taskStateSchema
} from "./interfaces/task.js"
export { TOOL_ERRORS } from "./interfaces/tools.js"

// Domains: each owns its schemas, storage and tool definitions.
export * from "./session/store.js"
export * from "./session/manager.js"
export { SessionHistoryReader, type HistorySearch, type MessageRead, type HistoryMatch,
  type HistorySearchPage, type MessageExcerpt } from "./session/history-reader.js"

export * from "./session/plan.js"
export { planTool } from "./session/tools/plan.js"
export { historyTools } from "./session/tools/history.js"

export { sessionFileTools } from "./session/tools/files.js"
export * from "./workspace/files.js"
export * from "./workspace/manager.js"
export * from "./workspace/store.js"
export { FileWriteReceipts, fileTools, fileReceipt, mountedFileTools, type MountAccess, type MountedFiles } from "./workspace/tools.js"
export * from "./project/manager.js"
export * from "./project/store.js"
export { projectFileTools } from "./project/tools.js"
export type { Workspace, WorkspaceMount, WorkspaceRecord, WorkspaceStore } from "./interfaces/workspace.js"
export type { ProjectStore } from "./interfaces/project.js"
export * from "./session/memory.js"
export * from "./session/tools/memory.js"
export * from "./kernel/memory/retrieval.js"
export { localMemoryExtractor } from "./kernel/memory/extraction.js"
