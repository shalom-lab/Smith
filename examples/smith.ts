import process from "node:process"
import { resolve } from "node:path"
import { createInterface } from "node:readline"
import { z } from "zod"
import { describe, failure, success, type Result } from "../src/kernel/result.js"
import type { JsonValue } from "../src/interfaces/storage.js"
import { modelMessage, type LLMAdapter, type ModelBinding, type Reply } from "../src/kernel/model/adapter.js"
import { createOpenAIAdapter, OPENAI_PROTOCOLS } from "../src/adapters/openai/protocol.js"
import { Smith } from "../src/smith.js"
import type { AgentRuntime } from "../src/kernel/runtime/agent.js"
import { validateAnswers, type Answer, type Ask } from "../src/kernel/tools/questions.js"
import { EventBus } from "../src/kernel/events.js"
import { SessionManager } from "../src/session/manager.js"
import { MemorySessions } from "../src/session/store.js"
import { MemoryStorage } from "../src/kernel/storage/storage.js"
import { StoredMemory } from "../src/session/memory.js"
import { PlanStore } from "../src/session/plan.js"
import { NodeWorkspaceFiles } from "../src/adapters/node/workspace.js"
import { withWorkspaceEvents } from "../src/workspace/files.js"
import { installTools, metric } from "./cli-tools.js"
import { cliCommands } from "./cli-commands.js"
import { openCliPresets } from "./cli-presets.js"

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.msg)
  return result.data
}

/** A deterministic adapter drives the same public tool and approval paths as a remote model. */
const offlineAdapter: LLMAdapter = {
  async generate({ messages }, signal) {
    signal.throwIfAborted()
    const call = (name: string, args: JsonValue): Result<Reply> => success({
      role: "assistant", content: "", calls: [{ id: crypto.randomUUID(), name, args }]
    })
    const last = messages.at(-1)
    if (last?.role === "user") {
      return call("ask_user", { questions: [{ id: "metric", kind: "single_select", prompt: "想统计哪一项？",
        options: [{ id: "characters", label: "字符数" }, { id: "lines", label: "行数" }], allowOther: false }] })
    }
    const previous = messages.at(-2)
    if (last?.role !== "tool" || previous?.role !== "assistant") return failure("离线演示缺少工具上下文")
    const invoked = previous.calls?.find(item => item.id === last.callId)
    switch (invoked?.name) {
      case "ask_user": {
        const answer = z.array(z.object({ optionIds: z.tuple([metric]) })).length(1).safeParse(last.result.data)
        if (!answer.success) return failure("未收到统计方式")
        const user = [...messages].reverse().find(message => message.role === "user")
        if (user?.role !== "user") return failure("缺少待统计文本")
        return call("text_stats", { text: user.content, metric: answer.data[0].optionIds[0] })
      }
      case "text_stats":
        return last.result.ok && typeof last.result.data === "string"
          ? call("save_memory", { key: "文本统计", value: last.result.data }) : failure(last.result.msg || "统计失败")
      case "save_memory": {
        const saved = z.object({ value: z.string() }).safeParse(invoked.args)
        if (!saved.success) return failure("缺少统计结果")
        return success({ role: "assistant", content: saved.data.value + "。 " + (last.result.ok ? "已存入本会话记忆。" : last.result.msg) })
      }
      default: return failure("离线演示遇到未知工具调用")
    }
  }
}

