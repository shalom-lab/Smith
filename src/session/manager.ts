import { StoredProjects } from "../workspace/project-store.js"
import { withWorkspaceLinks } from "../workspace/ownership.js"
import { z } from "zod"
import { StoredSessionDirectory } from "./store.js"
import { ManagedSessionWorkspaces, sessionWorkspaceLock } from "./workspaces.js"
import type { PromptManager } from "../config/prompts.js"
import { emitSafely } from "../core/events.js"
import { failure, success } from "../core/result.js"
import { countConversationProgress } from "./progress.js"
import { forContinuationScope } from "../model/continuation.js"
import { toJsonValue } from "../storage/storage.js"
import { storedMessageSchema } from "./codec.js"
import { loadIndexedHistory } from "./history-reader.js"
import type { ProjectManager } from "../interfaces/project.js"
import type { EventSink } from "../interfaces/events.js"
import type { Result } from "../interfaces/result.js"
import type { IStorage } from "../interfaces/storage.js"
import {
  type SessionMeta, type NewSession, newSessionSchema, sessionMetaSchema, type StoredMessage, type SessionDirectoryStore,
  type SessionResource, type Session, type ManagedSessionStore, type SessionManager as Manager
} from "../interfaces/session.js"
import type { ModelSelection, Message } from "../interfaces/model.js"

export { countConversationProgress } from "./progress.js"
export type { SessionMeta, SessionWorkspace, SessionWorkspaces, NewSession, StoredMessage, SessionResource } from "../interfaces/session.js"

function editable(state: Session) {
  return !state.active && !state.pending && !state.approval && !state.inFlight && !state.remaining.length
}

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

/** The directory stores metadata. StoredSessions owns execution state and formal history. */
export class SessionManager implements Manager {
  /** Directory-owned sessions must be created explicitly before a runtime may write them. */
  readonly requireExisting = true
  readonly workspaces: Manager["workspaces"]
  private readonly directory: SessionDirectoryStore
  private readonly projectLinks?: Pick<ProjectManager, "list">
  private readonly unreadable = new Set<string>()
  constructor(metadata: SessionDirectoryStore | IStorage, private readonly sessions: ManagedSessionStore,
    private readonly prompts?: Pick<PromptManager, "get" | "getDefault"> & Partial<Pick<PromptManager, "kind">>,
    private readonly resources: readonly SessionResource[] = [], private readonly events?: EventSink,
    private readonly projects?: Pick<ProjectManager, "withActive" | "withProject" | "listMounts" | "list">) {
    this.directory = "edit" in metadata ? metadata : new StoredSessionDirectory(metadata, sessions.ownership)
    // The storage overload can inspect ownership without enabling project operations.
    this.projectLinks = projects
    if (!projects && !("edit" in metadata)) {
      const store = new StoredProjects(metadata, sessions.ownership)
      this.projectLinks = { list: () => store.read() }
    }
    this.workspaces = new ManagedSessionWorkspaces(this.directory, sessions.ownership, projects, events, this.projectLinks)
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
    return withWorkspaceLinks(this.sessions.ownership, this.directory, this.projectLinks, spec.workspaces ?? [], () => this.createLinked(spec, direct))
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
    if (!this.sessions.ownership) return failure("会话管理需要与运行时共享会话锁")
    const sessionId = crypto.randomUUID()
    const now = Date.now()
    const meta: SessionMeta = { id: sessionId, title: spec.title?.trim() || "新会话", createdAt: now, updatedAt: now,
      workspaces: (spec.workspaces ?? []).map(mount => ({ ...mount, id: crypto.randomUUID() })) }
    if (spec.defaultWorkspaceId) meta.defaultMountId = meta.workspaces.find(m => m.workspaceId === spec.defaultWorkspaceId)!.id
    if (spec.providerId !== undefined) meta.providerId = spec.providerId
    if (spec.modelId !== undefined) meta.modelId = spec.modelId
    if (spec.projectId !== undefined) meta.projectId = spec.projectId
    return this.sessions.ownership.runExclusive(sessionId, async () => {
      const prior = await this.sessions.load(sessionId)
      if (!prior.ok) return prior
      if (prior.data) return failure("会话标识已存在")
      // Reserve discovery before creating the snapshot. Readers skip incomplete reservations.
      const reserved = await this.directory.edit(items => {
        items.push(meta)
        return success(undefined)
      })
      if (!reserved.ok) return reserved
      const saved = await this.sessions.save(sessionId, {
        prompt: prompt.data, history: [], expanded: [], pending: null, remaining: [], rounds: 0, active: false
      })
      if (!saved.ok) {
        await this.forget(sessionId)
        return saved
      }
      emitSafely(this.events, { type: "session_created", sessionId, detail: "会话已创建" })
      return success(meta)
    })
  }

