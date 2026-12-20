import { messageImagesSchema } from "./model.js"
import { z } from "zod"
import type { Result } from "./result.js"
import type { ContextUsageSnapshot } from "./session.js"
import type { ApprovalRule } from "./tools.js"
import {
  modelRouteSchema, type SessionSnapshot, type StoredMessage, type TaskCheckpoint, type UnverifiedOperation
} from "./task.js"

/**
 * 同一把锁同一时刻只有一个持有者。先支持单窗口（内存实现），契约按键加锁，为多窗口（Web Locks）留余地。
 * 会话执行、会话存储的短读写、项目和目录的编辑都使用这份契约，各自用不同的键。
 */
export interface SessionLock {
  /** 等锁可用后执行。 */
  run<T>(key: string, work: () => Promise<Result<T>>): Promise<Result<T>>
  /** 锁被占用时立即返回 null，不等待。 */
  tryRun<T>(key: string, work: () => Promise<Result<T>>): Promise<Result<T> | null>
  /** 锁是否有持有者。运行中但无人持锁的任务视为失联。 */
  isHeld(key: string): Promise<Result<boolean>>
}

const id = z.string().min(1)

/**
 * 输入队列里的一条用户消息。队列只存用户说的话，按钮类操作不进队列。
 * taskId 是发送时的当前任务：非空表示插话或对挂起的回应，任务结束前没取走就退回为草稿；null 表示开始新任务。
 */
export const queuedMessageSchema = z.strictObject({
  id,
  text: z.string(), images: messageImagesSchema.optional(),
  mode: z.enum(["plan", "execute"]).optional(),
  taskId: id.nullable(),
  route: modelRouteSchema.optional(),
  createdAt: z.int().nonnegative()
}).refine(entry => !!entry.text.trim() || !!entry.images, "消息不能为空")
export type QueuedMessage = z.infer<typeof queuedMessageSchema>

/** 宿主对输入队列能做的事：查看，以及修改或撤回还没被取走的消息。写入只通过 TaskControl.send。 */
export interface InputQueue {
  list(sessionId: string): Promise<Result<QueuedMessage[]>>
  edit(sessionId: string, messageId: string, text: string): Promise<Result<void>>
  remove(sessionId: string, messageId: string): Promise<Result<void>>
}

/**
 * 一次状态变化。出现的字段一起原子提交，要么全部生效，要么都不生效。
 * 例如"取走插话"是 dequeue、append 和 task 一起提交。
 */
export interface SessionChange {
  /** 追加到历史末尾的消息。 */
  readonly append?: readonly StoredMessage[]
  /** 改写已有的历史消息，例如核实后的工具结果。index 是消息在完整历史中的位置，消息保留原来的 ID。 */
  readonly rewrite?: readonly { readonly index: number; readonly message: StoredMessage }[]
  readonly prompt?: string
  /** 替换任务部分。null 表示任务结束，会话回到空闲。 */
  readonly task?: TaskCheckpoint | null
  readonly unverified?: readonly UnverifiedOperation[]
  readonly approvalRules?: readonly ApprovalRule[]
  readonly enqueue?: readonly QueuedMessage[]
  /** 从队列移除的消息 ID。 */
  readonly dequeue?: readonly string[]
  readonly contextUsage?: ContextUsageSnapshot | null
}

/** 读到的会话：快照和输入队列。 */
export interface SessionRecord {
  readonly snapshot: SessionSnapshot
  readonly progress?: { turns: number; steps: number }
  readonly queue: readonly QueuedMessage[]
}

/** 历史的一页。offset 是本页第一条消息在完整历史里的位置。 */
export interface HistoryPage {
  readonly offset: number
  readonly messages: readonly StoredMessage[]
}

/** 运行时需要的会话存储。所有方法都是必需的；内存实现也要满足原子提交。 */
export interface SessionStore {
  readonly lock: SessionLock
  readonly inputQueue: InputQueue
  /** 读取会话的近期窗口。会话不存在时 data 为 null。 */
  read(sessionId: string): Promise<Result<SessionRecord | null>>
  /**
   * 提交一次状态变化。传函数时，存储在短锁内读取最新记录、按它决定变化再提交，用于"检查后修改"。
   * 会话不存在时返回 404。成功时返回提交后的记录。
   */
  commit(sessionId: string, change: SessionChange | ((current: SessionRecord) => Result<SessionChange>)): Promise<Result<SessionRecord>>
  /** 整体写入快照，用于创建会话和编辑历史。conversation.offset 必须为 0，messages 是完整历史。 */
  replace(sessionId: string, snapshot: SessionSnapshot): Promise<Result<void>>
  /** 读取完整历史中 before 之前的最多 limit 条消息。 */
  readHistory(sessionId: string, before: number, limit: number): Promise<Result<HistoryPage>>
}

/** 会话目录需要的额外能力：删除会话，以及可选的活动时间索引。 */
export interface ManagedSessionStore extends SessionStore {
  /** 在排队输入的写锁内先复查队列，调用 prepare 完成目录标记和附属资源清理，再删除记录。 */
  remove(sessionId: string, prepare?: () => Promise<Result<void>>): Promise<Result<void>>
  activityIndex?(): Promise<Result<Map<string, number>>>
}
