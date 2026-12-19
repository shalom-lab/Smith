import { StoredProjects } from "../project/store.js"
import { withWorkspaceLinks } from "../workspace/ownership.js"
import { z } from "zod"
import { StoredSessionDirectory } from "./store.js"
import { ManagedSessionWorkspaces, sessionWorkspaceLock } from "./workspaces.js"
import { emitHost } from "../kernel/events.js"
import { failure, success } from "../kernel/result.js"
import { forContinuationScope } from "../kernel/model/continuation.js"
import { toJsonValue } from "../kernel/storage/storage.js"
import { storedMessageSchema } from "./codec.js"
import type { ProjectManager } from "../interfaces/project.js"
import type { PromptSource } from "../interfaces/config.js"
import type { EventSink } from "../interfaces/events.js"
import type { Result } from "../interfaces/result.js"
import type { IStorage } from "../interfaces/storage.js"
import {
  type SessionMeta, type NewSession, newSessionSchema, sessionMetaSchema, type SessionDirectoryStore,
  type SessionResource, type SessionManager as Manager
} from "../interfaces/session.js"
import type { ManagedSessionStore, SessionRecord } from "../interfaces/persistence.js"
import type { SessionSnapshot, StoredMessage } from "../interfaces/task.js"
import { providerSelectionSchema, type ProviderSelection, type Message } from "../interfaces/model.js"

export type { SessionMeta, SessionWorkspace, SessionWorkspaces, NewSession, SessionResource } from "../interfaces/session.js"
export type { StoredMessage } from "../interfaces/task.js"

/** 空会话的初始快照。 */
export function emptySnapshot(prompt: string): SessionSnapshot {
  return { conversation: { prompt, messages: [], offset: 0 }, task: null, unverified: [], approvalRules: [] }
}

export { countConversationProgress } from "./progress.js"

function checkExchanges(messages: readonly Message[]): Result<void> {
  const expected = new Set<string>()
  for (const message of messages) {
    if (message.role === "tool") {
      if (!expected.delete(message.callId)) return failure("工具结果缺少对应调用")
    } else {
      if (expected.size) return failure("工具调用和全部结果须一并追加")
      if (message.role === "assistant") for (const call of message.calls ?? []) {
        if (expected.has(call.id)) return failure("同一批工具调用标识重复")
        expected.add(call.id)
      }
    }
  }
  return expected.size ? failure("工具调用和全部结果须一并追加") : success(undefined)
}

/** 会话目录的可选依赖：新会话的提示词来源、随会话删除的资源、事件出口和项目目录。 */
export interface SessionManagerOptions {
  prompts?: PromptSource
  resources?: readonly SessionResource[]
  events?: EventSink
  projects?: Pick<ProjectManager, "withActive" | "withProject" | "listMounts" | "list">
}

/** The directory stores metadata. StoredSessions owns execution state and formal history. */
export class SessionManager implements Manager {
  /** Directory-owned sessions must be created explicitly before a runtime may write them. */
  readonly requireExisting = true
  readonly workspaces: Manager["workspaces"]
  private readonly directory: SessionDirectoryStore
  private readonly projectLinks?: Pick<ProjectManager, "list">
  private readonly unreadable = new Set<string>()
  private readonly prompts?: PromptSource
  private readonly resources: readonly SessionResource[]
  private readonly events?: EventSink
  private readonly projects?: SessionManagerOptions["projects"]
  constructor(metadata: SessionDirectoryStore | IStorage, private readonly sessions: ManagedSessionStore,
    options: SessionManagerOptions = {}) {
    ({ prompts: this.prompts, resources: this.resources = [], events: this.events, projects: this.projects } = options)
    this.directory = "edit" in metadata ? metadata : new StoredSessionDirectory(metadata, sessions.lock)
    // The storage overload can inspect ownership without enabling project operations.
    this.projectLinks = this.projects
    if (!this.projects && !("edit" in metadata)) {
      const store = new StoredProjects(metadata, sessions.lock)
      this.projectLinks = { list: () => store.read() }
    }
    this.workspaces = new ManagedSessionWorkspaces(this.directory, sessions.lock, this.projects, this.events, this.projectLinks)
  }

