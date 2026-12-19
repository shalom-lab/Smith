import { z } from "zod"
import { describe, failure, success } from "../src/kernel/result.js"
import { createResultParser } from "../src/kernel/result-schema.js"
import type { Result } from "../src/interfaces/result.js"

const slashOutcomeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("send"), text: z.string() }),
  z.object({ kind: z.literal("display"), text: z.string() }),
  z.object({ kind: z.literal("exit") })
])

/** CLI 执行斜杠命令后的决定。send 把文字作为用户消息发送，display 只显示文字，exit 表示退出。 */
export type SlashOutcome = z.infer<typeof slashOutcomeSchema>

/** CLI 注册的一条斜杠命令。run 接收命令名之后的文字，返回下一步如何处理。 */
export interface SlashCommand {
  name: string
  description: string
  run(args: string): Result<SlashOutcome> | Promise<Result<SlashOutcome>>
}

const parseOutcome = createResultParser(slashOutcomeSchema)

export class SlashCommandRegistry {
  private readonly commands = new Map<string, SlashCommand>()

  register(command: SlashCommand): Result<void> {
    if (typeof command?.name !== "string" || !/^[a-z][a-z0-9_-]*$/.test(command.name) ||
        typeof command.description !== "string" || !command.description.trim() || typeof command.run !== "function")
      return failure("命令需要小写英文名称、说明和处理函数")
    if (this.commands.has(command.name)) return failure("命令已注册：" + command.name)
    this.commands.set(command.name, { name: command.name, description: command.description, run: command.run.bind(command) })
    return success(undefined)
  }

  list() {
    return [...this.commands.values()].map(({ name, description }) => ({ name, description }))
  }

  async dispatch(input: string): Promise<Result<SlashOutcome>> {
    if (typeof input !== "string") return failure("命令输入必须是文本")
    const commandText = input.trimStart()
    if (!commandText.startsWith("/")) return success({ kind: "send", text: input })
    if (commandText.startsWith("//")) {
      const indent = input.slice(0, input.length - commandText.length)
      return success({ kind: "send", text: indent + commandText.slice(1) })
    }
    const [head, args] = splitCommand(commandText.slice(1))
    const command = this.commands.get(head)
    if (!command) return failure("未知命令：/" + head)
    try { return parseOutcome(await command.run(args), "/" + head) }
    catch (error) { return failure(describe(error)) }
  }
}

/** Split only the command word. Preserve spaces and newlines inside the argument. */
export function splitCommand(input: string): [string, string] {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(input.trim())
  return match ? [match[1], match[2] ?? ""] : ["", ""]
}
