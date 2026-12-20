import { z } from "zod"
import type { Result } from "./result.js"
import type { JsonValue } from "./storage.js"

/** 从磁盘或归档读取日志时，按这里的字段和类型检查记录。 */
export const logEntrySchema = z.strictObject({
  id: z.string().min(1), timestamp: z.number().int().nonnegative(),
  level: z.enum(["debug", "info", "warn", "error"]), message: z.string(),
  traceId: z.string().min(1), subTraceId: z.string().optional(), sessionId: z.string().optional(),
  agentId: z.string().optional(), callId: z.string().optional(),
  // 存储读取或 toJsonValue 已检查完整 JSON 结构，这里沿用其结果。
  data: z.custom<JsonValue>().optional()
})

/** id 是单条日志的 logId，traceId 用于查找同一次执行产生的记录。 */
export type LogEntry = z.infer<typeof logEntrySchema>
/** 日志的严重程度，用于区分调试信息、普通记录、警告和错误。 */
export type LogLevel = LogEntry["level"]
/** 写日志时附带的执行信息，例如会话 ID 和工具调用 ID。日志实现负责生成记录 ID。 */
export type LogContext = Omit<LogEntry, "id" | "timestamp" | "message" | "level"> & { timestamp?: number }
/** 读取日志的筛选条件。比如传入 sessionId，就能查看某段对话的记录。 */
export type LogFilter = Partial<Pick<LogEntry, "sessionId" | "traceId" | "subTraceId" | "level">>

/** 一页日志及下一页的起点。nextCursor 为 null 表示已经读完。 */
export interface LogPage { entries: LogEntry[]; nextCursor: number | null }

/** 宿主接收诊断消息的入口。内核调用 log，具体实现决定把消息写到哪里。 */
export interface Logger {
  log(level: LogLevel, message: string, context: LogContext): void | Promise<Result<void>>
}

/** 日志仓库。记录器通过 append 追加日志，诊断界面可以查询或导出已保存的记录。 */
export interface LogStore {
  /** 追加一条日志。调用方通过 Result 判断是否保存成功。 */
  append(entry: LogEntry): Promise<Result<void>>
  list(filter?: LogFilter): Promise<Result<LogEntry[]>>
  /** 按条件分批读取。下一次请求可沿用返回页里的 nextCursor。 */
  listPage?(filter?: LogFilter, cursor?: number, limit?: number): Promise<Result<LogPage>>
  /** 指定要保留的近期日志页数，供宿主控制历史日志占用。 */
  retainPages?(keepPages: number): Promise<Result<void>>
  exportJSON(filter?: LogFilter): Promise<Result<string>>
  /** 导入日志归档，返回实际新增的条数。 */
  importJSON(text: string): Promise<Result<number>>
}
