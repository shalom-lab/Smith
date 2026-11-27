import { z } from "zod"
import { describe, failure, success, type Result } from "../core/result.js"
import { createResultParser } from "../core/result-schema.js"

/** Only the host dispatches human input. Expanded text is sent directly as a user message. */
const outcome = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("send"), text: z.string() }),
  z.object({ kind: z.literal("display"), text: z.string() }),
  z.object({ kind: z.literal("exit") })
])
export type SlashOutcome = z.infer<typeof outcome>
const parseOutcome = createResultParser(outcome)

export interface SlashCommand {
  name: string
  description: string
  run(args: string): Result<SlashOutcome> | Promise<Result<SlashOutcome>>
}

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
