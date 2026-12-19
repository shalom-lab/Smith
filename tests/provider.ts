import { OpenAICompatibleAdapter } from "../src/adapters/openai/compatible.js"
import assert from "node:assert/strict"
import test from "node:test"
import { createServer } from "node:http"
import { once } from "node:events"
import { success } from "../src/kernel/result.js"
import type { ModelRequest } from "../src/kernel/model/adapter.js"

function check(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason)
}
const signal = new AbortController().signal
const request: ModelRequest = {
  model: { providerId: "fixture", modelName: "actual", temperature: 0, topP: 0.9, maxTokens: 128 },
  messages: [
    { role: "system", content: "工作" }, { role: "user", content: "查询" },
    { role: "assistant", content: "", calls: [{ id: "a", name: "read", args: { id: 1 } }] },
    { role: "tool", callId: "a", result: success("完成") }
  ], tools: [{ name: "read", description: "读取", inputSchema: { type: "object" } }]
}
const options = { baseUrl: "https://fixture.invalid/test/v1/", modelName: "fallback" }
const adapter = new OpenAICompatibleAdapter({ ...options, stream: false, getApiKey: async () => "fixture", async fetch(url, init) {
  check(String(url) === "https://fixture.invalid/test/v1/chat/completions" && init?.method === "POST", "API 地址或方法错误")
  check(new Headers(init.headers).get("Authorization") === "Bearer fixture" && init.signal === signal, "请求依赖未传递")
  const body = JSON.parse(String(init.body))
  check(body.model === "actual" && !body.stream && body.temperature === 0 && body.top_p === 0.9 &&
    body.max_completion_tokens === 128 && !("providerId" in body), "模型参数错误")
  check(body.tools[0].function.parameters.type === "object" && body.messages[2].tool_calls[0].function.arguments === '{"id":1}' &&
    body.messages[3].tool_call_id === "a" && JSON.parse(body.messages[3].content).data === "完成" && !("notifyType" in JSON.parse(body.messages[3].content)), "工具消息映射错误")
  return Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "答复" } }] })
} })
const chunks: string[] = []
const reply = await adapter.generate(request, signal, text => chunks.push(text))
check(reply.ok && reply.data.content === "答复" && chunks.join("") === "答复", "普通回复错误")

function frame(delta: unknown, reason: string | null = null) {
  return "data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: reason }] }) + "\r\n\r\n"
}
const stream = ": ping\r\n\r\n" + frame({ role: "assistant", content: "用" }) +
  frame({ tool_calls: [{ index: 1, id: "b", type: "function", function: { name: "read", arguments: "{}" } },
    { index: 0, id: "a", type: "function", function: { name: "wr", arguments: '{"v":' } }] }) +
  frame({ content: "具", tool_calls: [{ index: 0, function: { name: "ite", arguments: '"字"}' } }] }, "tool_calls") +
  "data: [DONE]\r\n\r\n"
const parts: string[] = []
const streaming = new OpenAICompatibleAdapter({ ...options, maxTokensField: "max_tokens", async fetch(_, init) {
  const body = JSON.parse(String(init?.body))
  check(body.stream && body.max_tokens === 128, "流请求参数错误")
  return new Response(new ReadableStream({ start(controller) {
    for (const byte of new TextEncoder().encode(stream)) controller.enqueue(Uint8Array.of(byte))
    controller.close()
  } }))
} })
const assembled = await streaming.generate(request, signal, text => parts.push(text))
check(assembled.ok && assembled.data.content === "用具" && parts.join("") === "用具", "流式文本错误")
check(assembled.data.calls?.map(c => c.name).join(",") === "write,read" &&
  JSON.stringify(assembled.data.calls[0].args) === '{"v":"字"}', "交错工具增量合并错误")
function stub(response: Response, stream = false) {
  return new OpenAICompatibleAdapter({ ...options, stream, async fetch() { return response } })
}
const invalid = (reason: string) => Response.json({ choices: [{ message: { role: "assistant", content: null,
  tool_calls: [{ id: "a", type: "function", function: { name: "bad", arguments: "{" } }] }, finish_reason: reason }] })
