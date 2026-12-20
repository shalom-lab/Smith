import { isMainThread, MessageChannel, type MessagePort, threadId, Worker, workerData } from "node:worker_threads"
import { z } from "zod"
import { bindWorkerAgent, WorkerAgentClient } from "../src/host/worker.js"
import { failure, success } from "../src/kernel/result.js"
import type { ModelBinding } from "../src/kernel/model/adapter.js"
import { Smith } from "../src/smith.js"
import { defineTool } from "../src/kernel/tools/definition.js"

if (isMainThread) {
  const { port1, port2 } = new MessageChannel()
  const worker = new Worker(new URL(import.meta.url), { workerData: { port: port2 }, transferList: [port2] })
  const client = new WorkerAgentClient(port1)
  worker.once("error", error => { console.error(error.message); client.close() })
  try {
    const report = await client.send(process.argv.slice(2).join(" ") || "你好 Smith")
    if (!report.ok || report.data.status !== "done") throw new Error(report.msg || "Worker 未完成")
    console.log(report.data.text)
  } finally {
    client.close()
    port1.close()
    await worker.terminate()
  }
} else {
  const port: MessagePort = workerData.port
  const model: ModelBinding = {
    model: { providerId: "demo", modelId: "offline" }, capabilities: { tools: true, vision: false },
    budget: { window: 16000, reserve: 500, monotonic: true, count: input => JSON.stringify(input).length },
    adapter: { async generate({ messages }) {
      const last = messages.at(-1)
      if (last?.role === "user") return success({ role: "assistant", content: "", calls: [
        { id: crypto.randomUUID(), name: "count_chars", args: { text: last.content } }
      ] })
      if (last?.role !== "tool") return failure("缺少统计结果")
      return last.result.ok ? success({ role: "assistant", content: "Worker " + threadId + " 统计的字符数为 " +
        last.result.data }) : last.result
    } }
  }
  const smith = new Smith({ currentModel: () => model })
  smith.registry.register(defineTool({ name: "count_chars", description: "统计 Unicode 码点数", readOnly: true,
    inputSchema: z.object({ text: z.string() }), execute: async ({ text }) => success(Array.from(text).length) }))
  const tools = smith.registry.access({ tools: { count_chars: "resident" } })
  if (!tools.ok) throw new Error(tools.msg)
  const agent = smith.open({ sessionId: "worker-demo", systemPrompt: "统计用户输入的字符数。", tools: tools.data })
  bindWorkerAgent(port, agent, smith.events)
}
