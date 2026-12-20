import assert from "node:assert/strict"
import test from "node:test"
import { z } from "zod"
import {
  defineTool,
  createOpenAIAdapter, createSummarizingContextBuilder, buildContext, SessionManager, MemoryStorage, MemorySessions, OpenAICompatibleAdapter,
  OpenAIResponsesAdapter, resolveOpenAIProtocol, Smith, success, type Message, type ModelBinding
} from "../src/index.js"

const model = { providerId: "fixture", modelId: "reasoner" }
const signal = new AbortController().signal
const baseUrl = "https://api.openai.com/v1/"
const message = (text: string) => ({ type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text, annotations: [] }] })
const encrypted = "fixture-opaque-reasoning-state"
const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: encrypted }
const fn = { type: "function_call", call_id: "call_1", name: "echo", arguments: '{"text":"hello"}', status: "completed" }
const completed = (output: object[]) => ({ id: "resp_1", object: "response", status: "completed", output })
const binding = (adapter: ModelBinding["adapter"]): ModelBinding => ({ adapter, model, capabilities: { tools: true, vision: false },
  budget: { window: 64000, reserve: 500, count: req => JSON.stringify(req).length } })

test("official, custom and explicitly overridden providers choose their own wire protocol", () => {
  assert.ok(createOpenAIAdapter({ baseUrl }) instanceof OpenAIResponsesAdapter)
  assert.ok(createOpenAIAdapter({ baseUrl }, "chat-completions") instanceof OpenAICompatibleAdapter)
  for (const address of ["https://proxy.example/v1", "https://api.openai.com.proxy.example/v1", "https://api.openai.com:444/v1"])
    assert.equal(resolveOpenAIProtocol(address), "chat-completions")
  assert.equal(resolveOpenAIProtocol("https://proxy.example/v1", "responses"), "responses")
})

test("a real Smith turn replays encrypted reasoning and tool outputs with no server-side conversation", async () => {
  const requests: Record<string, any>[] = []
  const adapter = createOpenAIAdapter({ baseUrl, fetch: async (url, init) => {
    assert.equal(String(url), baseUrl + "responses")
    assert.equal(init?.redirect, "error")
    assert.equal(init?.credentials, "omit")
    const body = JSON.parse(String(init?.body))
    requests.push(body)
    return Response.json(completed(requests.length === 1 ? [reasoning, fn] : [message("finished")]))
  } })
  const sessions = new MemorySessions()
  const smith = new Smith({ sessions, currentModel: () => binding(adapter) })
  let executions = 0
  const tool = smith.registry.register(defineTool({ name: "echo", description: "Echo text", readOnly: true,
    inputSchema: z.object({ text: z.string().optional() }), async execute({ text }) {
      executions++
      return success(text)
    } }))
  assert.ok(tool.ok)
  const access = smith.registry.access({ tools: { echo: "resident" } })
  assert.ok(access.ok)
  const open = () => smith.open({ sessionId: "chat", systemPrompt: "Use tools.", tools: access.data })
  const result = await open().send("begin")
  assert.ok(result.ok, result.msg)
  assert.deepEqual(result.data, { status: "done", text: "finished" })
  assert.equal(executions, 1)
  assert.equal(requests.length, 2)
  const [first, second] = requests
  assert.equal(first.store, false)
  assert.ok(first.include.includes("reasoning.encrypted_content"))
  assert.ok(first.tools.some((t: any) => t.name === "echo" && t.type === "function" && t.strict === false))
  const output = second.input.find((item: any) => item.type === "function_call_output")
  assert.equal(output.call_id, fn.call_id)
  assert.equal(JSON.parse(output.output).data, "hello")
  assert.ok(second.input.some((item: any) => item.type === "reasoning" && item.encrypted_content === encrypted))
  assert.equal(second.previous_response_id, undefined)
  const transcript = await new SessionManager(new MemoryStorage(), sessions).getHistory("chat")
  assert.ok(transcript.ok, transcript.msg)
  assert.ok(!JSON.stringify(transcript.data).includes(encrypted))
  const resumed = await open().send("continue")
  assert.ok(resumed.ok, resumed.msg)
  assert.ok(requests[2].input.some((item: any) => item.role === "user" && item.content === "begin"))
})