check(!(await stub(invalid("tool_calls")).generate(request, signal)).ok, "非法工具参数未被识别")
const short = await stub(invalid("length")).generate(request, signal)
check(short.ok && short.data.stopReason === "length" && !short.data.calls, "截断的工具仍可执行")
check(!(await stub(new Response(frame({ content: "一半" })), true).generate(request, signal)).ok, "流中断未识别")
const error = await stub(new Response("credential", { status: 401 })).generate(request, signal)
check(!error.ok && error.code === 401 && !error.msg.includes("credential"), "HTTP 错误应只暴露状态")
const canceled = new AbortController()
const aborted = new OpenAICompatibleAdapter({ ...options, stream: true, async fetch() {
  return new Response(new ReadableStream({ pull() { canceled.abort() } }))
} })
check(!(await aborted.generate(request, canceled.signal)).ok, "流式请求取消无效")
const timed = new OpenAICompatibleAdapter({ ...options, timeoutMs: 5, async fetch(_, init) {
  await new Promise(resolve => setTimeout(resolve, 15))
  init?.signal?.throwIfAborted()
  throw new Error("未限时")
} })
const expired = await timed.generate(request, signal)
check(!expired.ok && expired.msg.includes("超时"), "模型请求超时原因未保留")
for (const stop of ["abort", "timeout"]) {
  const controller = new AbortController()
  let credentialSignal: AbortSignal | undefined
  let requested = false
  const slowVault = new OpenAICompatibleAdapter({ ...options, timeoutMs: stop === "timeout" ? 15 : undefined,
    getApiKey(sig) { credentialSignal = sig; return new Promise<string>(() => {}) },
    async fetch() { requested = true; return new Response() }
  })
  const pending = slowVault.generate(request, controller.signal)
  let timer: ReturnType<typeof setTimeout> | undefined
  const guard = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("凭据等待未中断")), 3000) })
  if (stop === "abort") queueMicrotask(() => controller.abort())
  try {
    const stopped = await Promise.race([pending, guard])
    check(!stopped.ok && stopped.msg.includes(stop === "timeout" ? "超时" : "取消") &&
      credentialSignal?.aborted && !requested, "凭据等待应响应取消和超时")
  } finally { clearTimeout(timer) }
}
const denied = new OpenAICompatibleAdapter({ ...options, getApiKey() { throw new Error("private detail") } })
const unreadable = await denied.generate(request, signal)
check(!unreadable.ok && !unreadable.msg.includes("private detail"), "凭据异常泄露至上游")
async function transportFailure(cause: unknown) {
  const failing = new OpenAICompatibleAdapter({ ...options, getApiKey: () => "private-token", async fetch() {
    throw new TypeError("private request Authorization: Bearer private-token", { cause })
  } })
  return failing.generate(request, signal)
}
const mixed = new AggregateError([
  { code: "UND_ERR_CONNECT_TIMEOUT", message: "private request" },
  new Error("fixture", { cause: { code: "ENETUNREACH" } }),
  { code: "private-code" }
], "private details")
const connection = await transportFailure(mixed)
check(!connection.ok && connection.msg.includes("UND_ERR_CONNECT_TIMEOUT") && connection.msg.includes("ENETUNREACH") &&
  !connection.msg.includes("private"), "连接诊断须列出底层故障且只包含已知错误代码")