  private forget(sessionId: string) {
    return this.directory.edit(items => {
      const index = items.findIndex(item => item.id === sessionId)
      if (index >= 0) items.splice(index, 1)
      return success(undefined)
    })
  }

  private readRecent(sessionId: string) {
    return this.sessions.loadRecent?.(sessionId) ?? this.sessions.load(sessionId)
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
        const activity = knownTimes && this.sessions.indexActivity ? await this.sessions.indexActivity(entry.id)
          : await this.readRecent(entry.id)
        if (!activity.ok) {
          items.push({ ...entry, unreadable: true })
          continue
        }
        if (activity.data === null) {
          await this.sessions.ownership!.runExclusive(entry.id, () =>
            this.sessions.ownership!.runExclusive(sessionWorkspaceLock(entry.id), async () => {
              const state = await this.readRecent(entry.id)
              return state.ok && !state.data ? this.forget(entry.id) : success(undefined)
            }))
          continue
        }
        updatedAt = typeof activity.data === "number" ? activity.data : activity.data.updatedAt ?? 0
      }
      items.push({ ...entry, updatedAt: Math.max(entry.updatedAt, updatedAt),
        ...(this.unreadable.has(entry.id) && { unreadable: true }) })
    }
    return success(items.sort((a, b) => b.updatedAt - a.updatedAt))
  }

  async get(sessionId: string): Promise<Result<SessionMeta | null>> {
    const entries = await this.directory.read()
    if (!entries.ok) return entries
    const entry = entries.data.find(item => item.id === sessionId)
    if (!entry) return success(null)
    const state = await this.readRecent(sessionId)
    if (!state.ok) return state
    return success(state.data ? { ...entry, updatedAt: Math.max(entry.updatedAt, state.data.updatedAt ?? 0) } : null)
  }

  /** 按会话 ID 读取该会话指定的服务商连接和模型，未指定时返回 null。 */
  async getModel(sessionId: string): Promise<Result<ModelSelection | null>> {
    const entries = await this.directory.read()
    if (!entries.ok) return entries
    const item = entries.data.find(entry => entry.id === sessionId)
    if (item?.archived) return failure("对话已归档，请先恢复", 403)
    const providerId = item?.providerId?.trim()
    const modelId = item?.modelId?.trim()
    return success(providerId && modelId ? { providerId, modelId } : null)
  }

  /** 给会话 sessionId 指定连接 providerId 和模型 modelId，传 null 取消指定。 */
  setModel(sessionId: string, providerId: string, modelId: string): Promise<Result<void>>
  setModel(sessionId: string, selection: null): Promise<Result<void>>
  async setModel(sessionId: string, providerId: string | null, modelId?: string): Promise<Result<void>> {
    if (typeof sessionId !== "string" || !sessionId.trim()) return failure("会话标识不能为空")
    let selection: ModelSelection | null = null
    if (providerId === null && modelId !== undefined) return failure("清除模型时仅传入 null")
    if (providerId !== null) {
      if (typeof providerId !== "string" || !providerId.trim() || typeof modelId !== "string" || !modelId.trim())
        return failure("请选择有效的 Provider 和模型")
      selection = { providerId: providerId.trim(), modelId: modelId.trim() }
    }

    // A failed deletion may have left a directory entry for a missing snapshot.
    const state = await this.readRecent(sessionId)
    if (!state.ok) return state
    if (!state.data) return failure("会话不存在")
    let changed = false
    return this.directory.edit(items => {
      const item = items.find(entry => entry.id === sessionId)
      if (!item) return failure("会话不存在")
      if (item.providerId === selection?.providerId && item.modelId === selection?.modelId) return success(undefined)
      if (selection) {
        item.providerId = selection.providerId
        item.modelId = selection.modelId
      } else {
        delete item.providerId
        delete item.modelId
      }
      item.updatedAt = Date.now()
      changed = true
      return success(undefined)
    }, () => {
      if (changed) emitSafely(this.events, { type: "session_model_changed", sessionId, detail: "会话模型已更新" })
    })
  }

  async setProject(sessionId: string, projectId: string | null): Promise<Result<void>> {
    if (!sessionMetaSchema.shape.id.safeParse(sessionId).success || !sessionId.trim()) return failure("会话标识不能为空", 400)
    if (projectId !== null && !sessionMetaSchema.shape.projectId.unwrap().safeParse(projectId).success)
      return failure("项目标识无效", 400)
    const owner = this.sessions.ownership
    if (!owner) return failure("修改归属需要与文件工具共享会话锁")
    return owner.runExclusive(sessionWorkspaceLock(sessionId), async () => {
      const state = await (this.sessions.inspectRecent?.(sessionId) ?? this.readRecent(sessionId))
      if (!state.ok) return state
      if (!state.data) return failure("会话不存在", 404)
      let changed = false
      const commit = () => this.directory.edit(items => {
        const item = items.find(entry => entry.id === sessionId)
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
        if (changed) emitSafely(this.events, { type: "session_project_changed", sessionId, detail: "会话所属项目已更新" })
      })
      if (projectId === null) return commit()
      if (!this.projects) return failure("设置会话所属项目需要项目管理器", 400)
      return this.projects.withActive(projectId, commit)
    })
  }

  archive(sessionId: string) { return this.setArchived(sessionId, true) }
  restore(sessionId: string) { return this.setArchived(sessionId, false) }

  private setArchived(sessionId: string, archived: boolean) {
    return this.withIdle(sessionId, "recent", async state => {
      if (!state) return failure("会话不存在", 404)
      if (archived && this.sessions.inputQueue) {
        const queue = await this.sessions.inputQueue.read(sessionId)
        if (!queue.ok) return queue
        if (queue.data.some(input => !state.consumedInputIds?.includes(input.id))) return failure("请先处理待发送消息", 409)
      }
      return this.sessions.ownership!.runExclusive(sessionWorkspaceLock(sessionId), () => this.directory.edit(items => {
        const item = items.find(entry => entry.id === sessionId)
        if (!item || item.deleting) return failure("会话不存在或正在删除", 404)
        if (!!item.archived !== archived) {
          item.archived = archived
          item.membershipVersion = (item.membershipVersion ?? 0) + 1
        }
        return success(undefined)
      }, () => emitSafely(this.events, { type: "session_archive_changed", sessionId,
        detail: archived ? "对话已归档" : "对话已恢复" })))
    })
  }

  async setPinned(sessionId: string, pinned: boolean): Promise<Result<void>> {
    if (typeof pinned !== "boolean") return failure("置顶状态无效", 400)
    return this.directory.edit(items => {
      const item = items.find(entry => entry.id === sessionId)
      if (!item || item.deleting) return failure("会话不存在或正在删除", 404)
      if (item.archived) return failure("对话已归档，请先恢复", 403)
      if (pinned) item.pinned = true
      else delete item.pinned
      return success(undefined)
    }, () => emitSafely(this.events, { type: "session_pin_changed", sessionId,
      detail: pinned ? "对话已置顶" : "已取消置顶" }))
  }

  async rename(sessionId: string, title: string): Promise<Result<void>> {
    if (typeof title !== "string" || !title.trim()) return failure("会话标题不能为空")
    return this.directory.edit(items => {
      const item = items.find(entry => entry.id === sessionId)
      if (!item) return failure("会话不存在")
      item.title = title.trim()
      item.updatedAt = Date.now()
      return success(undefined)
    }, () => emitSafely(this.events, { type: "session_renamed", sessionId, detail: "会话已重命名" }))
  }

  private async withIdle<T>(sessionId: string, history: "recent" | "full",
    work: (state: Session | null) => Promise<Result<T>>): Promise<Result<T>> {
    const owner = this.sessions.ownership
    if (!owner) return failure("会话管理需要与运行时共享会话锁")
    const read = async (recentOnly: boolean) => {
      const state = recentOnly ? await this.readRecent(sessionId) : await this.sessions.load(sessionId)
      if (!state.ok) return state
      return state.data && !editable(state.data) ? failure("会话正在运行或等待输入") : state
    }
    // Reject edits immediately while the model owns the lock. Check again after acquiring it.
    const observed = await read(true)
    if (!observed.ok) return observed
    return owner.runExclusive(sessionId, async () => {
      const current = await read(history === "recent")
      return current.ok ? work(current.data) : current
    })
  }

  /** Check every member before a project deletion starts. Actual removal rechecks under the session lock. */
  async checkDeletion(sessionId: string): Promise<Result<void>> {
    return this.withIdle(sessionId, "recent", async state => {
      if (state?.pendingOperations?.length) return failure("请先核实未完成的工具操作", 409)
      if (this.sessions.inputQueue) {
        const items = await this.sessions.inputQueue.read(sessionId)
        if (!items.ok) return items
        if (items.data.some(item => !state?.consumedInputIds?.includes(item.id))) return failure("请先处理排队输入", 409)
      }
      return success(undefined)
    })
  }

  /** Remove only the built-in directory shown at confirmation. Keep old shared links intact. */
  async deleteWithContents(session: SessionMeta, removeWorkspace: (workspaceId: string) => Promise<Result<void>>,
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

  delete(sessionId: string, expectedProjectId?: string, expectedBuiltInWorkspaceId?: string | null): Promise<Result<void>> {
    return this.remove(sessionId, expectedProjectId, expectedBuiltInWorkspaceId, expectedProjectId !== undefined)
  }

  private async remove(sessionId: string, expectedProjectId: string | null | undefined, expectedBuiltInWorkspaceId: string | null | undefined,
    blockUnresolved: boolean): Promise<Result<void>> {
    const removed = await this.withIdle(sessionId, "recent", async state => {
      // A legacy operation without a receipt may never reconcile. Only explicit single-chat deletion can discard it.
      if (blockUnresolved && state?.pendingOperations?.length) return failure("请先核实未完成的工具操作", 409)
      // Only mark deletion after the queue accepts removal under its lock.
      const remove = async () => {
        const marked = await this.sessions.ownership!.runExclusive(sessionWorkspaceLock(sessionId), () =>
          this.directory.edit(items => {
            const entry = items.find(item => item.id === sessionId)
            if (expectedProjectId !== undefined && (!entry || (entry.projectId ?? null) !== expectedProjectId))
              return failure("对话所属项目已变化，请重新确认", 409)
            if (expectedBuiltInWorkspaceId !== undefined && (entry?.workspaces.find(m => m.builtIn)?.workspaceId ?? null) !== expectedBuiltInWorkspaceId)
              return failure("对话工作区已变化，请重新确认", 409)
            if (entry) entry.deleting = true
            return success(undefined)
          }))
        if (!marked.ok) return marked
        for (const resource of this.resources) {
          const cleaned = await resource.removeSession(sessionId, state?.taskId)
          if (!cleaned.ok) return cleaned
        }
        // A paged store can still have staged pages after an interrupted first write or deletion.
        return state || this.sessions.saveRecent ? this.sessions.remove(sessionId) : success(undefined)
      }
      return this.sessions.inputQueue
        ? this.sessions.inputQueue.removeSession(sessionId, state?.consumedInputIds ?? [], remove) : remove()
    })
    // Keep the deletion marker until cleanup completes so list() can resume after a failure.
    if (!removed.ok) return removed
    const forgotten = await this.sessions.ownership!.runExclusive(sessionWorkspaceLock(sessionId), () => this.forget(sessionId))
    if (forgotten.ok) {
      this.unreadable.delete(sessionId)
      emitSafely(this.events, { type: "session_deleted", sessionId, detail: "会话已删除" })
    }
    return forgotten
  }

  private editState(sessionId: string, history: "recent" | "full", change: (state: Session) => Result<void>): Promise<Result<void>> {
    const incremental = history === "recent" && this.sessions.loadRecent && this.sessions.saveRecent
    return this.withIdle(sessionId, incremental ? "recent" : "full", async state => {
      if (!state) return failure("会话不存在")
      const result = change(state)
      if (!result.ok) return result
      return incremental ? incremental.call(this.sessions, sessionId, state) : this.sessions.save(sessionId, state)
    })
  }

  async applyPrompt(sessionId: string, templateId: string): Promise<Result<void>> {
    const prompt = await this.promptFor({ promptTemplateId: templateId })
    if (!prompt.ok) return prompt
    return this.editState(sessionId, "recent", state => { state.prompt = prompt.data; return success(undefined) })
  }

  /** Read the newest messages, keeping a leading group of tool results with its assistant call. */
  async getHistoryWindow(sessionId: string, minimum = 32) {
    if (!Number.isSafeInteger(minimum) || minimum < 1) return failure("消息数量无效", 400)
    const loaded = await loadIndexedHistory(this.sessions, sessionId, this.sessions.prependHistory ? "recent" : "full")
    if (!loaded.ok) return loaded
    const state = loaded.data
    const progress = this.sessions.historyProgress?.(state)
    while (state.historyOffset && (state.history.length < minimum || state.history[0]?.role === "tool")) {
      const before = state.historyOffset
      const page = await this.sessions.prependHistory!(sessionId, state, 1)
      if (!page.ok) return page
      if ((state.historyOffset ?? 0) >= before) return failure("历史分页游标无效")
    }
    this.unreadable.delete(sessionId)
    const offset = state.historyOffset ?? 0
    const history = state.history.map((row, index) => ({ ...forContinuationScope(row), id: state.messageIds[index] }))
    return success({ history, offset, progress: progress ?? (offset ? undefined : countConversationProgress(history)) })
  }

  async getHistory(sessionId: string): Promise<Result<StoredMessage[]>> {
    const loaded = await loadIndexedHistory(this.sessions, sessionId, "full")
    if (!loaded.ok) {
      this.unreadable.add(sessionId)
      return loaded
    }
    this.unreadable.delete(sessionId)
    const { history, messageIds } = loaded.data
    return success(history.map((row, index) => ({ ...forContinuationScope(row), id: messageIds[index] })))
  }

  addMessage(sessionId: string, message: Message) { return this.addMessages(sessionId, [message]) }

  async addMessages(sessionId: string, messages: readonly Message[]): Promise<Result<void>> {
    const json = toJsonValue(messages)
    if (!json.ok) return json
    const parsed = z.array(storedMessageSchema).safeParse(json.data)
    if (!parsed.success) return failure("消息格式无效")
    const exchange = checkExchanges(parsed.data)
    if (!exchange.ok) return exchange
    return this.editState(sessionId, "recent", state => { state.history.push(...parsed.data); return success(undefined) })
  }

  deleteMessage(sessionId: string, messageId: string): Promise<Result<void>> {
    return this.editState(sessionId, "full", state => {
      const index = state.messageIds?.indexOf(messageId) ?? -1
      if (index < 0) return failure("消息不存在")
      let first = index
      if (state.history[index].role === "tool") {
        while (first > 0 && state.history[first].role === "tool") first--
        const assistant = state.history[first]
        if (assistant.role !== "assistant" || !assistant.calls?.length) first = index
      }
      let end = first + 1
      const assistant = state.history[first]
      if (assistant.role === "assistant" && assistant.calls?.length)
        while (state.history[end]?.role === "tool") end++
      for (const op of state.pendingOperations ?? []) {
        if (op.historyIndex >= first && op.historyIndex < end) return failure("请先核实该工具操作")
        if (op.historyIndex >= end) op.historyIndex -= end - first
      }
      state.history.splice(first, end - first)
      state.messageIds!.splice(first, end - first)
      return success(undefined)
    })
  }

  async clearMessages(sessionId: string): Promise<Result<void>> {
    const cleared = await this.withIdle(sessionId, "recent", async state => {
      if (!state) return failure("会话不存在")
      if (state.pendingOperations?.length) return failure("请先核实历史中的待确认操作")
      // The new transcript is complete and empty. The store reclaims old pages from its manifest.
      const { historyOffset, contextUsage, ...metadata } = state
      return this.sessions.save(sessionId, { ...metadata, history: [], messageIds: [] })
    })
    if (cleared.ok) {
      this.unreadable.delete(sessionId)
      emitSafely(this.events, { type: "session_cleared", sessionId, detail: "聊天记录已清空" })
    }
    return cleared
  }
}
