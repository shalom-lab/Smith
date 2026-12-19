import { z } from "zod"

export const promptInputSchema = z.object({
  name: z.string().trim().min(1), content: z.string().min(1), description: z.string().optional(),
  isDefault: z.boolean().default(false)
})

export const promptTemplateSchema = promptInputSchema.extend({ id: z.string().min(1), createdAt: z.number() })

/** 用户新建提示词模板时填写的内容。模板 ID 和创建时间由管理器补上。 */
export type PromptInput = z.input<typeof promptInputSchema>
/** 已保存的提示词模板，带有 ID，宿主可用它再次打开或编辑同一份模板。 */
export type PromptTemplate = z.infer<typeof promptTemplateSchema>
/** 区分系统提示和用户提示，让宿主分别管理两类模板。 */
export type PromptKind = "system" | "user"

/** 宿主提供的消息端口，用于在不同线程之间传递命令和结果。浏览器 Worker 和 MessagePort 都可接入。 */
export interface WorkerPort extends EventTarget {
  postMessage(message: unknown): void
  start?(): void
}
