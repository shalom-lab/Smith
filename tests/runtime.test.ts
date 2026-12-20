import test from "node:test"
import assert from "node:assert/strict"
import { z } from "zod"
import { type ToolDefinition, failure, success, STOPPED_CALL, UNKNOWN_OUTCOME, type TaskCheckpoint } from "../src/index.js"
import { call, calls, gate, harness, must, say, tick } from "./fixtures/runtime.js"

const echo: ToolDefinition<{ text: string }> = {
  name: "echo", description: "回显", readOnly: true, inputSchema: z.object({ text: z.string() }),
  execute: async ({ text }) => success(text)
}

async function snapshot(h: ReturnType<typeof harness>) {
  const read = must(await h.sessions.read("s1"))
  assert.ok(read)
  return read
}

test("一条消息开始任务，模型回复后任务结束、会话回到空闲", async () => {
  const h = harness({ steps: [() => say("你好")] })
  const runtime = h.open()
  const outcome = must(await runtime.send("嗨"))
  assert.deepEqual(outcome, { status: "done", text: "你好" })
  assert.deepEqual(must(await runtime.state()), { status: "idle" })
  const record = await snapshot(h)
  assert.deepEqual(record.snapshot.conversation.messages.map(m => m.role), ["user", "assistant"])
  assert.equal(record.queue.length, 0)
  assert.ok(h.seen.some(event => event.type === "task_started"))
  assert.ok(h.seen.some(event => event.type === "done"))
})

test("开头连续的只读调用并行执行，结果按模型给出的顺序写入", async () => {
  const started: string[] = []
  const both = gate()
  const slow: ToolDefinition<{ id: string }> = {
    name: "slow", description: "慢", readOnly: true, inputSchema: z.object({ id: z.string() }),
    async execute({ id }) {
      started.push(id)
      if (started.length === 2) both.open()
      await both.opened
      return success(id)
    }
  }
  const h = harness({ tools: [slow], steps: [() => calls(["slow", { id: "a" }], ["slow", { id: "b" }]), () => say("完成")] })
  must(await h.open().send("开始"))
  const tools = (await snapshot(h)).snapshot.conversation.messages.filter(m => m.role === "tool")
  assert.deepEqual(tools.map(m => m.role === "tool" && m.result.data), ["a", "b"])
})

test("有副作用的调用执行前记账，执行后写入结果", async () => {
  let seenStarted: boolean | undefined
  const h = harness({ steps: [() => call("write", { text: "x" }), () => say("写好了")] })
  const write: ToolDefinition = {
    name: "write", description: "写入", idempotent: true, inputSchema: z.object({ text: z.string() }),
    async execute() {
      const task = must(await h.sessions.read("s1"))!.snapshot.task
      seenStarted = task?.pending[0]?.started
      return success("ok")
    }
  }
  must(h.registry.register(write))
  const runtime = h.open({ tools: must(h.registry.access({ tools: { write: "resident" } })) })
  assert.equal(must(await runtime.send("写")).status, "done")
  assert.equal(seenStarted, true)
})

test("运行中发来的消息作为插话并入当前任务，打断正在进行的生成", async () => {
  const generating = gate()
  const h = harness({
    steps: [
      (_request, signal) => new Promise((_resolve, reject) => {
        generating.open()
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      }),
      request => {
        assert.ok(JSON.stringify(request.messages).includes("顺便看看天气"))
        return say("已经结合补充回答")
      }
    ]
  })
  const runtime = h.open()
  const first = runtime.send("帮我查日程")
  await generating.opened
  const steer = runtime.send("顺便看看天气")
  assert.deepEqual(must(await first), { status: "done", text: "已经结合补充回答" })
  assert.equal(must(await steer).status, "done")
  const record = await snapshot(h)
  const users = record.snapshot.conversation.messages.filter(m => m.role === "user")
  assert.equal(users.length, 2)
  assert.equal(users[1].role === "user" && users[1].steer, true)
  assert.equal(must(record.snapshot.task === null ? success(true) : failure("仍有任务")), true)
  assert.equal(record.snapshot.conversation.messages.filter(m => m.role === "assistant").length, 1)
})