test("private continuation stays out of text-only projections, other models and host summaries", async () => {
  const current = binding(createOpenAIAdapter({ baseUrl }))
  const scope = current.adapter.continuationScope!(model)
  const history: Message[] = [
    { role: "user", content: "old" }, { role: "assistant", content: "", calls: [{ id: "call", name: "echo", args: {} }],
      continuation: { scope, data: encrypted } }, { role: "tool", callId: "call", result: success("visible") },
    { role: "assistant", content: "old reply" }, { role: "user", content: "next" }
  ]
  for (const selection of [{ ...current, capabilities: { tools: false, vision: false } }, { ...current, model: { ...model, providerId: "other" } }]) {
    const request = buildContext("", history, [], selection)
    assert.ok(request.ok)
    assert.ok(!JSON.stringify(request.data).includes(encrypted))
    assert.ok(JSON.stringify(request.data).includes("visible"))
  }
  let summaries = 0
  const build = createSummarizingContextBuilder(async (rows) => {
    summaries++
    assert.ok(!JSON.stringify(rows).includes(encrypted))
    return success("short")
  })
  assert.ok((await build("", history, [], { ...current, budget: { window: 4, reserve: 1, count: r => r.messages.length } }, signal)).ok)
  assert.equal(summaries, 1)
})

test("error diagnostics retain status, endpoint and recognized fields without echoing raw provider data", async () => {
  for (const [payload, included, absent] of [
    [{ error: { code: "unsupported_parameter", param: "tools[1].parameters", message: "private-prompt" } },
      ["unsupported_parameter", "tools[1].parameters"], ["private-prompt"]],
    [{ error: { code: "private-token", type: "invalid_request_error", param: "private_api_key", message: "private-prompt" } },
      ["invalid_request_error"], ["private-token", "private_api_key", "private-prompt"]],
    [{ error: { message: "private-prompt is not a chat model" } }, ["接口不兼容"], ["private-prompt"]]
  ] as const) {
    const adapter = createOpenAIAdapter({ baseUrl, fetch: async () => Response.json(payload, { status: 400 }) })
    const result = await adapter.generate({ model, messages: [{ role: "user", content: "hi" }], tools: [] }, signal)
    assert.equal(result.code, 400)
    for (const value of ["/responses", ...included]) assert.ok(result.msg.includes(value), result.msg)
    for (const value of absent) assert.ok(!result.msg.includes(value), result.msg)
  }
})

test("Responses SSE handles fragmented UTF-8, final output and incomplete tool calls", async () => {
  const frame = (record: object) => "data: " + JSON.stringify(record) + "\r\n\r\n"
  const bytes = new TextEncoder().encode(frame({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0,
    content_index: 0, delta: "你好" }) + frame({ type: "response.completed", response: completed([message("你好")]) }))
  const response = new Response(new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
    controller.close()
  } }), { headers: { "content-type": "text/event-stream" } })
  const request = { model, messages: [{ role: "user" as const, content: "hi" }], tools: [] }
  const adapter = createOpenAIAdapter({ baseUrl, fetch: async () => response })
  const deltas: string[] = []
  const result = await adapter.generate(request, signal, text => deltas.push(text))
  assert.ok(result.ok, result.msg)
  assert.equal(result.data.content, "你好")
  assert.equal(deltas.join(""), "你好")
  const incomplete = createOpenAIAdapter({ baseUrl, fetch: async () => Response.json({ status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" }, output: [{ ...fn, arguments: "{" }] }) })
  const short = await incomplete.generate(request, signal)
  assert.ok(short.ok)
  assert.equal(short.data.stopReason, "length")
  assert.equal(short.data.calls, undefined)
  const partialStream = frame({ type: "response.output_text.delta", delta: "已经收到的半句" })
    + frame({ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" },
      output: [message("已经"), { ...fn, arguments: "{" }] } })
  const partial = createOpenAIAdapter({ baseUrl, fetch: async () => new Response(partialStream,
    { headers: { "content-type": "text/event-stream" } }) })
  const received: string[] = []
  const final = await partial.generate(request, signal, text => received.push(text))
  assert.ok(final.ok, final.msg)
  assert.deepEqual([received.join(""), final.data.content, final.data.stopReason, final.data.calls],
    ["已经收到的半句", "已经收到的半句", "length", undefined])
})
