export * from "./core.js"

// Adapters: model providers, storage drivers, platform file systems and MCP.
export * from "./adapters/openai/index.js"
export * from "./adapters/storage.js"
export * from "./adapters/browser/index.js"
export * from "./adapters/tauri/workspace.js"
export * from "./mcp.js"

// Host: configuration, diagnostics, workers and orchestration.
export * from "./host/config/index.js"
export { modelCatalogTool, promptPresetTools } from "./host/config/tools.js"
export * from "./host/logging/logger.js"
export { diagnosticsTool } from "./host/logging/tools.js"
export * from "./orchestration.js"
export * from "./host.js"
export { SMITH_VERSION } from "./kernel/version.js"
