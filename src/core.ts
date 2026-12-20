export type { AgentInput, ImageInput, ModelModality, ReasoningEffort, ResponseFormat, ModelCapabilities, ModelDefinition, ModelSelection } from "./interfaces/model.js"
export { SMITH_VERSION } from "./version.js"
export { type NotifyType, type Result, success, failure, alertFailure, describe } from "./core/result.js"
export { emitSafely, type AgentEvent, type AgentStandardEvent, type EventOrigin, type EventSink, EventBus } from "./core/events.js"
export {
  startsTurn, modelMessage, type ToolSpec, type ToolCall, type Message, type Reply, type TokenUsage,
  type ModelConfig, type ModelRequest, type LLMAdapter, type DiscoveredModel,
  type ModelCatalogAdapter, type ModelBinding
} from "./model/adapter.js"
export { buildContext, buildPagedContext, type Budget, type ContextBuilder } from "./model/context.js"
export type { ContextSection, ContextSections, ContextSectionScope } from "./model/context-sections.js"
export {
  measureContextUsage, contextUsageSchema, type ContextSectionKind, type ContextUsageCategory,
  type ContextUsage
} from "./model/context-usage.js"
export type { BudgetUnit } from "./model/context-budget.js"
export { createSummarizingContextBuilder, type HistorySummarizer } from "./model/summary.js"
export {
  isPagedSessionStore, sessionPaging, type Pending, type PendingApproval, type Session, type SessionPending,
  type HistoryPage, type SessionStore, type PagedSessionStore, StoredSessionDirectory,
  StoredSessions, MemorySessions, BrowserSessions
} from "./session/store.js"
export { getSessionStatus, getSessionContextUsage, type ContextUsageSnapshot, type SessionStatus } from "./session/status.js"
export { type SessionOwnership, MemoryOwnership, BrowserOwnership } from "./session/ownership.js"
export {
  toJsonValue, type IStorage, type JsonValue, type StorageChange, MemoryStorage,
  WebStorageReaderWriter, WebStorage
} from "./storage/storage.js"
export {
  boundGuardRevision, toolScopeSchema, type ToolScope, type Visibility, type Permission,
  type ToolCapability, type ToolSource, type ToolInfo, type ToolSearchPage, type ToolPolicy,
  type Grant, type ToolGrants, type ExecutionScope, type BoundExecutionScope, type OperationContext, type OperationOutcome,
  type ToolPreview, type ApprovalBinding, type GuardedTool, type ToolRegistrationOptions, type ToolDefinition, type ToolContext, type ToolPreviewContext, type ToolInvocation,
  type ScopedTools, STALE_APPROVAL, ToolRegistry
} from "./tools/registry.js"
export { defineTool } from "./tools/definition.js"
export { standardToolGrants, toolPermissions, ToolPermissions } from "./tools/permissions.js"
export { smithToolCategories, toolCategorySchema, type ToolCategory } from "./tools/categories.js"
export { createToolGrants, type ToolGrantRules } from "./tools/category-grants.js"
export { validateAnswers, askSchema, answerSchema, answersSchema, type Ask, type Answer } from "./tools/questions.js"
export { type Outcome, type RuntimeOptions, AgentRuntime } from "./runtime/agent.js"
export type { AgentMode } from "./interfaces/session.js"
export type { AgentApprovals, AgentContext, AgentInputQueue, InputQueue, AgentOperations } from "./interfaces/runtime.js"
export { type SessionModels, type SmithOptions, type SmithSessionOptions, Smith } from "./smith.js"
export {
  countConversationProgress, type SessionMeta, type SessionWorkspace, type SessionWorkspaces,
  type NewSession, type StoredMessage, type SessionResource, SessionManager
} from "./session/manager.js"
export { WorkspaceManager } from "./workspace/manager.js"
export { StoredWorkspaces } from "./workspace/store.js"
export { StoredProjects } from "./workspace/project-store.js"
export {
  type ProjectDeletion, type ProjectWorkspaceMode, type ProjectWorkspace, type Project, type ProjectAccessSnapshot,
  ProjectManager
} from "./workspace/projects.js"
export type { Workspace, WorkspaceMount, WorkspaceRecord, WorkspaceStore } from "./interfaces/workspace.js"
export type { ProjectStore } from "./interfaces/project.js"
export {
  sameInputRoute, expectedModelSchema, type InputRoute, type InputQueueEntry,
  StoredSessionInputQueue
} from "./session/input-queue.js"
export { SessionHistoryReader, type HistorySearch, type MessageRead, type HistoryMatch,
  type HistorySearchPage, type MessageExcerpt } from "./session/history-reader.js"
export { localMemoryExtractor } from "./memory/extraction.js"
export { CosineVectorIndex } from "./memory/retrieval.js"
export { StoredMemory } from "./session/memory.js"
export type { MemoryEntry, MemoryQuery, MemoryPage, MemoryChange, MemoryStore, MemoryOwner, MemoryScope, MemoryOptions, MemoryExtractor, EmbeddingProvider, VectorIndex, MemorySnapshot } from "./interfaces/memory.js"
export { modelErrorKinds, type ModelErrorKind } from "./interfaces/result.js"
export { classifyModelError, ModelRequestError } from "./model/errors.js"