test("停止本进程正在执行的任务：保留已生成的文字，退回没被取走的插话", async () => {
  const generating = gate()
  const h = harness({
    steps: [(_request, signal, onText) => new Promise((_resolve, reject) => {
      onText?.("写到一半")
      generating.open()
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    })]
  })
  const runtime = h.open()
  const running = runtime.send("写一篇文章")
  await generating.opened
  const stopped = must(await runtime.command({ kind: "stop" }))
  assert.equal(stopped.status, "stopped")
  assert.equal(must(await running).status, "stopped")
  const record = await snapshot(h)
  assert.equal(record.snapshot.task, null)
  const last = record.snapshot.conversation.messages.at(-1)
  assert.equal(last?.role === "assistant" && last.stopReason, "stopped")
  assert.equal(last?.role === "assistant" && last.content, "写到一半")
})

test("停止时没开始的调用记为已停止，执行中的副作用调用在宽限期后记为结果未知", async () => {
  const entered = gate()
  const hang: ToolDefinition = {
    name: "hang", description: "卡住", inputSchema: z.object({}),
    checkOutcome: async () => success({ status: "unknown" }),
    execute: async () => { entered.open(); return new Promise(() => {}) }
  }
  const h = harness({ tools: [hang, echo], steps: [() => calls(["hang", {}], ["echo", { text: "later" }])] })
  const runtime = h.open()
  const running = runtime.send("开始")
  await entered.opened
  const stopped = runtime.command({ kind: "stop" })
  assert.equal(must(await stopped).status, "stopped")
  await running
  const record = await snapshot(h)
  const results = record.snapshot.conversation.messages.filter(m => m.role === "tool").map(m => m.role === "tool" && m.result.code)
  assert.deepEqual(results, [UNKNOWN_OUTCOME, STOPPED_CALL])
  assert.equal(record.snapshot.unverified.length, 1)
  assert.equal(record.snapshot.unverified[0].call.name, "hang")
})

test("步数预算用完时挂起，continue 追加步数后继续同一任务", async () => {
  const h = harness({ tools: [echo], maxSteps: 1, steps: [() => call("echo", { text: "1" }), () => say("完成")] })
  const runtime = h.open()
  const outcome = must(await runtime.send("开始"))
  assert.deepEqual(outcome, { status: "suspended", suspension: { reason: "budget" } })
  const state = must(await runtime.state())
  assert.equal(state.status, "suspended")
  assert.deepEqual(must(await runtime.command({ kind: "continue", extraSteps: 2 })), { status: "done", text: "完成" })
})

test("模型出错时挂起，retry 用同一任务重新请求", async () => {
  const h = harness({ steps: [() => failure("服务暂时不可用", 503), () => say("恢复了")] })
  const runtime = h.open()
  const outcome = must(await runtime.send("开始"))
  assert.equal(outcome.status === "suspended" && outcome.suspension.reason, "error")
  assert.equal(outcome.status === "suspended" && outcome.suspension.reason === "error" && outcome.suspension.code, 503)
  assert.deepEqual(must(await runtime.command({ kind: "retry" })), { status: "done", text: "恢复了" })
})

test("ask_user 挂起等回答，answer 写入结果后任务继续", async () => {
  const h = harness({
    steps: [
      () => call("ask_user", { questions: [{ id: "city", kind: "text", prompt: "哪个城市？" }] }, "q1"),
      request => {
        assert.ok(JSON.stringify(request.messages.at(-1)).includes("上海"))
        return say("上海晴")
      }
    ]
  })
  const runtime = h.open()
  const outcome = must(await runtime.send("天气"))
  assert.equal(outcome.status === "suspended" && outcome.suspension.reason, "question")
  const wrong = await runtime.command({ kind: "answer", callId: "other", answers: [] })
  assert.equal(wrong.ok, false)
  const reopened = h.open()
  assert.deepEqual(must(await reopened.command({ kind: "answer", callId: "q1", answers: [{ questionId: "city", text: "上海" }] })),
    { status: "done", text: "上海晴" })
})

