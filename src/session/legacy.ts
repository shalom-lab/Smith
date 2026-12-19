import { z } from "zod"
import { failure, success } from "../kernel/result.js"
import { PAGE_SIZE, storedMessageSchema } from "./codec.js"
import type { IStorage } from "../interfaces/storage.js"
import type { StoredMessage } from "../interfaces/task.js"
import type { Result } from "../interfaces/result.js"

const history = z.object({ history: z.array(z.record(z.string(), z.unknown())), messageIds: z.array(z.string().min(1)).optional() })
const idle = history.extend({
  prompt: z.string(), active: z.literal(false), pending: z.null(), approval: z.null().optional(), inFlight: z.null().optional(),
  remaining: z.array(z.unknown()).length(0), pendingOperations: z.array(z.unknown()).length(0).optional(),
  updatedAt: z.int().nonnegative().optional()
})
const paged = z.object({
  historyFormat: z.literal(1), deleted: z.literal(false).optional(), state: idle,
  manifest: z.object({ generation: z.string().min(1), pages: z.int().nonnegative() })
})

/** Explicit offline upgrade only. Never infer completion of an outstanding task, approval or write. */
export async function readIdleHistory(storage: IStorage, id: string, value: unknown):
  Promise<Result<{ prompt: string; messages: StoredMessage[]; oldPages: string[]; updatedAt?: number }>> {
  const inbox = await storage.get("smith:inbox:" + id)
  if (!inbox.ok) return inbox
  if (inbox.data !== null && (!Array.isArray(inbox.data) || inbox.data.length))
    return failure("请先在旧版中处理排队消息", 409)
  const parsed = paged.safeParse(value)
  const plain = idle.safeParse(value)
  const state = parsed.success ? parsed.data.state : plain.data
  if (!state) return failure("旧会话格式无效或尚有未完成的工作，请先在旧版中处理", 409)
  const messages: StoredMessage[] = []
  const oldPages: string[] = []
  const append = (part: z.infer<typeof history>, requireIds: boolean) => {
    if ((requireIds || part.messageIds) && part.messageIds?.length !== part.history.length) return false
    for (const [i, row] of part.history.entries()) {
      const message = storedMessageSchema.safeParse({ ...row, id: part.messageIds?.[i] ?? crypto.randomUUID() })
      if (!message.success) return false
      messages.push(message.data)
    }
    return true
  }
  if (parsed.success) {
    const { generation, pages } = parsed.data.manifest
    for (let i = 0; i < pages; i++) {
      const key = JSON.stringify(["smith:history", id, generation, i])
      const raw = await storage.get(key)
      if (!raw.ok) return raw
      const part = history.safeParse(raw.data)
      if (!part.success || part.data.history.length !== PAGE_SIZE || !append(part.data, true))
        return failure("旧会话历史页无效", 422)
      oldPages.push(key)
    }
  }
  if (!append(state, parsed.success) || new Set(messages.map(m => m.id)).size !== messages.length)
    return failure("旧会话消息或标识无效", 422)
  return success({ prompt: state.prompt, messages, oldPages, updatedAt: state.updatedAt })
}
