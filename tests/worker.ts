import { isMainThread, MessageChannel, type MessagePort, Worker, workerData } from "node:worker_threads"
import { bindWorkerAgent, WorkerAgentClient } from "../src/host/worker.js"
import { failure, success } from "../src/kernel/result.js"
import type { AgentEvent, AgentStandardEvent } from "../src/kernel/events.js"
import type { ModelBinding } from "../src/kernel/model/adapter.js"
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
        const reply = await sibling.send("other")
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
  const runtime = smith.open({ sessionId: "same-id", systemPrompt: "测试" })
  bindWorkerAgent(port, runtime, smith.events)
} else {
  const { port1: port, port2: peer } = new MessageChannel()
  const client = new WorkerAgentClient(port)
  const done = { status: "done", text: "back online" }
  const replies = new Map<string, unknown>([
    ["bad-result", { ok: true, data: done }], ["missing-outcome", success(undefined)],
    ["bad-question", success({ status: "suspended", suspension: { reason: "question", callId: "q", ask: { questions: [] } } })],
    ["bad-approval", success({ status: "suspended", suspension: { reason: "approval", callId: "a" } })],
    ["failure", failure("still waiting", 409)]
  ])
  peer.on("message", message => {
    if (message.type !== "smith/command") return
    const result = replies.get(message.command.text) ?? success(done)
    peer.postMessage({ type: "smith/reply", id: message.id, result })
  })
  try {
    const invalid = await Promise.all(["bad-result", "missing-outcome", "bad-question", "bad-approval"].map(text => client.send(text)))
    check(invalid.every(result => !result.ok && result.data === null), "Worker 的损坏回复进入了成功路径")
    check((await client.send("failure")).code === 409, "Worker 业务错误码丢失")
    const healthy = await client.send("valid")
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
    check((await controller.send("A")).data?.status === "suspended", "missing question")
    check((await local.sessions.commit("disconnect", { enqueue: [{ id: "b", taskId: null, text: "B", createdAt: Date.now() }] })).ok, "queue failed")
    await disconnect()
    const reopened = local.open({ sessionId: "disconnect", systemPrompt: "" })
    check((await reopened.state()).data?.status === "suspended", "disconnect lost question")
    check((await local.sessions.inputQueue.list("disconnect")).data?.[0]?.text === "B", "disconnect consumed queued input")
    check(!(await controller.send("C")).ok && !(await controller.command({ kind: "stop" })).ok, "closed controller reused")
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
    second.port.postMessage({ type: "smith/command", id: "invalid", command: { action: "send", text: "count", allowNetwork: true } })
    check(await invalid, "Worker 接受了修改权限的运行命令")
    const ask = await first.client.send("ask")
    check(ask.ok && ask.data.status === "suspended" && ask.data.suspension.reason === "question", "Worker 未向宿主返回待答问题")
    const answer = { kind: "answer" as const, callId: ask.data.suspension.callId, answers: [{ questionId: "name", text: "小林" }] }
    check(!(await second.client.command(answer)).ok, "另一 Worker 复用了待答问题")
    const isolated = await second.client.send("count")
    check(isolated.ok && isolated.data.status === "done" && isolated.data.text === "1", "Worker 上下文发生串话")
    const resumed = await first.client.command(answer)
    check(resumed.ok && resumed.data.status === "done" && resumed.data.text.includes("小林"), "Worker 未恢复执行")
    check((await first.client.send("privacy")).ok && observed.length > 0 && observed.every(e => e.sessionId === "same-id"),
      "同一 Worker 总线上的其他会话事件穿过了端口")
    const waiting = first.client.send("wait")
    await started
    check((await first.client.command({ kind: "stop" })).ok && (await waiting).data?.status === "stopped", "运行中无法派发停止命令")
    check((await first.client.send("next")).ok, "取消污染下一次运行")
    started = new Promise<void>(resolve => { began = resolve })
    const interrupted = first.client.send("wait")
    await started
    await first.worker.terminate()
    check(!(await interrupted).ok && !(await first.client.send("after crash")).ok, "线程退出后请求未结算")
  } finally { await Promise.all([first.close(), second.close()]) }
  console.log("通过：真实 Worker 会话隔离、事件转发、等待恢复、取消和意外退出。")
}