test("挂起时发来的消息就是用户的回应：问题记为未回答，消息并入任务继续", async () => {
  const h = harness({
    steps: [
      () => call("ask_user", { questions: [{ id: "c", kind: "text", prompt: "？" }] }, "q1"),
      request => {
        const text = JSON.stringify(request.messages)
        assert.ok(text.includes("用户没有回答"))
        assert.ok(text.includes("算了，换个话题"))
        return say("好的")
      }
    ]
  })
  const runtime = h.open()
  must(await runtime.send("问我"))
  assert.deepEqual(must(await runtime.send("算了，换个话题")), { status: "done", text: "好的" })
})

function saveWithPreview(writes: string[]): ToolDefinition<{ text: string }> {
  let state = 0
  return {
    name: "save", description: "保存", inputSchema: z.object({ text: z.string() }), revision: "test.save/1",
    async prepare({ text }) { return success({ preview: "保存 " + text, preconditionToken: String(state) }) },
    async executeApproved({ text }, token) {
      if (token !== String(state)) return failure("状态已变化", 409)
      state++
      writes.push(text)
      return success("saved")
    },
    async checkOutcome({ text }) {
      return success(writes.includes(text) ? { status: "completed", result: success("saved") } : { status: "not_completed" })
    }
  }
}

test("询问权限的调用先预览并挂起，批准后用预览的 token 提交", async () => {
  const writes: string[] = []
  const h = harness({
    tools: [saveWithPreview(writes)], grants: { tools: { save: { visibility: "resident", permission: "ask" } } },
    steps: [() => call("save", { text: "a" }, "c1"), () => say("已保存")]
  })
  const runtime = h.open()
  const outcome = must(await runtime.send("保存 a"))
  assert.equal(outcome.status === "suspended" && outcome.suspension.reason, "approval")
  assert.equal(outcome.status === "suspended" && outcome.suspension.reason === "approval" && outcome.suspension.preview, "保存 a")
  assert.deepEqual(writes, [])
  assert.deepEqual(must(await runtime.command({ kind: "approve", callId: "c1" })), { status: "done", text: "已保存" })
  assert.deepEqual(writes, ["a"])
})

test("拒绝审批写入失败结果，相同调用在本任务内直接拒绝", async () => {
  const writes: string[] = []
  const h = harness({
    tools: [saveWithPreview(writes)], grants: { tools: { save: { visibility: "resident", permission: "ask" } } },
    steps: [
      () => call("save", { text: "a" }, "c1"),
      () => call("save", { text: "a" }, "c2"),
      request => {
        assert.ok(JSON.stringify(request.messages.at(-1)).includes("已经拒绝过"))
        return say("不保存了")
      }
    ]
  })
  const runtime = h.open()
  must(await runtime.send("保存"))
  assert.deepEqual(must(await runtime.command({ kind: "deny", callId: "c1", reason: "不要" })), { status: "done", text: "不保存了" })
  assert.deepEqual(writes, [])
})

test("不再询问：批准时记住规则，之后相同工具直接提交，撤销后恢复询问", async () => {
  const writes: string[] = []
  const h = harness({
    tools: [saveWithPreview(writes)], grants: { tools: { save: { visibility: "resident", permission: "ask" } } },
    steps: [() => call("save", { text: "a" }, "c1"), () => say("1"), () => call("save", { text: "b" }, "c2"), () => say("2"),
      () => call("save", { text: "c" }, "c3")]
  })
  const runtime = h.open()
  must(await runtime.send("一"))
  must(await runtime.command({ kind: "approve", callId: "c1", remember: true }))
  assert.equal(must(await runtime.listApprovalRules()).length, 1)
  assert.equal(must(await runtime.send("二")).status, "done")
  assert.deepEqual(writes, ["a", "b"])
  must(await runtime.revokeApprovalRule({ tool: "save" }))
  const third = must(await runtime.send("三"))
  assert.equal(third.status === "suspended" && third.suspension.reason, "approval")
})

