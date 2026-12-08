import { z } from "zod"
import type { Result } from "./result.js"
import type { IStorage } from "./storage.js"
import type { ContextUsageSnapshot } from "./session.js"
import type { ApprovalRule } from "./tool-system.js"
import {
  modelRouteSchema, type SessionSnapshot, type StoredMessage, type TaskCheckpoint, type UnverifiedOperation
} from "./task.js"

/** 会话持久化要求底层存储能原子提交一组修改。阶段二并入 IStorage，applyBatch 改为必需。 */
export type TransactionalStorage = IStorage & Required<Pick<IStorage, "applyBatch">>

/**
 * 同一会话同一时刻只有一个执行者。先支持单窗口（内存实现），契约按键加锁，为多窗口（Web Locks）留余地。
 * 持锁的人才能改任务状态；空闲时也必须持锁才能开始任务。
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
 * taskId 是发送时正在运行的任务：非空表示插话，任务结束前没取走就退回为草稿；null 表示开始新任务。
 */
export const queuedMessageSchema = z.strictObject({
  id,
  text: z.string().min(1),
  taskId: id.nullable(),
  route: modelRouteSchema.optional(),
  createdAt: z.int().nonnegative()
})
export type QueuedMessage = z.infer<typeof queuedMessageSchema>

/** 宿主对输入队列能做的事：查看，以及修改或撤回还没被取走的消息。写入只通过 TaskControl.send。 */
export interface InputQueue {
  list(sessionId: string): Promise<Result<QueuedMessage[]>>
  edit(sessionId: string, messageId: string, text: string): Promise<Result<void>>
  remove(sessionId: string, messageId: string): Promise<Result<void>>
}

/**
 * 一次状态变化。每个字段都是可选的；出现的字段一起原子提交，要么全部生效，要么都不生效。
 * 例如"取走插话"是 dequeue + append + task 一起提交。
 */
export interface SessionChange {
  /** 追加到历史末尾的消息。 */
  readonly append?: readonly StoredMessage[]
  /** 替换任务部分。null 表示任务结束，会话回到空闲。 */
  readonly task?: TaskCheckpoint | null
  readonly unverified?: readonly UnverifiedOperation[]
  readonly approvalRules?: readonly ApprovalRule[]
  readonly enqueue?: readonly QueuedMessage[]
  /** 从队列移除的消息 ID。 */
  readonly dequeue?: readonly string[]
  readonly contextUsage?: ContextUsageSnapshot | null
}

/** 读到的会话：快照、队列，以及最近一次上下文用量。 */
export interface SessionRecord {
  readonly snapshot: SessionSnapshot
  readonly queue: readonly QueuedMessage[]
  readonly contextUsage: ContextUsageSnapshot | null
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
  /** 提交一次状态变化。修改 task 的提交必须在会话锁内进行。 */
  commit(sessionId: string, change: SessionChange): Promise<Result<void>>
  /** 整体写入快照，用于创建会话和编辑历史。 */
  replace(sessionId: string, snapshot: SessionSnapshot): Promise<Result<void>>
  /** 读取 before 之前的最多 limit 条消息。 */
  readHistory(sessionId: string, before: number, limit: number): Promise<Result<HistoryPage>>
}
