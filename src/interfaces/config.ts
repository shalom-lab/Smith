import { z } from "zod"
import type { Result } from "./result.js"
export { OPENAI_PROTOCOLS, type OpenAIProtocol } from "./model.js"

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

/** 会话目录读取系统提示词预设所需的最小能力。kind 为 user 的目录不能用作系统提示。 */
export interface PromptSource {
  readonly kind?: PromptKind
  get(id: string): Promise<Result<PromptTemplate | null>>
  getDefault(): Promise<Result<PromptTemplate | null>>
}