test("预览之后状态变化时自动重新预览，不会提交过期的审批", async () => {
  const writes: string[] = []
  const tool = saveWithPreview(writes)
  const h = harness({
    tools: [tool], grants: { tools: { save: { visibility: "resident", permission: "ask" } } },
    steps: [() => call("save", { text: "a" }, "c1")]
  })
  const runtime = h.open()
  must(await runtime.send("保存"))
  writes.push("外部写入")
  // Committing an outside change through the tool's own state makes the preview stale.
  if (!tool.executeApproved) throw new Error("缺少 executeApproved")
  must(await tool.executeApproved({ text: "外部" }, "0", { signal: new AbortController().signal, operationId: "x",
    task: { sessionId: "s1", taskId: "t" }, allowNetwork: false, reportProgress() {} }))
  const again = must(await runtime.command({ kind: "approve", callId: "c1", remember: true }))
  assert.equal(again.status === "suspended" && again.suspension.reason, "approval")
  assert.deepEqual(must(await runtime.listApprovalRules()), [])
  assert.ok(!writes.includes("a"))
})

test("崩溃后无人持锁的运行中任务显示为失联，resume 收尾已开始的调用并继续", async () => {
  const h = harness({ tools: [echo], steps: [() => say("接着完成")] })
  const runtime = h.open()
  must(await h.sessions.replace("s1", {
    conversation: { prompt: "测试助手", messages: [
      { id: "u", role: "user", content: "写入" },
      { id: "a", role: "assistant", content: "", calls: [{ id: "w1", name: "write", args: {} }] }
    ], offset: 0 },
    task: { taskId: "t1", steps: 1, stepLimit: 8, expanded: [], denied: [], suspension: null,
      pending: [{ call: { id: "w1", name: "write", args: {} }, operationId: "op1", started: true }] } satisfies TaskCheckpoint,
    unverified: [], approvalRules: []
  }))
  assert.deepEqual(must(await runtime.state()), { status: "stalled", taskId: "t1" })
  const rejected = await runtime.send("你好？")
  assert.equal(rejected.ok, false)
  assert.deepEqual(must(await runtime.command({ kind: "resume" })), { status: "done", text: "接着完成" })
  const record = await snapshot(h)
  assert.equal(record.snapshot.unverified[0]?.operationId, "op1")
  const result = record.snapshot.conversation.messages.find(m => m.role === "tool")
  assert.equal(result?.role === "tool" && result.result.code, UNKNOWN_OUTCOME)
})

test("待核实的操作可以核实并改写历史里的结果", async () => {
  const writes = ["a"]
  const h = harness({ tools: [saveWithPreview(writes)] })
  const runtime = h.open()
  must(await h.sessions.replace("s1", {
    conversation: { prompt: "测试助手", messages: [
      { id: "u", role: "user", content: "保存" },
      { id: "a", role: "assistant", content: "", calls: [{ id: "c1", name: "save", args: { text: "a" } }] },
      { id: "r", role: "tool", callId: "c1", result: failure("结果未知", UNKNOWN_OUTCOME) },
      { id: "z", role: "assistant", content: "不确定是否保存" }
    ], offset: 0 },
    task: null, approvalRules: [],
    unverified: [{ operationId: "op1", taskId: "t1", call: { id: "c1", name: "save", args: { text: "a" } }, historyIndex: 2 }]
  }))
  const outcome = must(await runtime.checkOperation("op1"))
  assert.equal(outcome.status, "completed")
  const record = await snapshot(h)
  assert.equal(record.snapshot.unverified.length, 0)
  const rewritten = record.snapshot.conversation.messages[2]
  assert.equal(rewritten.id, "r")
  assert.equal(rewritten.role === "tool" && rewritten.result.ok, true)
})

test("retryOperation 用原来的 operationId 重新执行结果未知的操作", async () => {
  const seen: string[] = []
  const flaky: ToolDefinition = {
    name: "flaky", description: "重试", inputSchema: z.object({}),
    checkOutcome: async () => success({ status: "unknown" }),
    execute: async (_args, { operationId }) => { seen.push(operationId); return success("done") }
  }
  const h = harness({ tools: [flaky], steps: [() => say("重试完成")] })
  const runtime = h.open()
  must(await h.sessions.replace("s1", {
    conversation: { prompt: "测试助手", messages: [{ id: "u", role: "user", content: "执行" }], offset: 0 },
    task: null, approvalRules: [],
    unverified: [{ operationId: "op1", taskId: "t1", call: { id: "c1", name: "flaky", args: {} }, historyIndex: 0 }]
  }))
  assert.deepEqual(must(await runtime.command({ kind: "retryOperation", operationId: "op1" })), { status: "done", text: "重试完成" })
  assert.deepEqual(seen, ["op1"])
  assert.equal((await snapshot(h)).snapshot.unverified.length, 0)
})