function chooseModel(): ModelBinding {
  const mode = process.env.SMITH_MODEL_MODE ?? "offline"
  // This demo budgets one unit per serialized UTF-8 byte. Hosts can inject the model's tokenizer.
  const budget: ModelBinding["budget"] = { window: 16000, reserve: 1024, unit: "bytes", monotonic: true,
    count: request => new TextEncoder().encode(JSON.stringify({ ...request, messages: request.messages.map(modelMessage) })).length }
  if (mode === "offline") return { model: { providerId: "local", modelId: "offline-text-stats" },
    adapter: offlineAdapter, capabilities: { tools: true, vision: false }, budget }
  if (mode !== "openai-compatible") throw new Error("SMITH_MODEL_MODE 仅支持 offline 或 openai-compatible")
  const modelId = process.env.SMITH_MODEL_NAME?.trim()
  const baseUrl = process.env.SMITH_BASE_URL?.trim()
  if (!modelId || !baseUrl) throw new Error("远程模式需要设置 SMITH_MODEL_NAME 与 SMITH_BASE_URL")
  if (new URL(baseUrl).hostname === "api.openai.com" && !process.env.SMITH_API_KEY?.trim()) {
    throw new Error("请在项目根目录 .env 的 SMITH_API_KEY 中填写 OpenAI API Key。")
  }
  const protocol = z.enum(OPENAI_PROTOCOLS).optional().safeParse(process.env.SMITH_API_PROTOCOL?.trim() || undefined)
  if (!protocol.success) throw new Error("SMITH_API_PROTOCOL 仅支持 " + OPENAI_PROTOCOLS.join(" 或 "))
  return { model: { providerId: "openai-compatible", modelId, maxTokens: 1024 },
    adapter: createOpenAIAdapter({ baseUrl, getApiKey: () => process.env.SMITH_API_KEY }, protocol.data),
    capabilities: { tools: true, vision: false }, budget }
}

type ReadLine = (prompt: string) => Promise<string>

async function answerQuestions(ask: Ask, read: ReadLine): Promise<Answer[]> {
  const answers: Answer[] = []
  for (const question of ask.questions) {
    console.log(question.prompt)
    if (question.kind !== "text") {
      question.options.forEach((option, index) => console.log(`  ${index + 1}. ${option.label}`))
      if (question.allowOther) console.log("  0. 其他（自填）")
    }
    for (;;) {
      const text = await read(question.kind === "multi_select" ? "输入编号，多个用逗号分隔 > " : "> ")
      let answer: Answer
      if (question.kind === "text") answer = { questionId: question.id, text }
      else {
        const numbers = text.trim().split(/[,，\s]+/).map(part => /^\d+$/.test(part) ? Number(part) : -1)
        const minimum = question.allowOther ? 0 : 1
        if (numbers.some(n => n < minimum || n > question.options.length) || new Set(numbers).size !== numbers.length) {
          console.log("请输入菜单中的编号。")
          continue
        }
        answer = { questionId: question.id, optionIds: numbers.filter(n => n > 0).map(n => question.options[n - 1].id) }
        if (numbers.includes(0)) answer.otherText = await read("请填写其他内容 > ")
      }
      const checked = validateAnswers({ questions: [question] }, [answer])
      if (checked.ok) { answers.push(answer); break }
      console.log(checked.msg)
    }
  }
  return answers
}

async function runTurn(runtime: AgentRuntime, text: string, read: ReadLine): Promise<Result<string>> {
  let result = await runtime.send(text)
  while (result.ok) {
    const outcome = result.data
    if (outcome.status === "done") return success(outcome.truncated ? outcome.text + "\n〔达到输出上限，可发送“继续”续写〕" : outcome.text)
    if (outcome.status === "stopped") return success("〔已停止〕")
    const { suspension } = outcome
    if (suspension.reason === "question") {
      const answers = await answerQuestions(suspension.ask, read)
      result = await runtime.command({ kind: "answer", callId: suspension.callId, answers })
    } else if (suspension.reason === "approval") {
      console.log(suspension.preview)
      let decision: string
      do { decision = (await read("允许本次操作？[y/n] > ")).trim().toLowerCase() } while (!["y", "n"].includes(decision))
      result = await runtime.command({ kind: decision === "y" ? "approve" : "deny", callId: suspension.callId })
    } else if (suspension.reason === "budget") {
      const decision = (await read("已用完本任务的步数，继续？[y/n] > ")).trim().toLowerCase()
      result = await runtime.command({ kind: decision === "y" ? "continue" : "stop" })
    } else return failure(suspension.message, suspension.code)
  }
  return result
}

