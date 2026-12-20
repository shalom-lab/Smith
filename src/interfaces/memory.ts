import { z } from "zod"
import type { Result } from "./result.js"
import type { SessionResource } from "./session.js"

export const memoryScopeSchema = z.enum(["session", "project", "user"])
export type MemoryScope = z.infer<typeof memoryScopeSchema>
/** scope 决定 id 对应 sessionId、projectId 或 userId。 */
export interface MemoryOwner { readonly scope: MemoryScope; readonly id: string }
export interface MemorySnapshot { revision: string; items: MemoryEntry[] }
const key = z.string().trim().min(1).max(80)
export const memoryEntrySchema = z.strictObject({ key, value: z.string().trim().min(1).max(512),
  kind: z.enum(["fact", "preference", "experience"]).optional(), pinned: z.boolean().optional() })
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
export type MemoryChange = MemoryEntry | { key: string; value: null }

/** 所有持久变更须在写入锁内校验版本，冲突返回 409。 */
export interface MemoryStore extends SessionResource {
  snapshot(owner: MemoryOwner): Promise<Result<MemorySnapshot>>
  search(owner: MemoryOwner, query?: MemoryQuery): Promise<Result<MemoryPage>>
  change(owner: MemoryOwner, change: MemoryChange, options?: {
    operationId?: string; revision?: string; signal?: AbortSignal
  }): Promise<Result<void>>
  committed(owner: MemoryOwner, operationId: string, change: MemoryChange): Promise<Result<boolean>>
  learn(owner: MemoryOwner, entries: MemoryEntry[], revision: string, signal: AbortSignal): Promise<Result<void>>
  removeProject(projectId: string): Promise<Result<void>>
}

export interface MemoryExtractor {
  extract(input: { text: string; reply: string }, signal: AbortSignal): Promise<MemoryEntry[]>
}
export interface EmbeddingProvider {
  embed(texts: readonly string[], signal: AbortSignal): Promise<readonly (readonly number[])[]>
}
/** 返回与当前候选集顺序对应的相似度。不能从候选集外补充内容。 */
export interface VectorIndex {
  score(query: readonly number[], vectors: readonly (readonly number[])[], signal: AbortSignal): Promise<readonly number[]>
}
export interface MemoryOptions {
  store: MemoryStore
  approvalScope?: string
  /** 只有宿主能决定共享范围，未传入的范围不可用。 */
  resolve?: (sessionId: string) => Promise<{ projectId?: string; userId?: string }>
  extractor?: MemoryExtractor
  canExtract?: () => boolean
  embedding?: EmbeddingProvider
  vectorIndex?: VectorIndex
}
