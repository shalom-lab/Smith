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