  private async promptFor(input: NewSession): Promise<Result<string>> {
    if (input.systemPrompt !== undefined && input.promptTemplateId !== undefined)
      return failure("请指定提示词文本或模板中的一项")
    if (input.systemPrompt !== undefined) return success(input.systemPrompt)
    if (input.promptTemplateId !== undefined && !this.prompts) return failure("未配置模板管理器")
    if (!this.prompts) return success("")
    if (this.prompts.kind === "user") return failure("会话系统提示必须使用系统预设目录")
    const template = input.promptTemplateId !== undefined ? await this.prompts.get(input.promptTemplateId) : await this.prompts.getDefault()
    if (!template.ok) return template
    if (!template.data && input.promptTemplateId !== undefined) return failure("提示词模板不存在")
    return success(template.data?.content ?? "")
  }

  async create(input: NewSession = {}): Promise<Result<SessionMeta>> {
    const parsed = newSessionSchema.safeParse(input)
    if (!parsed.success) return failure("新会话参数格式无效")
    const spec = parsed.data
    if ((spec.workspaces?.filter(m => m.builtIn).length ?? 0) > 1) return failure("会话只能有一个自带工作区", 409)
    const direct = new Set(spec.workspaces?.map(mount => mount.workspaceId))
    if (direct.size !== (spec.workspaces?.length ?? 0)) return failure("会话工作区重复", 409)
    if (spec.defaultWorkspaceId && !spec.workspaces?.some(m => m.workspaceId === spec.defaultWorkspaceId && m.builtIn !== "disabled"))
      return failure("默认目录不可用", 400)
    return withWorkspaceLinks(this.sessions.lock, this.directory, this.projectLinks, spec.workspaces ?? [], () => this.createLinked(spec, direct))
  }

  private async createLinked(spec: NewSession, direct: Set<string>): Promise<Result<SessionMeta>> {
    if (spec.projectId !== undefined) {
      if (!this.projects) return failure("创建项目会话需要项目目录", 400)
      return this.projects.withActive(spec.projectId, async project => project.workspaces.some(mount => direct.has(mount.workspaceId))
        ? failure("会话已经继承这个项目工作区", 409) : this.createEntry(spec))
    }
    return this.createEntry(spec)
  }

  private async createEntry(spec: NewSession): Promise<Result<SessionMeta>> {
    const prompt = await this.promptFor(spec)
    if (!prompt.ok) return prompt
    const id = crypto.randomUUID()
    const now = Date.now()
    const meta: SessionMeta = { id, title: spec.title?.trim() || "新会话", createdAt: now, updatedAt: now,
      workspaces: (spec.workspaces ?? []).map(mount => ({ ...mount, id: crypto.randomUUID() })) }
    if (spec.defaultWorkspaceId) meta.defaultMountId = meta.workspaces.find(m => m.workspaceId === spec.defaultWorkspaceId)!.id
    if (spec.providerId !== undefined) meta.providerId = spec.providerId
    if (spec.modelName !== undefined) meta.modelName = spec.modelName
    if (spec.projectId !== undefined) meta.projectId = spec.projectId
    return this.sessions.lock.run(id, async () => {
      const prior = await this.sessions.read(id)
      if (!prior.ok) return prior
      if (prior.data) return failure("会话标识已存在")
      // Reserve discovery before creating the snapshot. Readers skip incomplete reservations.
      const reserved = await this.directory.edit(items => {
        items.push(meta)
        return success(undefined)
      })
      if (!reserved.ok) return reserved
      const saved = await this.sessions.replace(id, emptySnapshot(prompt.data))
      if (!saved.ok) {
        await this.forget(id)
        return saved
      }
      emitHost(this.events, { type: "session_created", sessionId: id, detail: "会话已创建" })
      return success(meta)
    })
  }

  private forget(id: string) {
    return this.directory.edit(items => {
      const index = items.findIndex(item => item.id === id)
      if (index >= 0) items.splice(index, 1)
      return success(undefined)
    })
  }

