import { PromptManager, type PromptTemplate } from "../src/host/config/prompts.js"
import { failure, success, type Result } from "../src/kernel/result.js"
import { SlashCommandRegistry, splitCommand, type SlashOutcome } from "../src/host/slash.js"
import type { ToolInfo } from "../src/kernel/tools/registry.js"

const display = (text: string): Result<SlashOutcome> => success({ kind: "display", text })

async function select(presets: PromptManager, ref: string): Promise<Result<PromptTemplate>> {
  if (!ref) {
    const current = await presets.getDefault()
    if (!current.ok) return current
    return current.data ? success(current.data) : failure("尚未设置默认预设")
  }
  const items = await presets.list()
  if (!items.ok) return items
  const idMatch = items.data.find(item => item.id === ref)
  if (idMatch) return success(idMatch)
  const matches = items.data.filter(item => item.name === ref)
  if (matches.length > 1) return failure("有同名预设，请使用 ID")
  return matches.length ? success(matches[0]) : failure("预设不存在")
}

function presetReference(input: string, takesContent: boolean): Result<[string, string]> {
  if (!input.startsWith('"')) return success(takesContent ? splitCommand(input) : [input, ""])
  const quoted = /^"([^"]+)"(?:\s+([\s\S]*))?$/.exec(input)
  if (!quoted || (!takesContent && quoted[2])) return failure("请检查预设名称的双引号和多余参数")
  return success([quoted[1], quoted[2] ?? ""])
}

function presetCommand(name: "preset" | "prompt", presets: PromptManager,
  apply: (item: PromptTemplate, extra: string) => Promise<Result<SlashOutcome>>) {
  const system = name === "preset"
  const use = system ? "apply" : "use"
  const usage = "/" + name + " list | show [名称或ID] | save 名称 正文 | edit 名称或ID 正文 | rename 名称或ID 新名称 | default 名称或ID | delete 名称或ID | " +
    use + " [名称或ID]" + (system ? "" : " [补充文本]")
  return {
    name, description: (system ? "系统预设 " : "快捷提示词 ") + usage,
    async run(args: string): Promise<Result<SlashOutcome>> {
      const [action, tail] = splitCommand(args)
      if (!action || action === "help") return display(usage)
      if (action === "list") {
        if (tail) return failure(usage)
        const all = await presets.list()
        if (!all.ok) return all
        return display(all.data.map(t => (t.isDefault ? "★ " : "  ") + t.name + "  " + t.id).join("\n") || "还没有预设")
      }
      if (!["save", "show", "edit", "rename", "default", "delete", use].includes(action)) return failure(usage)
      const writesText = ["save", "edit", "rename"].includes(action)
      const parsed = presetReference(tail, writesText || (!system && action === use))
      if (!parsed.ok) return parsed
      const [ref, content] = parsed.data
      if ((writesText && (!ref || !content)) || (["default", "delete"].includes(action) && !ref)) return failure(usage)
      if (action === "save") {
        const result = await presets.create({ name: ref, content })
        return result.ok ? display("已保存 " + result.data.name + "  " + result.data.id) : result
      }
      const item = await select(presets, ref)
      if (!item.ok) return item
      if (action === "show") return display(item.data.name + "\n" + item.data.content)
      if (action === use) return apply(item.data, content)
      const id = item.data.id
      if (action === "edit") {
        const changed = await presets.update(id, { content })
        return changed.ok ? display("已更新 " + item.data.name) : changed
      }
      if (action === "rename") {
        const next = presetReference(content, false)
        if (!next.ok) return next
        const changed = await presets.update(id, { name: next.data[0] })
        return changed.ok ? display("已改名为 " + next.data[0]) : changed
      }
      if (action === "default") {
        const changed = await presets.setDefault(id)
        return changed.ok ? display("已设为默认 " + item.data.name) : changed
      }
      const deleted = await presets.delete(id)
      return deleted.ok ? display("已删除 " + item.data.name) : deleted
    }
  }
}

export function cliCommands(system: PromptManager, user: PromptManager,
  applySystem: (id: string) => Promise<Result<void>>, listTools: () => ToolInfo[]) {
  const registry = new SlashCommandRegistry()
  const commands = [
    { name: "help", description: "列出可用命令", run: () => display(registry.list().map(c => "/" + c.name + "  " + c.description).join("\n")) },
    { name: "exit", description: "退出当前对话", run: (args: string): Result<SlashOutcome> =>
      args ? failure("用法：/exit") : success({ kind: "exit" }) },
    { name: "tools", description: "查看本会话可用的工具及来源", run: () => display(listTools().map(t => {
      const origin = t.source.kind === "mcp" ? "mcp " + t.source.namespace + "/" + t.source.remoteName : t.source.kind
      return t.name + " [" + origin + "]  " + t.description
    }).join("\n")) },
    presetCommand("preset", system, async item => {
      const changed = await applySystem(item.id)
      return changed.ok ? display("本会话已应用 " + item.name) : changed
    }),
    presetCommand("prompt", user, async (item, extra) =>
      success({ kind: "send", text: extra ? item.content + "\n" + extra : item.content }))
  ]
  for (const cmd of commands) {
    const added = registry.register(cmd)
    if (!added.ok) throw new Error(added.msg)
  }
  return registry
}
