import { z } from "zod"
import type { EventOrigin } from "./events.js"
import type { Result } from "./result.js"
import { workspaceMountInputSchema, workspaceMountSchema, type WorkspaceMount } from "./workspace.js"
import { askSchema, toolScopeSchema, type ToolScope } from "./tools.js"
import { contextUsageSchema, type ToolCall, type Message, type ProviderSelection } from "./model.js"

export const pendingQuestionSchema = askSchema.extend({ callId: z.string() })

/** 保存一次尚未回答的提问。恢复时用 callId 找到原来的工具调用，用问题 ID 对应每个回答。 */
export type Pending = z.infer<typeof pendingQuestionSchema>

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
  delete(id: string): Promise<Result<void>>
  readonly workspaces: SessionWorkspaces
  getModel(id: string): Promise<Result<ProviderSelection | null>>
  setModel(id: string, providerId: string, modelName: string): Promise<Result<void>>
  setModel(id: string, selection: null): Promise<Result<void>>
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

/** 目录管理比执行循环多用到删除和可选的活动时间索引。 */
export interface ManagedSessionStore extends SessionStore {
  remove(id: string): Promise<Result<void>>
  activityIndex?(): Promise<Result<Map<string, number>>>
  indexActivity?(id: string): Promise<Result<number | null>>
}

export const expectedModelSchema = z.object({ providerId: z.string(), modelName: z.string(), routeKey: z.string().optional() })

/** 用户提交输入时选定的模型连接，用于判断排队文字能否交给当前任务。 */
export type InputRoute = z.infer<typeof expectedModelSchema>

export const agentModeSchema = z.enum(["execute", "plan"])
export type AgentMode = z.infer<typeof agentModeSchema>

export const inputQueueEntrySchema = z.object({ mode: agentModeSchema.optional(), id: z.string(), text: z.string(), taskId: z.string().nullable(), expectedModel: expectedModelSchema.optional() })

/** 队列中已收到的一条输入。id 用于确认消费，taskId 为 null 表示等待作为独立输入处理。 */
export type InputQueueEntry = z.infer<typeof inputQueueEntrySchema>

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

/** 协调同一会话的写入者。需要独占修改时把操作交给 runExclusive，让它持有执行权直到操作完成。 */
export interface SessionOwnership {
  runExclusive<T>(sessionId: string, action: () => Promise<Result<T>>): Promise<Result<T>>
  /** 如果已有写入者持有执行权，立即返回 undefined，调用方可以决定稍后再试。 */
  tryRunExclusive?<T>(sessionId: string, action: () => Promise<Result<T>>): Promise<Result<T> | undefined>
}

/** 等用户确认的工具调用。保存预览及对应的状态凭据，恢复后才能核对用户批准的是哪次修改。 */
export interface PendingApproval {
  approvalId: string
  call: ToolCall
  preview: string
  preconditionToken: string
}

/** 跨任务保留的对话内容和最近一次模型用量。 */
type ConversationState = {
  prompt: string
  history: Message[]
  /** 近期快照省略的早期消息条数。读取更早的历史时用它定位分页。 */
  historyOffset?: number
  /** 与 history 按位置对应的消息 ID。旧快照可在需要时补齐。 */
  messageIds?: string[]
  updatedAt?: number
  contextUsage?: ContextUsageSnapshot
}

/** 任务运行和恢复时使用的模型、授权范围及执行进度。 */
type TaskState = {
  mode?: AgentMode
  /** 标识本次任务。一次任务可以多次请求模型，也可能中途等待回答或审批。 */
  taskId?: string
  origin?: EventOrigin
  expectedModel?: InputRoute
  toolScope?: ToolScope
  expanded: string[]
  remaining: ToolCall[]
  /** 当前任务已经计入的模型请求轮次，用于限制该任务的请求预算。会话界面的对话轮数另按历史统计。 */
  rounds: number
  active: boolean
}

/** 已领取的输入和需要核实结果的工具操作，可能跨任务保留。 */
type RecoveryState = {
  consumedInputIds?: string[]
  operationId?: string
  pendingOperations?: { operationId: string; call: ToolCall; historyIndex: number;
    executionId?: string; toolScope?: ToolScope; retryCallId?: string; retryOperationId?: string; retryVerified?: boolean }[]
}

/** 仍以扁平快照保存，兼容原有会话记录。 */
export type Session = ConversationState & TaskState & RecoveryState & SessionPending

/** 会话挂起时允许保存的组合。类型约束可防止同一时刻既等待回答又等待工具审批。 */
export type SessionPending = { denied?: string[] } & (
  | { pending: Pending; approval?: null; inFlight?: null }
  | { pending: null; approval: PendingApproval; inFlight?: null }
  | { pending: null; approval?: null; inFlight?: ToolCall | null }
)

/** 一页历史消息及对应 ID，historyOffset 表示这页之前还有多少条消息。 */
export interface HistoryPage {
  history: Session["history"]
  messageIds: string[]
  historyOffset: number
}

type Commit = () => Promise<Result<void>>