  async list(): Promise<Result<SessionMeta[]>> {
    const entries = await this.directory.read()
    if (!entries.ok) return entries
    if (!entries.data.length) return success([])
    const index = await this.sessions.activityIndex?.()
    const knownTimes = index?.ok ? index.data : undefined
    const items: SessionMeta[] = []
    for (const entry of entries.data) {
      if (entry.deleting) {
        const cleaned = await this.delete(entry.id)
        if (!cleaned.ok) items.push({ ...entry, unreadable: true })
        continue
      }
      let updatedAt = knownTimes?.get(entry.id)
      if (updatedAt === undefined) {
        const state = await this.sessions.read(entry.id)
        if (!state.ok) {
          items.push({ ...entry, unreadable: true })
          continue
        }
        if (!state.data) {
          // A creation interrupted after reserving the entry left no snapshot. Reclaim it once nobody holds the session.
          await this.sessions.lock.tryRun(entry.id, () => this.sessions.lock.run(sessionWorkspaceLock(entry.id), async () => {
            const latest = await this.sessions.read(entry.id)
            return latest.ok && !latest.data ? this.forget(entry.id) : success(undefined)
          }))
          continue
        }
        updatedAt = state.data.snapshot.updatedAt ?? 0
      }
      items.push({ ...entry, updatedAt: Math.max(entry.updatedAt, updatedAt),
        ...(this.unreadable.has(entry.id) && { unreadable: true }) })
    }
    return success(items.sort((a, b) => b.updatedAt - a.updatedAt))
  }

  async get(id: string): Promise<Result<SessionMeta | null>> {
    const entries = await this.directory.read()
    if (!entries.ok) return entries
    const entry = entries.data.find(item => item.id === id)
    if (!entry) return success(null)
    const state = await this.sessions.read(id)
    if (!state.ok) return state
    return success(state.data ? { ...entry, updatedAt: Math.max(entry.updatedAt, state.data.snapshot.updatedAt ?? 0) } : null)
  }

  /** Read the selection without loading conversation history. Older directories can contain partial pairs. */
  async getModel(id: string): Promise<Result<ProviderSelection | null>> {
    const entries = await this.directory.read()
    if (!entries.ok) return entries
    const item = entries.data.find(entry => entry.id === id)
    if (item?.archived) return failure("对话已归档，请先恢复", 403)
    const providerId = item?.providerId?.trim()
    const modelName = item?.modelName?.trim()
    return success(providerId && modelName ? { providerId, modelName } : null)
  }

  async setModel(id: string, choice: ProviderSelection | null): Promise<Result<void>> {
    if (typeof id !== "string" || !id.trim()) return failure("会话标识不能为空")
    let selection: ProviderSelection | null = null
    if (choice !== null) {
      const parsed = providerSelectionSchema.safeParse(choice)
      const providerId = parsed.data?.providerId.trim(), modelName = parsed.data?.modelName.trim()
      if (!providerId || !modelName) return failure("请选择有效的 Provider 和模型")
      selection = { providerId, modelName }
    }

    // A failed deletion may have left a directory entry for a missing snapshot.
    const state = await this.sessions.read(id)
    if (!state.ok) return state
    if (!state.data) return failure("会话不存在")
    let changed = false
    return this.directory.edit(items => {
      const item = items.find(entry => entry.id === id)
      if (!item) return failure("会话不存在")
      if (item.providerId === selection?.providerId && item.modelName === selection?.modelName) return success(undefined)
      if (selection) {
        item.providerId = selection.providerId
        item.modelName = selection.modelName
      } else {
        delete item.providerId
        delete item.modelName
      }
      item.updatedAt = Date.now()
      changed = true
      return success(undefined)
    }, () => {
      if (changed) emitHost(this.events, { type: "session_model_changed", sessionId: id, detail: "会话模型已更新" })
    })
  }

