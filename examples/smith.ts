import process from "node:process"
import { createInterface } from "node:readline"
import { z } from "zod"
import { describe, failure, success, type Result } from "../src/core/result.js"
import type { LLMAdapter, ModelBinding, Reply } from "../src/model/adapter.js"
import { OpenAICompatibleAdapter } from "../src/model/openai-compatible.js"
import { Smith } from "../src/smith.js"
import type { AgentRuntime } from "../src/runtime/agent.js"
import { validateAnswers, type Answer, type Ask } from "../src/tools/questions.js"
import { STALE_APPROVAL, type Grant } from "../src/tools/registry.js"
import { EventBus } from "../src/core/events.js"
import { ChatSessionManager } from "../src/session/manager.js"
import { MemorySessions } from "../src/session/store.js"
import { MemoryStorage } from "../src/storage/storage.js"
import { cliCommands } from "./cli-commands.js"
import { openCliPresets } from "./cli-presets.js"

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.msg)
  return result.data
}

const metric = z.enum(["characters", "lines"])
const statsSchema = z.object({ text: z.string(), metric })
const noteSchema = z.object({ note: z.string().min(1) })

function installTools(smith: Smith) {
  const notes: string[] = []
  unwrap(smith.registry.register("text_stats", "统计文本的 Unicode 码点数或行数", statsSchema,
    async ({ text, metric }) => success(metric === "characters"
      ? `字符数（Unicode 码点）：${Array.from(text).length}`
      : `行数：${text ? text.split(/\r\n|\n|\r/).length : 0}`)))
  unwrap(smith.registry.registerGuarded("append_note", "把统计结果保存为本次 CLI 运行的内存笔记", noteSchema, {
    async prepare({ note }) {
      return success({ preview: "将以下内容存入本次运行的笔记本：" + note, preconditionToken: String(notes.length) })
    },
    async executeApproved({ note }, expected) {
      if (String(notes.length) !== expected) return failure("笔记本已更新", STALE_APPROVAL)
      notes.push(note)
      return success("已写入本次运行的笔记本，第 " + notes.length + " 条。")
    }
  }))
  return new Map<string, Grant>([["text_stats", "resident"], ["append_note", { visibility: "resident", permission: "ask" }]])
}

/** A deterministic adapter drives the same public tool and approval paths as a remote model. */
const offlineAdapter: LLMAdapter = {
  async generate({ messages }, signal) {
    signal.throwIfAborted()
    const call = (name: string, args: object): Result<Reply> => success({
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
          ? call("append_note", { note: last.result.data }) : failure(last.result.msg || "统计失败")
      case "append_note": {
        const note = noteSchema.safeParse(invoked.args)
        if (!note.success) return failure("缺少统计结果")
        const saved = last.result.ok ? String(last.result.data) : last.result.msg
        return success({ role: "assistant", content: note.data.note + "。 " + saved })
      }
      default: return failure("离线演示遇到未知工具调用")
    }
  }
}

function chooseModel(): ModelBinding {
  const mode = process.env.SMITH_MODEL_MODE ?? "offline"
  // This demo budgets one unit per serialized UTF-8 byte. Hosts can inject the model's tokenizer.
  const budget: ModelBinding["budget"] = { window: 16000, reserve: 1024, monotonic: true,
    count: request => new TextEncoder().encode(JSON.stringify(request)).length }
  if (mode === "offline") return { model: { providerId: "local", modelName: "offline-text-stats" },
    adapter: offlineAdapter, supportsTools: true, budget }
  if (mode !== "openai-compatible") throw new Error("SMITH_MODEL_MODE 仅支持 offline 或 openai-compatible")
  const modelName = process.env.SMITH_MODEL_NAME?.trim()
  const baseUrl = process.env.SMITH_BASE_URL?.trim()
  if (!modelName || !baseUrl) throw new Error("远程模式需要设置 SMITH_MODEL_NAME 与 SMITH_BASE_URL")
  if (new URL(baseUrl).hostname === "api.openai.com" && !process.env.SMITH_API_KEY?.trim()) {
    throw new Error("请在项目根目录 .env 的 SMITH_API_KEY 中填写 OpenAI API Key。")
  }
  return { model: { providerId: "openai-compatible", modelName, maxTokens: 1024 },
    adapter: new OpenAICompatibleAdapter({ baseUrl, getApiKey: () => process.env.SMITH_API_KEY }),
    supportsTools: true, budget }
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
  let result = await runtime.run(text)
  while (result.ok) {
    const outcome = result.data
    if (outcome.status === "done") return success(outcome.text)
    if (outcome.status === "waiting_user_reply") {
      const answers = await answerQuestions(outcome.pending, read)
      result = await runtime.resume(outcome.pending.callId, answers)
    } else {
      console.log(outcome.pending.preview)
      let decision: string
      do { decision = (await read("允许本次操作？[y/n] > ")).trim().toLowerCase() } while (!["y", "n"].includes(decision))
      const id = outcome.pending.approvalId
      result = await (decision === "y" ? runtime.approve(id) : runtime.deny(id))
    }
  }
  return result
}

async function main() {
  const binding = chooseModel()
  const events = new EventBus()
  const sessions = new MemorySessions(events)
  const smith = new Smith({ currentModel: () => binding, events, sessions })
  const presets = openCliPresets(events)
  const chats = new ChatSessionManager(new MemoryStorage(), sessions, presets.system)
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
    const systemPrompt = selected?.content ?? "你是 Smith CLI 助手。可以调用文本统计工具并把结果写入本次运行的笔记。"
    const session = unwrap(await chats.create({ systemPrompt }))
    const runtime = smith.open({ sessionId: session.id, systemPrompt,
      grants: installTools(smith), abortSignal: controller.signal })
    const commands = cliCommands(presets.system, presets.user, id => chats.applyPrompt(session.id, id), () => runtime.listTools())
    const readAnswer = async (prompt: string) => {
      const answer = await read(prompt)
      if (answer.trim() === "/exit") throw endOfChat
      if (answer.trim() === "//exit") return answer.replace("//exit", "/exit")
      return answer
    }
    console.log("Smith · " + binding.model.modelName)
    if (process.stdin.isTTY) console.log("输入 /help 查看命令，/exit 结束对话。")
    let firstMessage: string | undefined = process.argv.slice(2).join(" ") || undefined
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
