import { isMainThread, MessageChannel, type MessagePort, Worker, workerData } from "node:worker_threads"
import { bindWorkerAgent, WorkerAgentClient } from "../src/host/worker.js"
import { failure, success } from "../src/core/result.js"
import type { AgentEvent, AgentStandardEvent } from "../src/core/events.js"
import type { ModelBinding } from "../src/model/adapter.js"
import { Smith } from "../src/smith.js"

function check(condition: unknown, why: string): asserts condition { if (!condition) throw new Error(why) }
if (!isMainThread) {
  const port: MessagePort = workerData.port
  const model: ModelBinding = {
    model: { providerId: "fixture", modelId: "worker" }, capabilities: { tools: true, vision: false },
    budget: { window: 16000, reserve: 500, count: input => JSON.stringify(input).length },
    adapter: { async generate({ messages }, signal, textDelta) {
      const last = messages.at(-1)
      if (last?.role === "user" && last.content === "privacy") {
        const sibling = smith.open({ sessionId: "foreign", systemPrompt: "独立会话" })
        const reply = await sibling.run("other")
        if (!reply.ok) return reply
      }
      if (last?.role === "user" && last.content === "wait") {
        textDelta?.("started")
        await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))
        return failure("canceled")
      }
      if (last?.role === "user" && last.content === "ask") return success({ role: "assistant", content: "", calls: [
        { id: "one", name: "ask_user", args: { questions: [{ id: "name", kind: "text", prompt: "姓名？" }] } }
      ] })
      return success({ role: "assistant", content: last?.role === "tool"
        ? JSON.stringify(last.result.data) : String(messages.filter(m => m.role === "user").length) })
    } }
  }
  const smith: Smith = new Smith({ currentModel: () => model })
  const runtime = smith.open({ sessionId: "same-id", systemPrompt: "测试", allowNetwork: false, allowDelete: false })
  bindWorkerAgent(port, runtime, smith.events)
} else {
  const { port1: port, port2: peer } = new MessageChannel()
  const client = new WorkerAgentClient(port)
  const done = { status: "done", text: "back online" }
  const replies = new Map<string, unknown>([
    ["bad-result", { ok: true, data: done }], ["missing-outcome", success(undefined)],
    ["bad-question", success({ status: "waiting_user_reply", pending: { callId: "q", questions: [] } })],
    ["bad-approval", success({ status: "waiting_approval", pending: { approvalId: "a" } })],
    ["failure", failure("still waiting", 409)]
  ])
  peer.on("message", message => {
    if (message.type !== "smith/command") return
    const result = replies.get(message.command.input) ?? success(done)
    peer.postMessage({ type: "smith/reply", id: message.id, result })
  })
  try {
    const invalid = await Promise.all(["bad-result", "missing-outcome", "bad-question", "bad-approval"].map(text => client.run(text)))
    check(invalid.every(result => !result.ok && result.data === null), "Worker 的损坏回复进入了成功路径")
    check(!(await client.stop()).ok, "stop 错误接受了 run 的成功结果")
    check((await client.run("failure")).code === 409, "Worker 业务错误码丢失")
    const healthy = await client.run("valid")
    check(healthy.ok && healthy.data.status === "done" && healthy.data.text === done.text, "损坏回复影响了后续命令")
  } finally { client.close(); port.close(); peer.close() }

  function start(onEvent?: (event: AgentEvent, standard: AgentStandardEvent) => void) {
    const { port1, port2 } = new MessageChannel()
    const worker = new Worker(new URL(import.meta.url), { workerData: { port: port2 }, transferList: [port2] })
    const client = new WorkerAgentClient(port1, onEvent)
    worker.once("error", () => client.close())
    return { client, worker, port: port1, async close() { client.close(); port1.close(); await worker.terminate() } }
  }
  // Disconnecting a worker must not decide a pending question or start the next input.
  const local = new Smith({ currentModel: () => ({
    model: { providerId: "fixture", modelId: "local" }, capabilities: { tools: true, vision: false },
    budget: { window: 16000, reserve: 500, count: () => 1 },
    adapter: { async generate() {
      return success({ role: "assistant", content: "", calls: [{ id: "pending", name: "ask_user",
        args: { questions: [{ id: "q", kind: "text", prompt: "Name?" }] } }] })
    } }
  }) })
  const controller = local.open({ sessionId: "disconnect", systemPrompt: "" })
  const channel = new MessageChannel()
  const disconnect = bindWorkerAgent(channel.port1, controller)
  try {
    check((await controller.run("A")).data?.status === "waiting_user_reply", "missing question")
    check((await controller.inputQueue.add("B")).ok, "queue failed")
    await disconnect()
    const reopened = local.open({ sessionId: "disconnect", systemPrompt: "" })
    check((await local.sessions.load("disconnect")).data?.pending?.callId === "pending", "disconnect lost question")
    check((await reopened.inputQueue.list()).data?.[0]?.text === "B", "disconnect consumed queued input")
    check(!(await controller.inputQueue.drain()).ok && !(await controller.stop()).ok, "closed controller reused")
  } finally { channel.port1.close(); channel.port2.close() }

  let began!: () => void
  let started = new Promise<void>(resolve => { began = resolve })
  const observed: AgentStandardEvent[] = []
  const first = start((_event, standard) => {
    observed.push(standard)
    if (standard.phase === "model_delta" && standard.content === "started") began()
  })
  const second = start(async () => { throw new Error("observer failed") })
  try {
    const invalid = new Promise<boolean>(resolve => {
      second.port.once("message", message => resolve(message.type === "smith/reply" && message.id === "invalid" && !message.result.ok))
    })
    second.port.postMessage({ type: "smith/command", id: "invalid", command: { action: "run", input: "count", allowNetwork: true } })
    check(await invalid, "Worker 接受了修改权限的运行命令")
    const ask = await first.client.run("ask")
    check(ask.ok && ask.data.status === "waiting_user_reply", "Worker 未向宿主返回待答问题")
    const pending = ask.data.pending
    const answers = [{ questionId: "name", text: "小林" }]
    check(!(await second.client.resume(pending.callId, answers)).ok, "另一 Worker 复用了待答问题")
    const isolated = await second.client.run("count")
    check(isolated.ok && isolated.data.status === "done" && isolated.data.text === "1", "Worker 上下文发生串话")
    const resumed = await first.client.resume(pending.callId, answers)
    check(resumed.ok && resumed.data.status === "done" && resumed.data.text.includes("小林"), "Worker 未恢复执行")
    check((await first.client.run("privacy")).ok && observed.length > 0 && observed.every(e => e.sessionId === "same-id"),
      "同一 Worker 总线上的其他会话事件穿过了端口")
    const waiting = first.client.run("wait")
    await started
    check((await first.client.stop()).ok && !(await waiting).ok, "运行中无法派发停止命令")
    check((await first.client.run("next")).ok, "取消污染下一次运行")
    started = new Promise<void>(resolve => { began = resolve })
    const interrupted = first.client.run("wait")
    await started
    await first.worker.terminate()
    check(!(await interrupted).ok && !(await first.client.run("after crash")).ok, "线程退出后请求未结算")
  } finally { await Promise.all([first.close(), second.close()]) }
  console.log("通过：真实 Worker 会话隔离、事件转发、等待恢复、取消和意外退出。")
}
