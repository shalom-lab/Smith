import { readIdleHistory } from "./legacy.js"
import { countConversationProgress } from "./progress.js"
import { emitHost } from "../kernel/events.js"
import { failure, success } from "../kernel/result.js"
import { MemoryStorage, toJsonValue } from "../kernel/storage/storage.js"
import { MemoryLock } from "../kernel/session/lock.js"
import { PAGE_SIZE, headSchema, pageSchema, type Head } from "./codec.js"
import type { EventSink } from "../interfaces/events.js"
import type { Result } from "../interfaces/result.js"
import type { IStorage, JsonValue, StorageChange } from "../interfaces/storage.js"
import type {
  HistoryPage, InputQueue, ManagedSessionStore, SessionChange, SessionLock, SessionRecord
} from "../interfaces/persistence.js"
import type { SessionSnapshot, StoredMessage } from "../interfaces/task.js"

const headKey = (id: string) => "smith:session:" + id
const activityPrefix = "smith:session-activity:"
const activityKey = (id: string, time: number) => activityPrefix + time + ":" + id
const pageKey = (id: string, generation: string, index: number) => JSON.stringify(["smith:history", id, generation, index])
/** 存储短读写用的锁键。任务执行锁的键是会话 ID，两者互不阻塞。 */
const accessKey = (id: string) => "smith:session-access:" + id

export { StoredSessionDirectory } from "../project/session-directory.js"

function record(head: Head): SessionRecord {
  return structuredClone({
    snapshot: {
      conversation: { prompt: head.prompt, messages: head.tail, offset: head.offset },
      task: head.task, unverified: head.unverified, approvalRules: head.approvalRules,
      ...(head.contextUsage && { contextUsage: head.contextUsage }), updatedAt: head.updatedAt
    },
    progress: head.progress, queue: head.queue
  })
}

function encode(value: unknown, what: string): Result<JsonValue> {
  const json = toJsonValue(value)
  return json.ok ? json : failure(what + "无法保存：" + json.msg)
}

/**
 * 会话存储。一个会话由一条头记录和若干封存的历史页组成：头记录保存最近的消息、任务和输入队列，
 * 写满一页的消息封存为不可变的页。每次提交把新页、头记录和活动索引放进同一次批量写入。
 */
export class StoredSessions implements ManagedSessionStore {
  readonly inputQueue: InputQueue
  constructor(private readonly storage: IStorage, private readonly events?: EventSink,
    readonly lock: SessionLock = new MemoryLock()) {
    this.inputQueue = {
      list: async id => {
        const head = await this.head(id)
        return head.ok ? success(structuredClone(head.data?.queue ?? [])) : head
      },
      edit: async (id, messageId, text) => {
        if (typeof text !== "string") return failure("消息不能为空", 400)
        const done = await this.mutate(id, async head => {
          const item = head.queue.find(entry => entry.id === messageId)
          if (!item) return failure("消息已被取走或撤回", 404)
          if (!text.trim() && !item.images) return failure("消息不能为空", 400)
          item.text = text
          return success([])
        })
        if (done.ok) emitHost(this.events, { type: "input_queue_changed", sessionId: id, detail: "edited" })
        return done.ok ? success(undefined) : done
      },
      remove: async (id, messageId) => {
        const done = await this.mutate(id, async head => {
          const before = head.queue.length
          head.queue = head.queue.filter(entry => entry.id !== messageId)
          return head.queue.length === before ? failure("消息已被取走或撤回", 404) : success([])
        })
        if (done.ok) emitHost(this.events, { type: "input_queue_changed", sessionId: id, detail: "removed" })
        return done.ok ? success(undefined) : done
      }
    }
  }

  private async head(id: string): Promise<Result<Head | null>> {
    const raw = await this.storage.get(headKey(id))
    if (!raw.ok || raw.data === null) return raw.ok ? success(null) : raw
    if (typeof raw.data === "object" && ("historyFormat" in raw.data || "history" in raw.data))
      return failure("旧版会话需要先迁移，原记录已保留", 409)
    const parsed = headSchema.safeParse(raw.data)
    return parsed.success ? success(parsed.data) : failure("会话记录无效：" + parsed.error.issues[0]?.message, 422)
  }