  async setProject(id: string, projectId: string | null): Promise<Result<void>> {
    if (!sessionMetaSchema.shape.id.safeParse(id).success || !id.trim()) return failure("会话标识不能为空", 400)
    if (projectId !== null && !sessionMetaSchema.shape.projectId.unwrap().safeParse(projectId).success)
      return failure("项目标识无效", 400)
    return this.sessions.lock.run(sessionWorkspaceLock(id), async () => {
      const state = await this.sessions.read(id)
      if (!state.ok) return state
      if (!state.data) return failure("会话不存在", 404)
      let changed = false
      const commit = () => this.directory.edit(items => {
        const item = items.find(entry => entry.id === id)
        if (!item || item.deleting) return failure("会话不存在或正在删除", 404)
        if ((item.projectId ?? null) === projectId) return success(undefined)
        if (!item.workspaces.some(m => m.id === item.defaultMountId)) delete item.defaultMountId
        if (projectId === null) delete item.projectId
        else item.projectId = projectId
        item.membershipVersion = (item.membershipVersion ?? 0) + 1
        item.updatedAt = Date.now()
        changed = true
        return success(undefined)
      }, () => {
        if (changed) emitHost(this.events, { type: "session_project_changed", sessionId: id, detail: "会话所属项目已更新" })
      })
      if (projectId === null) return commit()
      if (!this.projects) return failure("设置会话所属项目需要项目管理器", 400)
      return this.projects.withActive(projectId, commit)
    })
  }

  archive(id: string) { return this.setArchived(id, true) }
  restore(id: string) { return this.setArchived(id, false) }

  private setArchived(id: string, archived: boolean) {
    return this.withIdle(id, async state => {
      if (!state) return failure("会话不存在", 404)
      if (archived && state.queue.length) return failure("请先处理待发送消息", 409)
      return this.sessions.lock.run(sessionWorkspaceLock(id), () => this.directory.edit(items => {
        const item = items.find(entry => entry.id === id)
        if (!item || item.deleting) return failure("会话不存在或正在删除", 404)
        if (!!item.archived !== archived) {
          item.archived = archived
          item.membershipVersion = (item.membershipVersion ?? 0) + 1
        }
        return success(undefined)
      }, () => emitHost(this.events, { type: "session_archive_changed", sessionId: id,
        detail: archived ? "对话已归档" : "对话已恢复" })))
    })
  }

  async setPinned(id: string, pinned: boolean): Promise<Result<void>> {
    if (typeof pinned !== "boolean") return failure("置顶状态无效", 400)
    return this.directory.edit(items => {
      const item = items.find(entry => entry.id === id)
      if (!item || item.deleting) return failure("会话不存在或正在删除", 404)
      if (item.archived) return failure("对话已归档，请先恢复", 403)
      if (pinned) item.pinned = true
      else delete item.pinned
      return success(undefined)
    }, () => emitHost(this.events, { type: "session_pin_changed", sessionId: id,
      detail: pinned ? "对话已置顶" : "已取消置顶" }))
  }

  async rename(id: string, title: string): Promise<Result<void>> {
    if (typeof title !== "string" || !title.trim()) return failure("会话标题不能为空")
    return this.directory.edit(items => {
      const item = items.find(entry => entry.id === id)
      if (!item) return failure("会话不存在")
      item.title = title.trim()
      item.updatedAt = Date.now()
      return success(undefined)
    }, () => emitHost(this.events, { type: "session_renamed", sessionId: id, detail: "会话已重命名" }))
  }

  /** 编辑会话需要空闲：没有任务，也没有人持有会话锁。持锁期间运行时无法开始新任务。 */
  private async withIdle<T>(id: string, work: (record: SessionRecord | null) => Promise<Result<T>>): Promise<Result<T>> {
    const done = await this.sessions.lock.tryRun(id, async () => {
      const current = await this.sessions.read(id)
      if (!current.ok) return current
      if (current.data?.snapshot.task) return failure("会话有未结束的任务，请先停止或完成", 409)
      return work(current.data)
    })
    return done ?? failure("会话正在运行", 409)
  }

  /** Check every member before a project deletion starts. Actual removal rechecks under the session lock. */
  async checkDeletion(id: string): Promise<Result<void>> {
    return this.withIdle(id, async state => {
      if (state?.snapshot.unverified?.length) return failure("请先核实未完成的工具操作", 409)
      if (state?.queue.length) return failure("请先处理排队输入", 409)
      return success(undefined)
    })
  }

