import { z } from "zod"
import type { Result } from "./result.js"

/** 校验宿主处理用户输入后的命令结果。展开后的文字由宿主作为用户消息发送。 */
export const slashOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("send"), text: z.string() }),
  z.object({ kind: z.literal("display"), text: z.string() }),
  z.object({ kind: z.literal("exit") })
])

/** 宿主执行斜杠命令后的决定。send 把文字作为用户消息发送，display 只显示文字，exit 表示退出。 */
export type SlashOutcome = z.infer<typeof slashOutcomeSchema>

export const promptInputSchema = z.object({
  name: z.string().trim().min(1), content: z.string().min(1), description: z.string().optional(),
  isDefault: z.boolean().default(false)
})

export const promptTemplateSchema = promptInputSchema.extend({ id: z.string().min(1), createdAt: z.number() })

/** 用户新建提示词模板时填写的内容。模板 ID 和创建时间由管理器补上。 */
export type PromptInput = z.input<typeof promptInputSchema>
/** 提示词模板的 id 是 templateId，可用来查询、更新或应用模板。 */
export type PromptTemplate = z.infer<typeof promptTemplateSchema>
/** 区分系统提示和用户提示，让宿主分别管理两类模板。 */
export type PromptKind = "system" | "user"

/** 宿主提供的消息端口，用于在不同线程之间传递命令和结果。浏览器 Worker 和 MessagePort 都可接入。 */
export interface WorkerPort extends EventTarget {
  postMessage(message: unknown): void
  start?(): void
}

/** 宿主注册的一条斜杠命令。run 接收命令名之后的文字，返回下一步如何处理。 */
export interface SlashCommand {
  name: string
  description: string
  run(args: string): Result<SlashOutcome> | Promise<Result<SlashOutcome>>
}