  private async page(id: string, generation: string, index: number): Promise<Result<StoredMessage[]>> {
    const raw = await this.storage.get(pageKey(id, generation, index))
    if (!raw.ok) return raw
    const parsed = pageSchema.safeParse(raw.data)
    return parsed.success ? success(parsed.data) : failure("缺少会话历史页或页面数据无效", 422)
  }

  /** 在短锁下读取头记录、修改并连同页一起提交。修改函数返回需要额外写入的页。 */
  private async mutate(id: string, change: (head: Head) => Promise<Result<StorageChange[]>>): Promise<Result<Head>> {
    return this.lock.run(accessKey(id), async () => {
      const current = await this.head(id)
      if (!current.ok) return current
      if (!current.data) return failure("会话不存在", 404)
      const previous = current.data.updatedAt
      const head = structuredClone(current.data)
      const pages = await change(head)
      if (!pages.ok) return pages
      head.updatedAt = Math.max(Date.now(), previous + 1)
      const checked = headSchema.safeParse(head)
      if (!checked.success) return failure("会话状态无效：" + checked.error.issues[0]?.message, 422)
      const value = encode(checked.data, "会话")
      if (!value.ok) return value
      const saved = await this.storage.applyBatch([...pages.data, { key: headKey(id), value: value.data },
        { key: activityKey(id, previous), remove: true }, { key: activityKey(id, head.updatedAt), value: true }])
      if (!saved.ok) return saved
      return success(checked.data)
    })
  }

  async read(id: string): Promise<Result<SessionRecord | null>> {
    const head = await this.head(id)
    return head.ok ? success(head.data && record(head.data)) : head
  }

  async commit(id: string, change: SessionChange | ((current: SessionRecord) => Result<SessionChange>)): Promise<Result<SessionRecord>> {
    let applied: SessionChange | undefined
    const result = await this.mutate(id, async head => {
      const decided = typeof change === "function" ? change(record(head)) : success(change)
      if (!decided.ok) return decided
      applied = decided.data
      return this.apply(id, head, decided.data)
    })
    const origin = result.ok ? result.data.task?.origin : undefined
    emitHost(this.events, { type: result.ok ? "session_saved" : "session_error", sessionId: id, detail: result.msg }, origin)
    if (result.ok && (applied?.enqueue?.length || applied?.dequeue?.length))
      emitHost(this.events, { type: "input_queue_changed", sessionId: id, detail: "queue" }, origin)
    return result.ok ? success(record(result.data)) : result
  }

