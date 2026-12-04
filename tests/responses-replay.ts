import assert from "node:assert/strict"
import test from "node:test"
import { OpenAIResponsesAdapter, success, type Message } from "../src/index.js"

const model = { providerId: "official", modelName: "fixture" }
const signal = new AbortController().signal
const request = { model, messages: [{ role: "user" as const, content: "start" }], tools: [] }
const baseUrl = "https://api.openai.com/v1"
const complete = (output: object[]) => ({ status: "completed", output })
const note = { type: "message", id: "msg_1", phase: "commentary", role: "assistant", status: "completed",
  content: [{ type: "output_text", text: "checking" }] }
const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "opaque", summary: [] }
const call = { type: "function_call", call_id: "call_1", name: "lookup", arguments: "{}", id: "fc_1" }

test("Responses replays interleaved items and uses Smith's accepted call IDs for paired tool outputs", async () => {
  const requests: Array<{ input: Record<string, unknown>[] }> = []
  const adapter = new OpenAIResponsesAdapter({ baseUrl, fetch: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return Response.json(complete(requests.length === 1 ? [
      note, reasoning, call, { ...note, id: "msg_2" }, { ...call, id: "fc_2", call_id: "call_2" }
    ] : [note]))
  } })
  const first = await adapter.generate(request, signal)
  assert.ok(first.ok, first.msg)
  const calls = first.data.calls!.map((tool, index) => ({ ...tool, id: "accepted-" + index }))
  const messages: Message[] = [...request.messages, { ...first.data, calls },
    ...calls.map(tool => ({ role: "tool" as const, callId: tool.id, result: success("done") }))]
  const second = await adapter.generate({ ...request, messages }, signal)
  assert.ok(second.ok, second.msg)
  const items = requests[1].input.slice(1)
  assert.deepEqual(items.map(item => item.type), ["message", "reasoning", "function_call", "message",
    "function_call", "function_call_output", "function_call_output"])
  assert.deepEqual(items.filter(item => item.call_id).map(item => item.call_id),
    ["accepted-0", "accepted-1", "accepted-0", "accepted-1"])
  for (const item of items.filter(item => item.type === "function_call_output")) {
    assert.deepEqual(JSON.parse(String(item.output)), { ok: true, code: 0, data: "done", msg: "" })
  }
  assert.equal(items[0].phase, "commentary")
  assert.deepEqual(items[1], reasoning)
  const changed = await adapter.generate({ ...request, model: { ...model, modelName: "other" }, messages }, signal)
  assert.ok(changed.ok)
  assert.ok(!JSON.stringify(requests[2]).includes(reasoning.encrypted_content))
})

test("Responses rejects failed, unclosed and malformed tool replies before yielding a call", async () => {
  const frame = (event: object) => "data: " + JSON.stringify(event) + "\n\n"
  const streams = [
    frame({ type: "response.output_item.done", item: call }) + "data: [DONE]\n\n",
    frame({ type: "response.completed", response: { status: "incomplete", output: [call] } }),
    frame({ type: "response.failed", response: { status: "failed", error: {
      code: "server_error", message: "sensitive-response" } } }),
    frame({ type: "error", code: "server_error", message: "sensitive-response" }),
    frame({ type: "response.completed", response: complete([{ ...call, arguments: "[" }]) })
  ]
  for (const body of streams) {
    const adapter = new OpenAIResponsesAdapter({ baseUrl, fetch: async () =>
      new Response(body, { headers: { "content-type": "text/event-stream" } }) })
    const result = await adapter.generate(request, signal)
    assert.equal(result.ok, false)
    assert.ok(!result.msg.includes("sensitive-response"))
  }
})