test("另一个运行时打开同一会话时，停止请求在下一步开始前生效", async () => {
  const proceed = gate()
  const entered = gate()
  const wait: ToolDefinition = {
    name: "wait", description: "等待", readOnly: true, inputSchema: z.object({}),
    execute: async () => { entered.open(); await proceed.opened; return success("ok") }
  }
  const h = harness({ tools: [wait], steps: [() => call("wait")] })
  const first = h.open()
  const running = first.send("开始")
  await entered.opened
  const other = h.open()
  const stopping = other.command({ kind: "stop" })
  await tick(10)
  proceed.open()
  assert.equal(must(await running).status, "stopped")
  assert.equal(must(await stopping).status, "stopped")
  assert.equal((await snapshot(h)).snapshot.task, null)
})

test("超过近期窗口的历史分页保存，上下文仍能读到更早的消息", async () => {
  const steps = Array.from({ length: 20 }, (_, index) => () => say("回复" + index))
  const h = harness({ steps })
  const runtime = h.open()
  for (let index = 0; index < 20; index++) must(await runtime.send("消息" + index))
  const record = await snapshot(h)
  assert.ok(record.snapshot.conversation.offset > 0)
  assert.equal(record.snapshot.conversation.offset + record.snapshot.conversation.messages.length, 40)
  const page = must(await h.sessions.readHistory("s1", record.snapshot.conversation.offset, 100))
  assert.equal(page.offset, 0)
  assert.equal(page.messages[0].role === "user" && page.messages[0].content, "消息0")
  const lastRequest = h.model.requests.at(-1)
  assert.ok(JSON.stringify(lastRequest?.messages).includes("消息0"))
})

test("模型选择与任务绑定的模型不一致时拒绝并入插话", async () => {
  const generating = gate()
  const h = harness({
    steps: [(_request, signal) => new Promise((resolve, reject) => {
      generating.open()
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      setTimeout(() => resolve(say("完成")), 50)
    })]
  })
  const runtime = h.open()
  const running = runtime.send("开始", { providerId: "test", modelId: "test" })
  await generating.opened
  const other = await runtime.send("插话", { providerId: "other", modelId: "m" })
  assert.equal(other.ok, false)
  assert.equal(must(await running).status, "done")
})

test("批准只读调用后超时，不会产生待核实写入或免审规则", async () => {
  const read: ToolDefinition = {
    name: "slow_read", description: "慢查询", readOnly: true, timeoutMs: 10, inputSchema: z.object({}),
    execute: () => new Promise<never>(() => {})
  }
  const h = harness({
    tools: [read], grants: { tools: { slow_read: { visibility: "resident", permission: "ask" } } },
    steps: [() => call("slow_read", {}, "r1"), () => say("超时")]
  })
  const runtime = h.open()
  assert.equal(must(await runtime.send("查询")).status, "suspended")
  assert.equal(must(await runtime.command({ kind: "approve", callId: "r1", remember: true })).status, "done")
  const { snapshot: saved } = await snapshot(h)
  assert.deepEqual(saved.unverified, [])
  assert.deepEqual(saved.approvalRules, [])
  assert.ok(saved.conversation.messages.some(m => m.role === "tool" && m.result.code === 408))
})

test("只读工具的免审选择只在成功执行后生效", async () => {
  const h = harness({
    tools: [echo], grants: { tools: { echo: { visibility: "resident", permission: "ask" } } },
    steps: [() => call("echo", { text: "a" }, "r1"), () => call("echo", { text: "b" }, "r2"), () => say("完成")]
  })
  const runtime = h.open()
  assert.equal(must(await runtime.send("查询")).status, "suspended")
  assert.equal(must(await runtime.command({ kind: "approve", callId: "r1", remember: true })).status, "done")
  assert.equal(must(await runtime.listApprovalRules()).length, 1)
  assert.deepEqual((await snapshot(h)).snapshot.unverified, [])
})