  /** Remove only the built-in directory shown at confirmation. Keep old shared links intact. */
  async deleteWithContents(session: SessionMeta, removeWorkspace: (id: string) => Promise<Result<void>>,
    discardUnresolved = false): Promise<Result<void>> {
    const owned = session.workspaces.find(m => m.builtIn)?.workspaceId
    const deleted = await this.remove(session.id, session.projectId ?? null, owned ?? null, !discardUnresolved)
    if (!deleted.ok || !owned) return deleted
    const rows = await this.directory.read()
    if (!rows.ok) return rows
    const catalog = await this.projectLinks?.list(true)
    if (catalog && !catalog.ok) return catalog
    if ([...rows.data, ...(catalog?.data ?? [])].some(row => row.workspaces.some(m => m.workspaceId === owned))) return deleted
    const cleaned = await removeWorkspace(owned)
    return cleaned.ok || cleaned.code === 404 ? deleted
      : failure("对话已删除，工作区未清理，请在工作区页面检查：" + cleaned.msg, cleaned.code)
  }

  delete(id: string, expectedProjectId?: string, expectedBuiltIn?: string | null): Promise<Result<void>> {
    return this.remove(id, expectedProjectId, expectedBuiltIn, expectedProjectId !== undefined)
  }

  private async remove(id: string, expectedProjectId: string | null | undefined, expectedBuiltIn: string | null | undefined,
    blockUnresolved: boolean): Promise<Result<void>> {
    const removed = await this.withIdle(id, async state => {
      // A legacy operation without a receipt may never reconcile. Only explicit single-chat deletion can discard it.
      if (blockUnresolved && state?.snapshot.unverified?.length) return failure("请先核实未完成的工具操作", 409)
      if (state?.queue.length) return failure("请先处理排队输入", 409)
      return this.sessions.remove(id, async () => {
        const marked = await this.sessions.lock.run(sessionWorkspaceLock(id), () =>
          this.directory.edit(items => {
            const entry = items.find(item => item.id === id)
            if (expectedProjectId !== undefined && (!entry || (entry.projectId ?? null) !== expectedProjectId))
              return failure("对话所属项目已变化，请重新确认", 409)
            if (expectedBuiltIn !== undefined && (entry?.workspaces.find(m => m.builtIn)?.workspaceId ?? null) !== expectedBuiltIn)
              return failure("对话工作区已变化，请重新确认", 409)
            if (entry) entry.deleting = true
            return success(undefined)
          }))
        if (!marked.ok) return marked
        for (const resource of this.resources) {
          const cleaned = await resource.removeSession(id)
          if (!cleaned.ok) return cleaned
        }
        return success(undefined)
      })
    })
    // Keep the deletion marker until cleanup completes so list() can resume after a failure.
    if (!removed.ok) return removed
    const forgotten = await this.sessions.lock.run(sessionWorkspaceLock(id), () => this.forget(id))
    if (forgotten.ok) {
      this.unreadable.delete(id)
      emitHost(this.events, { type: "session_deleted", sessionId: id, detail: "会话已删除" })
    }
    return forgotten
  }

  private async fullHistory(id: string, record: SessionRecord): Promise<Result<StoredMessage[]>> {
    const { messages, offset } = record.snapshot.conversation
    if (!offset) return success([...messages])
    const page = await this.sessions.readHistory(id, offset, offset)
    return page.ok ? success([...page.data.messages, ...messages]) : page
  }

  /** 改写完整历史并整体写入。待核实操作指向的位置随之调整。 */
  private rewrite(id: string, change: (messages: StoredMessage[], snapshot: SessionSnapshot) => Result<SessionSnapshot>) {
    return this.withIdle(id, async record => {
      if (!record) return failure("会话不存在", 404)
      const messages = await this.fullHistory(id, record)
      if (!messages.ok) return messages
      const next = change(messages.data, record.snapshot)
      return next.ok ? this.sessions.replace(id, next.data) : next
    })
  }

  async applyPrompt(id: string, templateId: string): Promise<Result<void>> {
    const prompt = await this.promptFor({ promptTemplateId: templateId })
    if (!prompt.ok) return prompt
    return this.withIdle(id, async record => {
      if (!record) return failure("会话不存在", 404)
      const saved = await this.sessions.commit(id, { prompt: prompt.data })
      return saved.ok ? success(undefined) : saved
    })
  }

