// Kernel: runtime, tool registry, context building, Result and events.
export * from "./kernel/index.js"
export * from "./smith.js"

// Domains: each owns its schemas, storage and tool registration.
export * from "./session/store.js"
export * from "./session/manager.js"
export * from "./session/input-queue.js"
export { SessionHistoryReader, type HistorySearch, type MessageRead, type HistoryMatch,
  type HistorySearchPage, type MessageExcerpt } from "./session/history-reader.js"
export { SessionNotes, type SessionNoteInput, type SessionNoteSummary, type SessionNote, type SessionNotePage } from "./session/notes.js"
export * from "./session/plan.js"
export { registerPlanTool } from "./session/tools/plan.js"
export { registerHistoryTools } from "./session/tools/history.js"
export { registerNoteTools } from "./session/tools/notes.js"
export { registerSessionFileTools } from "./session/tools/files.js"
export * from "./workspace/files.js"
export * from "./workspace/manager.js"
export * from "./workspace/store.js"
export { registerFileTools, registerMountedFileTools, type MountAccess, type MountedFiles } from "./workspace/tools.js"
export * from "./project/manager.js"
export * from "./project/store.js"
export { registerProjectFileTools } from "./project/tools.js"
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
export { registerModelCatalogTool, registerPromptPresetTools } from "./host/config/tools.js"
export * from "./host/logging/logger.js"
export { registerDiagnosticsTool } from "./host/logging/tools.js"
export * from "./host/orchestration/orchestrator.js"
export * from "./host/worker.js"
export * from "./host/slash.js"