async function main() {
  const args = process.argv.slice(2)
  let workspaceRoot: string | undefined
  if (args[0] === "--workspace") {
    args.shift()
    const directory = args.shift()
    if (!directory?.trim() || directory === "--") throw new Error("--workspace 需要指定已存在的项目目录，例如 --workspace .")
    workspaceRoot = resolve(directory)
  }
  if (args[0] === "--") args.shift()
  const binding = chooseModel()
  const events = new EventBus()
  const workspace = workspaceRoot ? withWorkspaceEvents(new NodeWorkspaceFiles(workspaceRoot), "cli-workspace", events) : undefined
  const sessions = new MemorySessions(events)
  const storage = new MemoryStorage()
  const memory = new StoredMemory(storage, sessions.lock, events)
  const smith = new Smith({ currentModel: () => binding, events, sessions, memory: { store: memory } })
  const presets = openCliPresets(events)
  const plans = new PlanStore(storage, sessions.lock)
  const chats = new SessionManager(storage, sessions, { prompts: presets.system, resources: [memory, plans], events })
  const input = createInterface({ input: process.stdin, output: process.stdout, crlfDelay: Infinity })
  const lines = input[Symbol.asyncIterator]()
  const controller = new AbortController()
  const interrupt = () => { controller.abort(); input.close() }
  process.once("SIGINT", interrupt)
  input.on("SIGINT", interrupt)
  const endOfChat = Symbol("end of input")
  const read = async (prompt: string, supplied?: string): Promise<string> => {
    if (supplied === undefined) {
      if (process.stdin.isTTY) process.stdout.write(prompt)
      const line = await lines.next()
      if (line.done) throw endOfChat
      supplied = line.value
    }
    if (controller.signal.aborted) throw endOfChat
    return supplied
  }
  try {
    const selected = unwrap(await presets.system.getDefault())
    const systemPrompt = selected?.content ?? "你是 Smith CLI 助手。需要回顾历史、保存记忆、规划任务或使用用户快捷提示词时，先检索可用工具。"
    const session = unwrap(await chats.create({ systemPrompt }))
    const tools = unwrap(installTools(smith, plans, presets.user, workspace))
    const runtime = smith.open({ sessionId: session.id, systemPrompt, tools, abortSignal: controller.signal })
    events.subscribe(event => {
      if (event.type === "tool_progress" && event.sessionId === session.id) console.log(event.detail)
    })
    const commands = cliCommands(presets.system, presets.user, id => chats.applyPrompt(session.id, id), () => Object.keys(tools.tools).flatMap(name => smith.registry.describe(name) ?? []))
    const readAnswer = async (prompt: string) => {
      const answer = await read(prompt)
      if (answer.trim() === "/exit") throw endOfChat
      if (answer.trim() === "//exit") return answer.replace("//exit", "/exit")
      return answer
    }
    console.log("Smith · " + binding.model.modelId)
    if (workspaceRoot) console.log("工作区 " + workspaceRoot)
    if (process.stdin.isTTY) console.log("输入 /help 查看命令，/exit 结束对话。")
    let firstMessage: string | undefined = args.join(" ") || undefined
    while (!controller.signal.aborted) {
      const text = await read("你 > ", firstMessage)
      firstMessage = undefined
      if (!text.trim()) continue
      const resolved = await commands.dispatch(text)
      if (!resolved.ok) {
        if (!process.stdin.isTTY) throw new Error(resolved.msg)
        console.error(resolved.msg)
        continue
      }
      if (resolved.data.kind === "exit") break
      if (resolved.data.kind === "display") { console.log(resolved.data.text); continue }
      const reply = await runTurn(runtime, resolved.data.text, readAnswer)
      if (reply.ok) console.log(reply.data)
      else {
        if (!process.stdin.isTTY) throw new Error(reply.msg)
        console.error(reply.msg)
      }
    }
  } catch (error) {
    if (error !== endOfChat && !controller.signal.aborted) throw error
  } finally {
    input.close()
    smith.close()
    presets.close()
    process.removeListener("SIGINT", interrupt)
    if (controller.signal.aborted) process.exitCode = 130
  }
}

try { await main() }
catch (error) { console.error(describe(error)); process.exitCode ??= 1 }

// Windows can keep a console read pending until the next Enter, even after readline closes.
if (process.platform === "win32" && process.stdin.isTTY) {
  await Promise.all([process.stdout, process.stderr].map(stream =>
    new Promise<void>(resolve => stream.write("", () => resolve()))))
  process.exit(process.exitCode ?? 0)
}