  private async apply(id: string, head: Head, change: SessionChange): Promise<Result<StorageChange[]>> {
    const pages: StorageChange[] = []
    const loaded = new Map<number, StoredMessage[]>()
    for (const { index, message } of change.rewrite ?? []) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= head.offset + head.tail.length) return failure("改写的历史位置无效", 400)
      if (head.progress && message.role !== "tool") delete head.progress
      if (index >= head.offset) { head.tail[index - head.offset] = { ...structuredClone(message), id: head.tail[index - head.offset].id }; continue }
      const number = Math.floor(index / PAGE_SIZE)
      let page = loaded.get(number)
      if (!page) {
        const read = await this.page(id, head.generation, number)
        if (!read.ok) return read
        page = read.data
        loaded.set(number, page)
      }
      page[index % PAGE_SIZE] = { ...structuredClone(message), id: page[index % PAGE_SIZE].id }
    }
    for (const [number, page] of loaded) {
      const value = encode(page, "历史页")
      if (!value.ok) return value
      pages.push({ key: pageKey(id, head.generation, number), value: value.data })
    }
    if (change.append?.length) {
      const ids = new Set(head.tail.map(message => message.id))
      for (const message of change.append) {
        if (ids.has(message.id)) return failure("消息 ID 重复", 409)
        ids.add(message.id)
      }
      if (head.progress) {
        const added = countConversationProgress(change.append)
        head.progress.turns += added.turns
        head.progress.steps += added.steps
      }
      head.tail.push(...structuredClone(change.append))
      while (head.tail.length > PAGE_SIZE) {
        const value = encode(head.tail.splice(0, PAGE_SIZE), "历史页")
        if (!value.ok) return value
        pages.push({ key: pageKey(id, head.generation, head.offset / PAGE_SIZE), value: value.data })
        head.offset += PAGE_SIZE
      }
    }
    if (change.prompt !== undefined) head.prompt = change.prompt
    if (change.task !== undefined) head.task = structuredClone(change.task)
    if (change.unverified) head.unverified = structuredClone([...change.unverified])
    if (change.approvalRules) head.approvalRules = structuredClone([...change.approvalRules])
    if (change.contextUsage === null) delete head.contextUsage
    else if (change.contextUsage) head.contextUsage = structuredClone(change.contextUsage)
    if (change.dequeue?.length) {
      const taken = new Set(change.dequeue)
      if (head.queue.filter(item => taken.has(item.id)).length !== taken.size) return failure("消息已被撤回或取走", 409)
      head.queue = head.queue.filter(item => !taken.has(item.id))
    }
    if (change.enqueue?.length) {
      if (new Set(change.enqueue.map(item => item.id)).size !== change.enqueue.length) return failure("队列消息 ID 重复", 409)
      if (change.enqueue.some(item => item.taskId !== null && (item.taskId !== head.task?.taskId ||
        (item.mode ?? "execute") !== (head.task.mode ?? "execute")))) return failure("排队消息与当前任务不一致", 409)
      if (change.enqueue.some(item => head.queue.some(queued => queued.id === item.id))) return failure("队列消息 ID 重复", 409)
      head.queue.push(...structuredClone(change.enqueue))
    }
    return success(pages)
  }

  /** 整体写入：按新的 generation 重新分页，旧页在同一次批量写入中删除。 */
  async replace(id: string, snapshot: SessionSnapshot): Promise<Result<void>> {
    const { conversation } = snapshot
    if (conversation.offset !== 0) return failure("整体写入需要完整历史", 400)
    if (new Set(conversation.messages.map(message => message.id)).size !== conversation.messages.length) return failure("消息 ID 重复", 409)
    const result = await this.lock.run(accessKey(id), async () => {
      const old = await this.head(id)
      if (!old.ok && old.code !== 422) return old
      const previous = old.ok ? old.data : null
      return this.writeSnapshot(id, snapshot, previous)
    })
    emitHost(this.events, { type: result.ok ? "session_saved" : "session_error", sessionId: id, detail: result.msg },
      snapshot.task?.origin)
    return result
  }

  /** Stop legacy writers before upgrading an idle session. All changes share one atomic batch. */
  migrateIdleSession(id: string): Promise<Result<void>> {
    return this.lock.run(id, () => this.lock.run(accessKey(id), async () => {
      const raw = await this.storage.get(headKey(id))
      if (!raw.ok) return raw
      if (raw.data === null) return failure("会话不存在", 404)
      if (headSchema.safeParse(raw.data).success) return success(undefined)
      const legacy = await readIdleHistory(this.storage, id, raw.data)
      if (!legacy.ok) return legacy
      const { prompt, messages } = legacy.data
      return this.writeSnapshot(id, { conversation: { prompt, messages, offset: 0 }, task: null,
        approvalRules: [], unverified: [] }, null, legacy.data)
    }))
  }

  private writeSnapshot(id: string, snapshot: SessionSnapshot, previous: Head | null,
    legacy?: { oldPages: string[]; updatedAt?: number }): Promise<Result<void>> | Result<void> {
    const { conversation } = snapshot
    const generation = crypto.randomUUID()
    const messages = structuredClone([...conversation.messages])
    const sealed = Math.max(0, Math.ceil(messages.length / PAGE_SIZE) - 1) * PAGE_SIZE
    const changes: StorageChange[] = legacy?.oldPages.map(key => ({ key, remove: true })) ?? []
    for (let offset = 0; offset < sealed; offset += PAGE_SIZE) {
      const value = encode(messages.slice(offset, offset + PAGE_SIZE), "历史页")
      if (!value.ok) return value
      changes.push({ key: pageKey(id, generation, offset / PAGE_SIZE), value: value.data })
    }
    const updatedAt = legacy?.updatedAt ?? Math.max(Date.now(), (previous?.updatedAt ?? 0) + 1)
    const head = headSchema.safeParse({
      format: 2, progress: countConversationProgress(messages), prompt: conversation.prompt, tail: messages.slice(sealed), offset: sealed, generation,
      task: snapshot.task, unverified: snapshot.unverified, approvalRules: snapshot.approvalRules,
      ...(snapshot.contextUsage && { contextUsage: snapshot.contextUsage }), queue: previous?.queue ?? [], updatedAt
    })
    if (!head.success) return failure("会话状态无效：" + head.error.issues[0]?.message, 422)
    const value = encode(head.data, "会话")
    if (!value.ok) return value
    changes.push({ key: headKey(id), value: value.data }, { key: activityKey(id, updatedAt), value: true })
    if (previous) changes.push(...this.drop(id, previous))
    return this.storage.applyBatch(changes)
  }

  private drop(id: string, head: Head): StorageChange[] {
    const changes: StorageChange[] = [{ key: activityKey(id, head.updatedAt), remove: true }]
    for (let index = 0; index < head.offset / PAGE_SIZE; index++) changes.push({ key: pageKey(id, head.generation, index), remove: true })
    return changes
  }

  async readHistory(id: string, before: number, limit: number): Promise<Result<HistoryPage>> {
    if (!Number.isSafeInteger(before) || before < 0 || !Number.isSafeInteger(limit) || limit < 1) return failure("历史范围无效", 400)
    return this.lock.run(accessKey(id), async () => {
      const head = await this.head(id)
      if (!head.ok) return head
      if (!head.data) return failure("会话不存在", 404)
      const { offset, tail, generation } = head.data
      const end = Math.min(before, offset + tail.length)
      const start = Math.max(0, end - limit)
      const messages: StoredMessage[] = []
      for (let number = Math.floor(start / PAGE_SIZE); number * PAGE_SIZE < Math.min(end, offset); number++) {
        const page = await this.page(id, generation, number)
        if (!page.ok) return page
        messages.push(...page.data)
      }
      messages.push(...tail)
      const first = Math.min(Math.floor(start / PAGE_SIZE) * PAGE_SIZE, offset)
      return success({ offset: start, messages: messages.slice(start - first, end - first) })
    })
  }

  async remove(id: string, prepare?: () => Promise<Result<void>>): Promise<Result<void>> {
    return this.lock.run(accessKey(id), async () => {
      const head = await this.head(id)
      if (!head.ok) return head
      if (head.data?.queue.length) return failure("请先处理排队输入", 409)
      if (prepare) {
        const ready = await prepare()
        if (!ready.ok) return ready
      }
      if (!head.data) return success(undefined)
      return this.storage.applyBatch([{ key: headKey(id), remove: true }, ...this.drop(id, head.data)])
    })
  }

  async activityIndex(): Promise<Result<Map<string, number>>> {
    if (!this.storage.keys) return failure("存储不支持按前缀列出键", 501)
    const found = await this.storage.keys(activityPrefix)
    if (!found.ok) return found
    const times = new Map<string, number>()
    for (const key of found.data) {
      const split = key.indexOf(":", activityPrefix.length)
      const time = Number(key.slice(activityPrefix.length, split))
      if (split < 0 || !Number.isFinite(time)) continue
      const id = key.slice(split + 1)
      times.set(id, Math.max(time, times.get(id) ?? 0))
    }
    return success(times)
  }
}

export class MemorySessions extends StoredSessions {
  constructor(events?: EventSink) { super(new MemoryStorage(), events, new MemoryLock()) }
}
