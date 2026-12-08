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
export { SessionNotes, type SessionNoteInput, type SessionNoteSummary, type SessionNote, type SessionNotePage } from "./session/notes.js"
export * from "./session/plan.js"
export { planTool } from "./session/tools/plan.js"
export { historyTools } from "./session/tools/history.js"
export { noteTools, saveNoteTool } from "./session/tools/notes.js"
export { sessionFileTools } from "./session/tools/files.js"
export * from "./workspace/files.js"
export * from "./workspace/manager.js"
export * from "./workspace/store.js"
export { fileTools, mountedFileTools, type MountAccess, type MountedFiles } from "./workspace/tools.js"
export * from "./project/manager.js"
export * from "./project/store.js"
export { projectFileTools } from "./project/tools.js"
export type { Workspace, WorkspaceMount, WorkspaceRecord, WorkspaceStore } from "./interfaces/workspace.js"
export type { ProjectStore } from "./interfaces/project.js"

// Adapters: model providers, storage drivers, platform file systems and MCP.
export * from "./adapters/openai/index.js"
export * from "./adapters/storage.js"
export * from "./adapters/browser/index.js"
export * from "./adapters/node/workspace.js"
export * from "./adapters/tauri/workspace.js"
export * from "./adapters/mcp/client.js"
export * from "./adapters/mcp/server.js"

// Host: configuration, diagnostics, slash commands, workers and orchestration.
export * from "./host/config/index.js"
export { modelCatalogTool, promptPresetTools } from "./host/config/tools.js"
export * from "./host/logging/logger.js"
export { diagnosticsTool } from "./host/logging/tools.js"
export * from "./host/orchestration/orchestrator.js"
export * from "./host/worker.js"
export * from "./host/slash.js"