/** 模型仍在运行时，宿主也能把用户输入放进队列。收尾时，队列把新到的输入和任务保存协调起来。 */
export interface SessionInputQueue {
  read(id: string): Promise<Result<InputQueueEntry[]>>
  /** 在队列锁下操作尚未领取的条目。回调返回 null 表示移除。成功结果为 false 表示条目已离开队列。 */
  updatePending(id: string, inputId: string, change: (entry: Readonly<InputQueueEntry>) =>
    Promise<Result<Pick<InputQueueEntry, "text" | "taskId"> | null>>): Promise<Result<boolean>>
  append(id: string, text: string, taskId: string | null, validate?: Commit): Promise<Result<void>>
  appendRouted?(id: string, text: string, taskId: string | null, expectedModel: InputRoute, validate?: Commit): Promise<Result<void>>
  /** 队列必须持久保存规划模式，避免重启后被执行模式领取。 */
  appendPlan?(id: string, texts: readonly string[], taskId: string | null, expectedModel?: InputRoute, validate?: Commit): Promise<Result<void>>
  appendBatch?(id: string, texts: readonly string[], expectedModel?: InputRoute, validate?: Commit): Promise<Result<void>>
  defer?(id: string, receipts: readonly string[]): Promise<Result<void>>
  /** 按输入 ID 确认已经消费的条目，使恢复时能区分已处理和待处理的输入。 */
  acknowledge(id: string, ids: readonly string[]): Promise<Result<void>>
  /** 持有队列锁时检查是否还有当前任务的输入。有则返回 false，否则执行提交并报告结果。 */
  finish(id: string, taskId: string | undefined, commit: Commit, route?: InputRoute): Promise<Result<boolean>>
  interrupt(id: string, taskId: string | undefined, commit: (inputs: InputQueueEntry[]) => Promise<Result<void>>): Promise<Result<void>>
  removeSession(id: string, consumed: readonly string[], removeSnapshot: Commit): Promise<Result<void>>
}

/** 运行时通过 load 取回会话，通过 save 保存进度。宿主可以更换存储方式，也可提供分页读取。 */
export interface SessionStore {
  /** 宿主和运行时通过这个入口访问同一份会话输入队列。 */
  readonly inputQueue?: SessionInputQueue
  readonly ownership?: SessionOwnership
  /** 读取完整快照。查询成功但会话不存在时，data 为 null。 */
  load(id: string, origin?: EventOrigin): Promise<Result<Session | null>>
  /** 保存完整快照。涉及修改较早的消息时，应使用完整读写。 */
  save(id: string, session: Session): Promise<Result<void>>
  loadRecent?(id: string, origin?: EventOrigin): Promise<Result<Session | null>>
  /** 读取独立的近期快照供界面估算用量，读取过程不会发布运行时的会话加载事件。 */
  inspectRecent?(id: string): Promise<Result<Session | null>>
  /** 读取当前快照中以 beforeOffset 为终点的上一页，原快照的历史和位置保持不变。 */
  readPreviousHistoryPage?(id: string, snapshot: Session, beforeOffset: number): Promise<Result<HistoryPage>>
  /** 在快照前面补入指定页数的旧消息，传 Infinity 表示读完更早的历史。 */
  prependHistory?(id: string, state: Session, pages?: number): Promise<Result<void>>
  /** 保存进度和新追加的消息。要编辑更早的历史，请使用完整的 load 和 save。 */
  saveRecent?(id: string, state: Session): Promise<Result<void>>
  /** Whole-transcript totals for this snapshot, when indexed. */
  historyProgress?(state: Session): { turns: number; steps: number } | undefined
  archivedCallIds?(state: Session): readonly string[]
}

/** 实现全部四个分页方法后，运行时可以只读写近期历史。只需完整快照时请省略这四个方法。部分实现会导致任务读写返回 400。 */
export interface PagedSessionStore extends SessionStore {
  loadRecent(id: string, origin?: EventOrigin): Promise<Result<Session | null>>
  saveRecent(id: string, state: Session): Promise<Result<void>>
  prependHistory(id: string, state: Session, pages?: number): Promise<Result<void>>
  archivedCallIds(state: Session): readonly string[]
}

/** 带稳定 ID 的历史消息，宿主可以在分页或重新加载后按这个 ID 找到它。 */
export type StoredMessage = Message & { id: string }

/** 会话附带的数据，例如另存的计划。删除会话时会调用清理方法，失败后应允许重试。 */
export interface SessionResource {
  removeSession(sessionId: string, lastExecution?: string): Promise<Result<void>>
}

/** 宿主读取的状态摘要，用来决定显示空闲、继续任务、回答问题还是审批工具。 */
export type SessionStatus = {
  /** 兼容旧的状态快照，省略即执行模式。 */
  mode?: AgentMode
  contextUsage?: ContextUsageSnapshot
  taskId?: string
  messageCount?: number
  unresolvedOperations?: { operationId: string; toolName: string }[]
} & (
  | { status: "idle" }
  | { status: "unfinished" }
  | { status: "waiting_user_reply"; pending: Pending }
  | { status: "waiting_approval"; pending: Pick<PendingApproval, "approvalId" | "preview"> & { call: Pick<ToolCall, "id" | "name"> } }
)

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