for (const code of ["ENOTFOUND", "ECONNREFUSED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
  const cause = new Error("wrapped", { cause: { code } })
  const diagnosed = await transportFailure(cause)
  check(!diagnosed.ok && diagnosed.msg.includes(code) && !diagnosed.msg.includes("private"), "网络故障未分类：" + code)
}
const cyclic: { cause?: unknown } = {}
cyclic.cause = cyclic
const generic = await transportFailure(cyclic)
check(!generic.ok && generic.msg.includes("网络") && !generic.msg.includes("private"), "未知传输错误需要安全提示")
console.log("通过：兼容模型协议、文本与工具增量、截断、异常和取消。")

test("native HTTP transport reads the provider's JSON response to a streaming request", { timeout: 5000 }, async () => {
  let requestedStream: unknown
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    requestedStream = JSON.parse(body).stream
    res.setHeader("content-type", "application/json; charset=utf-8")
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "整条回复" }, finish_reason: "stop" }] }))
  })
  server.listen(0, "127.0.0.1")
  try {
    await once(server, "listening")
    const address = server.address()
    assert.ok(address && typeof address !== "string")
    const adapter = new OpenAICompatibleAdapter({ baseUrl: "http://127.0.0.1:" + address.port, timeoutMs: 3000 })
    const deltas: string[] = []
    const result = await adapter.generate(request, signal, value => deltas.push(value))
    assert.ok(result.ok, result.msg)
    assert.equal(requestedStream, true)
    assert.equal(result.data.content, "整条回复")
    assert.deepEqual(deltas, ["整条回复"])
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test("cancel settles an uncooperative transport and discards its late response", { timeout: 3000 }, async () => {
  let start!: () => void
  let release!: (res: Response) => void
  let discard!: () => void
  const began = new Promise<void>(resolve => { start = resolve })
  const discarded = new Promise<void>(resolve => { discard = resolve })
  const network = new Promise<Response>(resolve => { release = resolve })
  const ctrl = new AbortController()
  const adapter = new OpenAICompatibleAdapter({ ...options, fetch() { start(); return network } })
  const reply = adapter.generate(request, ctrl.signal)
  await began
  ctrl.abort()
  assert.match((await reply).msg, /取消/)
  release(new Response(new ReadableStream({ cancel: discard })))
  await discarded
})

test("cancel releases a stalled JSON response body before it completes", { timeout: 3000 }, async () => {
  let start!: () => void
  const began = new Promise<void>(resolve => { start = resolve })
  let discarded = false
  const ctrl = new AbortController()
  const body = new ReadableStream<Uint8Array>({ pull() { start() }, cancel() { discarded = true } }, { highWaterMark: 0 })
  const pending = stub(new Response(body)).generate(request, ctrl.signal)
  await began
  ctrl.abort()
  assert.match((await pending).msg, /取消/)
  assert.equal(discarded, true)
})

test("chat tool context replays reasoning only to the originating model and connection", async () => {
  let sent: { messages: { reasoning_content?: string; tool_call_id?: string }[] }
  const adapter = new OpenAICompatibleAdapter({ ...options, stream: false, async fetch(_, init) {
    sent = JSON.parse(String(init?.body))
    return Response.json({ choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null,
      reasoning_content: "private state", tool_calls: [{ id: "t", type: "function", function: { name: "read", arguments: "{}" } }] } }] })
  } })
  const reply = await adapter.generate(request, signal)
  check(reply.ok && reply.data.content === "" && reply.data.continuation, "Private reasoning lost or displayed")
  const messages = [reply.data, { role: "tool" as const, callId: "t", result: success("ok") }]
  await adapter.generate({ ...request, messages }, signal)
  check(sent!.messages[0].reasoning_content === "private state" && sent!.messages[1].tool_call_id === "t", "Broken tool continuation")
  for (const model of [{ ...request.model!, providerId: "other" }, { ...request.model!, modelName: "other" }]) {
    await adapter.generate({ ...request, model, messages }, signal)
    check(!("reasoning_content" in sent!.messages[0]), "Private state crossed a route boundary")
  }
  await adapter.generate({ ...request, messages, tools: [] }, signal)
  check(!("reasoning_content" in sent!.messages[0]), "Text-only request included private reasoning")
})

test("malformed UTF-8 cannot silently change the response or streamed tool arguments", async () => {
  for (const stream of [false, true]) {
    const text = stream ? frame({ tool_calls: [{ index: 0, id: "a", function: {
      name: "read", arguments: JSON.stringify({ path: "~" }) } }] }, "tool_calls") + "data: [DONE]\n\n"
      : JSON.stringify({ choices: [{ finish_reason: "stop", message: { role: "assistant", content: "~" } }] })
    const bytes = new TextEncoder().encode(text)
    bytes[bytes.indexOf(126)] = 255
    const model = new OpenAICompatibleAdapter({ ...options, stream,
      fetch: async () => new Response(bytes, { headers: { "Content-Type": stream ? "text/event-stream" : "application/json" } }) })
    const result = await model.generate(request, signal)
    assert.equal(result.ok, false)
    assert.match(result.msg, /UTF-8/)
  }
})
