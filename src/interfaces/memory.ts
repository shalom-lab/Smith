import { z } from "zod"
import type { Result } from "./result.js"
import type { SessionResource } from "./session.js"

const key = z.string().trim().min(1).max(80)
export const memoryEntrySchema = z.strictObject({ key, value: z.string().trim().min(1).max(512) })
export const memoryDeleteSchema = z.strictObject({ key })
export const memoryQuerySchema = z.strictObject({
  query: z.string().trim().max(128).optional(),
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(16).optional()
})
export type MemoryEntry = z.infer<typeof memoryEntrySchema>
export type MemoryQuery = z.infer<typeof memoryQuerySchema>
export interface MemoryPage { items: MemoryEntry[]; nextCursor: number | null }
/** null 明确表示删除，省略 value 不能删除。 */
export interface MemoryChange { key: string; value: string | null }

/** 持久化实现须在同一临界区校验版本和写入，版本冲突返回 409。 */
export interface MemoryStore extends SessionResource {
  search(sessionId: string, query?: MemoryQuery): Promise<Result<MemoryPage>>
  revision(sessionId: string): Promise<Result<string>>
  change(sessionId: string, change: MemoryChange, options?: {
    operationId?: string; revision?: string; signal?: AbortSignal
  }): Promise<Result<void>>
  committed(sessionId: string, operationId: string, change: MemoryChange): Promise<Result<boolean>>
}