  /** Read the newest messages, keeping a leading group of tool results with its assistant call. */
  async getHistoryWindow(id: string, minimum = 32) {
    if (!Number.isSafeInteger(minimum) || minimum < 1) return failure("消息数量无效", 400)
    const loaded = await this.sessions.read(id)
    if (!loaded.ok) return loaded
    if (!loaded.data) return failure("会话不存在", 404)
    const { snapshot, progress } = loaded.data
    let { offset } = snapshot.conversation
    const history = [...snapshot.conversation.messages]
    while (offset && (history.length < minimum || history[0]?.role === "tool")) {
      const page = await this.sessions.readHistory(id, offset, 32)
      if (!page.ok) return page
      if (page.data.offset < 0 || page.data.offset >= offset || page.data.offset + page.data.messages.length !== offset)
        return failure("历史分页游标无效")
      history.unshift(...page.data.messages)
      offset = page.data.offset
    }
    this.unreadable.delete(id)
    return success({ history: history.map(row => ({ ...forContinuationScope(row), id: row.id })), offset, progress })
  }

  async getHistory(id: string): Promise<Result<StoredMessage[]>> {
    const record = await this.sessions.read(id)
    const loaded = !record.ok ? record : record.data ? await this.fullHistory(id, record.data) : failure("会话不存在", 404)
    if (!loaded.ok) {
      this.unreadable.add(id)
      return loaded
    }
    this.unreadable.delete(id)
    return success(loaded.data.map(row => ({ ...forContinuationScope(row), id: row.id })))
  }

  addMessage(id: string, message: Message) { return this.addMessages(id, [message]) }

  async addMessages(id: string, messages: readonly Message[]): Promise<Result<void>> {
    const json = toJsonValue(messages.map(message => ({ ...message, id: crypto.randomUUID() })))
    if (!json.ok) return json
    const parsed = z.array(storedMessageSchema).safeParse(json.data)
    if (!parsed.success) return failure("消息格式无效")
    const exchange = checkExchanges(parsed.data)
    if (!exchange.ok) return exchange
    return this.withIdle(id, async record => {
      if (!record) return failure("会话不存在", 404)
      const saved = await this.sessions.commit(id, { append: parsed.data })
      return saved.ok ? success(undefined) : saved
    })
  }

  deleteMessage(id: string, messageId: string): Promise<Result<void>> {
    return this.rewrite(id, (history, snapshot) => {
      const index = history.findIndex(message => message.id === messageId)
      if (index < 0) return failure("消息不存在", 404)
      let first = index
      if (history[index].role === "tool") {
        while (first > 0 && history[first].role === "tool") first--
        const assistant = history[first]
        if (assistant.role !== "assistant" || !assistant.calls?.length) first = index
      }
      let end = first + 1
      const assistant = history[first]
      if (assistant.role === "assistant" && assistant.calls?.length)
        while (history[end]?.role === "tool") end++
      const unverified = []
      for (const op of snapshot.unverified) {
        if (op.historyIndex >= first && op.historyIndex < end) return failure("请先核实该工具操作", 409)
        unverified.push(op.historyIndex >= end ? { ...op, historyIndex: op.historyIndex - (end - first) } : op)
      }
      history.splice(first, end - first)
      return success({ ...snapshot, unverified, conversation: { ...snapshot.conversation, messages: history, offset: 0 } })
    })
  }

  async clearMessages(id: string): Promise<Result<void>> {
    const cleared = await this.withIdle(id, async record => {
      if (!record) return failure("会话不存在", 404)
      if (record.snapshot.unverified.length) return failure("请先核实历史中的待确认操作", 409)
      return this.sessions.replace(id, { ...emptySnapshot(record.snapshot.conversation.prompt), approvalRules: record.snapshot.approvalRules })
    })
    if (cleared.ok) {
      this.unreadable.delete(id)
      emitHost(this.events, { type: "session_cleared", sessionId: id, detail: "聊天记录已清空" })
    }
    return cleared
  }
}
