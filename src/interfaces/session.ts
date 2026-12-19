import { z } from "zod"
import type { Result } from "./result.js"
import { workspaceMountInputSchema, workspaceMountSchema, type WorkspaceMount } from "./workspace.js"
import { toolScopeSchema, type ToolScope } from "./tools.js"
import { contextUsageSchema, type Message, type ProviderSelection } from "./model.js"
import type { StoredMessage, TaskState } from "./task.js"

export const sessionMetaSchema = z.object({
  id: z.string().min(1), title: z.string(), createdAt: z.number(), updatedAt: z.number(),
  providerId: z.string().optional(), modelName: z.string().optional(),
  projectId: z.string().min(1).max(256).regex(/\S/).optional(),
  /** 删除已开始。失败后保留记录，供重试和清理关联。 */
  deleting: z.literal(true).optional(),
  archived: z.boolean().optional(),
  pinned: z.boolean().optional(),
  defaultMountId: z.string().min(1).optional(),
  membershipVersion: toolScopeSchema.shape.membershipVersion,
  /** 只保存会话直接关联的目录。项目目录按 projectId 读取。 */
  workspaces: z.array(workspaceMountSchema).refine(mounts =>
    new Set(mounts.map(m => m.id)).size === mounts.length &&
    new Set(mounts.map(m => m.workspaceId)).size === mounts.length)
})

/** 显示在会话列表里的资料，例如标题、模型和所属项目。读取列表时无需加载整段历史。 */
export type SessionMeta = z.infer<typeof sessionMetaSchema> & { unreadable?: true }

/** 会话列表单独存放标题、归属等轻量元数据，更新时由存储协调并发。 */
export interface SessionDirectoryStore {
  read(): Promise<Result<SessionMeta[]>>
  edit<T>(change: (entries: SessionMeta[]) => Result<T>, committed?: () => void): Promise<Result<T>>
}

export const newSessionSchema = sessionMetaSchema.pick({ title: true, providerId: true, modelName: true,
  projectId: true }).partial().extend({
  defaultWorkspaceId: z.string().min(1).optional(),
  workspaces: z.array(workspaceMountInputSchema).optional(),
  systemPrompt: z.string().optional(), promptTemplateId: z.string().optional()
}).strict()

/** 宿主新建会话时可填写的资料，例如标题、工作区、系统提示或模板 ID。 */
export interface NewSession extends z.infer<typeof newSessionSchema> {}

/** 一条当前可用的目录关联。source 说明由项目共享，还是由本会话直接添加。 */
export type SessionWorkspace = WorkspaceMount & { source: "project" | "session" }

/** 管理会话自己的关联，并为文件工具合并项目权限。解除关联保留底层文件。 */
export interface SessionWorkspaces {
  attach(sessionId: string, input: z.input<typeof workspaceMountInputSchema>): Promise<Result<WorkspaceMount>>
  setDefaultMount(sessionId: string, mountId: string | null): Promise<Result<void>>
  update(sessionId: string, mountId: string, patch: { makeIndependent?: true; enabled?: boolean; label?: string; mode?: WorkspaceMount["mode"] }): Promise<Result<WorkspaceMount>>
  detach(sessionId: string, mountId: string): Promise<Result<void>>
  /** 界面取得当前全部可用目录。 */
  list(sessionId: string): Promise<Result<SessionWorkspace[]>>
  /** 新任务开始时调用一次，恢复任务时沿用已保存的范围。 */
  snapshot(sessionId: string): Promise<Result<ToolScope>>
  listMounts(scope: ToolScope): Promise<Result<SessionWorkspace[]>>
  withMount<T>(scope: ToolScope, mountId: string | undefined, access: "read" | "write",
    work: (mount: SessionWorkspace) => Promise<Result<T>>): Promise<Result<T>>
}

/** 宿主管理会话目录和历史。模型执行只依赖 SessionStore。 */
export interface SessionManager {
  readonly requireExisting: boolean
  create(input?: NewSession): Promise<Result<SessionMeta>>
  list(): Promise<Result<SessionMeta[]>>
  get(id: string): Promise<Result<SessionMeta | null>>
  archive(id: string): Promise<Result<void>>
  restore(id: string): Promise<Result<void>>
  rename(id: string, title: string): Promise<Result<void>>
  setPinned(id: string, pinned: boolean): Promise<Result<void>>
  /** 传目标项目 ID 可加入或切换项目，传 null 可移出。保留历史和会话直接关联的工作区。 */
  setProject(id: string, projectId: string | null): Promise<Result<void>>
  checkDeletion(id: string): Promise<Result<void>>
  delete(id: string, expectedProjectId?: string, expectedBuiltIn?: string | null): Promise<Result<void>>
  readonly workspaces: SessionWorkspaces
  getModel(id: string): Promise<Result<ProviderSelection | null>>
  /** 传 null 清除会话自己的模型选择，改用宿主默认模型。 */
  setModel(id: string, selection: ProviderSelection | null): Promise<Result<void>>
  applyPrompt(id: string, templateId: string): Promise<Result<void>>
  getHistoryWindow?(id: string, minimum?: number): Promise<Result<{
    history: StoredMessage[]; offset: number; progress?: { turns: number; steps: number }
  }>>
  getHistory(id: string): Promise<Result<StoredMessage[]>>
  addMessage(id: string, message: Message): Promise<Result<void>>
  addMessages(id: string, messages: readonly Message[]): Promise<Result<void>>
  deleteMessage(id: string, messageId: string): Promise<Result<void>>
  clearMessages(id: string): Promise<Result<void>>
}

