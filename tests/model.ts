import { buildContext } from "../src/kernel/model/context.js"
import type { Message, ModelBinding, ToolSpec } from "../src/kernel/model/adapter.js"
import { success } from "../src/kernel/result.js"
import { budgetBinding } from "./fixtures/binding.js"

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

const tools: ToolSpec[] = [{ name: "read", description: "读取文件", inputSchema: {} }]
const history: Message[] = [
  { role: "user", content: "检查项目" },
  { role: "assistant", content: "", calls: [{ id: "first", name: "read", args: {} }] },
  { role: "tool", callId: "first", result: success("旧内容") },
  { role: "assistant", content: "", calls: [
    { id: "a", name: "read", args: {} }, { id: "b", name: "read", args: {} }
  ] },
  { role: "tool", callId: "b", result: success("B 文件") },
  { role: "tool", callId: "a", result: success("A 文件") }
]
const model: ModelBinding = {
  model: { providerId: "p", modelId: "test", maxTokens: 1 },
  adapter: { async generate() { return success({ role: "assistant", content: "ok" }) } },
  capabilities: { tools: true, vision: false },
  budget: { window: 7, reserve: 1, count: request => request.messages.length + request.tools.length }
}
const compact = buildContext("system", history, tools, model)
assert(compact.ok, "应裁剪旧的工具批次")
assert(compact.data.messages.length === 5 && compact.data.messages[1] === history[0], "当前用户输入须保留")
assert(compact.data.messages.slice(-3).every((msg, i) => msg === history[i + 3]), "同批工具调用和结果须一起保留")
assert(compact.data.model === model.model, "模型参数必须与计数器共用本次选择")

const smaller = { ...model, budget: { ...model.budget, window: 6 } }
assert(!buildContext("system", history, tools, smaller).ok, "最近一次工具批次放不下时不可静默截断")

const textOnly = buildContext("system", history, tools, { ...model, capabilities: { tools: false, vision: false } })
assert(textOnly.ok && textOnly.data.tools.length === 0, "纯聊天模型应隐藏工具定义")
assert(textOnly.data.messages.every(m => m.role !== "tool" && !(m.role === "assistant" && m.calls)),
  "纯聊天模型不应收到工具协议字段")
assert(JSON.stringify(textOnly.data.messages).includes("A 文件") && history[5].role === "tool", "切换后保留工具数据和正式历史")
assert(!buildContext("system", history, tools, budgetBinding({ ...model.budget, count: () => -1 })).ok, "非法 token 计数应可诊断")
const followup: Message = { role: "user", content: "只读取", steer: true }
const withSteering = buildContext("system", [...history, followup], tools, { ...model, budget: { ...model.budget, window: 8 } })
assert(withSteering.ok && withSteering.data.messages.includes(history[0]) &&
  withSteering.data.messages.includes(followup), "收紧预算时仍须同时保留初始任务及其补充要求")
console.log("通过：按模型绑定构造请求、保留用户输入、按工具批次裁剪和纯文本模型降级。")
