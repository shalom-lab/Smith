// Compatibility entry for existing hosts. New hosts can import the kernel from ./core.
export * from "./core.js"

// Adapters — platform / provider drivers (also available via subpath exports)
export { type OpenAICompatibleOptions, OpenAICompatibleAdapter } from "./model/openai-compatible.js"
export { resolveOpenAIProtocol, createOpenAIAdapter, OPENAI_PROTOCOLS, type OpenAIProtocol } from "./model/openai-protocol.js"
export { OpenAIResponsesAdapter } from "./model/openai-responses.js"
export { testModel } from "./model/test-model.js"
export { type IndexedDBOptions, IndexedDBStorage } from "./storage/indexeddb.js"
export { type SQLiteDatabase, SQLiteStorage } from "./storage/sqlite.js"
export { openHostStorage, type HostStorage } from "./storage/host.js"
export {
  withWorkspaceEvents, validateWorkspacePath, validateWorkspaceText, type WorkspaceText,
  type WorkspaceWrite, type WorkspaceEntry, type WorkspaceDirectoryListing, type WorkspaceFiles,
  MAX_WORKSPACE_BYTES
} from "./workspace/files.js"
export { StorageWorkspaceFiles } from "./workspace/storage.js"
export { BrowserDirectoryWorkspaceFiles } from "./workspace/browser-directory.js"
export { TauriWorkspaceFiles, type TauriWorkspaceFS } from "./workspace/tauri.js"

// Host helpers — optional product wiring (slash commands, workers, config, orchestration)
export {
  ConfigManager, type PromptTemplate, type PromptInput, type PromptKind, PromptManager,
  type ProviderConfig, type ProviderInfo, type CredentialResolver,
  type ConnectionProbe, ProviderManager, OPENAI_COMPATIBLE_PRESETS, getProviderPresets,
  type ProviderPreset, type ProviderPresetId
} from "./config/index.js"
export {
  attachLogger, type LogEntry, type LogLevel, type LogContext, type LogFilter, type LogPage,
  type Logger, type LogStore, StoredLogs, DiagnosticLogger
} from "./logging/logger.js"
export { FileWriteReceipts, registerFileTools, registerProjectFileTools, registerSessionFileTools } from "./tools/workspace.js"
export * from "./mcp.js"
export { registerPlanTool, type PlanSnapshot, PlanStore } from "./tools/plan.js"
export { registerHistoryTools } from "./tools/history.js"
export { registerStatusTool, registerDiagnosticsTool, registerModelCatalogTool } from "./tools/host-services.js"
export { registerPromptPresetTools } from "./tools/prompt-presets.js"
export * from "./orchestration.js"
export * from "./host.js"
export { OpenAICompatibleEmbeddings } from "./model/embeddings.js"