const textRole = z.enum(["user", "assistant"])

export const searchHistorySchema = z.strictObject({
  query: z.string().trim().min(1).max(128).optional().describe("Literal, case-sensitive text. Omit to browse recent messages."),
  role: textRole.optional(),
  limit: z.number().int().min(1).max(20).optional(),
  beforeId: z.string().min(1).optional().describe("Continue using nextBeforeId from the preceding page.")
})

export const readMessageSchema = z.strictObject({
  messageId: z.string().min(1),
  offset: z.number().int().nonnegative().optional().describe("UTF-16 offset. Use nextOffset to continue."),
  length: z.number().int().min(2).max(2048).optional().describe("Maximum UTF-16 code units to return.")
})

/** 查找旧消息的条件。可指定文字、角色、页大小，或用 beforeId 接着向前查找。 */
export type HistorySearch = z.infer<typeof searchHistorySchema>
/** 按消息 ID 读取正文的一段。偏移量和长度按 UTF-16 码元计数，与 JavaScript 字符串一致。 */
export type MessageRead = z.infer<typeof readMessageSchema>

export const contextUsageSnapshotSchema = z.object({
  usage: contextUsageSchema, measuredAt: z.number().int().nonnegative(),
  providerId: z.string().optional(), modelName: z.string().optional()
})

/** 记录某种模型配置下估算的上下文占用和测量时间，供会话界面展示。 */
export type ContextUsageSnapshot = z.infer<typeof contextUsageSnapshotSchema>

export const noteIdSchema = z.string().min(1).max(512)

export const noteInputSchema = z.strictObject({
  title: z.string().trim().min(1).max(120),
  body: z.string().min(1).max(4096).refine(text => text.trim().length > 0)
})

export const noteSummarySchema = z.strictObject({
  id: noteIdSchema, sequence: z.number().int().positive(), title: noteInputSchema.shape.title,
  createdAt: z.number().int().nonnegative()
})

/** 创建一条会话笔记所需的标题和正文。 */
export type SessionNoteInput = z.infer<typeof noteInputSchema>
/** 列表中一条笔记的摘要。包含 ID、顺序和标题，按 ID 可以另取正文。 */
export type SessionNoteSummary = z.infer<typeof noteSummarySchema>

/** 会话附带的数据，例如另存的计划。删除会话时会调用清理方法，失败后应允许重试。 */
export interface SessionResource {
  removeSession(sessionId: string): Promise<Result<void>>
}

/** 宿主读取的会话摘要：任务状态、待核实操作、上下文用量和消息数。 */
export interface SessionStatus {
  mode?: "plan" | "execute"
  state: TaskState
  unverified: { operationId: string; toolName: string }[]
  contextUsage?: ContextUsageSnapshot
  messageCount: number
  queued: number
}

/** 一条完整的会话笔记，在摘要字段之外包含正文。 */
export interface SessionNote extends SessionNoteSummary { body: string }

/** 一页笔记摘要。用 nextCursor 继续翻页，值为 null 时表示结束。 */
export interface SessionNotePage { items: SessionNoteSummary[]; nextCursor: number | null }

/** 搜索命中的一条历史消息，给出消息 ID、文字片段及片段起点，方便继续读原文。 */
export interface HistoryMatch {
  messageId: string
  role: NonNullable<HistorySearch["role"]>
  snippet: string
  offset: number
}

/** 一页历史搜索结果。传回 nextBeforeId 可以继续检索更早的消息。 */
export interface HistorySearchPage { items: HistoryMatch[]; nextBeforeId?: string }

/** 一次读回的消息正文片段。totalLength 是全文长度，nextOffset 是继续读取的位置。 */
export interface MessageExcerpt extends Pick<HistoryMatch, "messageId" | "role" | "offset"> {
  text: string
  totalLength: number
  nextOffset?: number
}

export const planStepsSchema = z.array(z.strictObject({
  description: z.string().trim().min(1), status: z.enum(["pending", "in_progress", "completed"])
}))

export const planSchema = z.strictObject({ version: z.number().int().nonnegative(), steps: planStepsSchema })

/** 某次任务的计划及版本。更新方可据此检查是否有人先修改了计划。 */
export type PlanSnapshot = z.infer<typeof planSchema>
