import test from "node:test"
import assert from "node:assert/strict"
import { OpenAICompatibleAdapter, OpenAIResponsesAdapter, Smith, type TokenUsage } from "../src/index.js"
import { currentTestModel } from "./fixtures/binding.js"

for (const protocol of ["chat", "responses"]) {
  for (const stream of [true, false]) {
    test(protocol + " reports provider tokens through the host event, stream=" + stream, async () => {
      const options = { baseUrl: "https://fixture.invalid/v1", stream, includeStreamUsage: true,
        async fetch(_url: RequestInfo | URL, init?: RequestInit) {
          const request = JSON.parse(String(init?.body))
          const expected = { input_tokens: 12, output_tokens: 0 }
          const message = { role: "assistant", content: "ok" }
          const terminal = { status: "completed", usage: expected, output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }
          ] }
          const usage = { prompt_tokens: 12, completion_tokens: 0 }
          if (protocol === "chat") assert.deepEqual(request.stream_options, stream ? { include_usage: true } : undefined)
          if (!stream) return Response.json(protocol === "responses" ? terminal :
            { choices: [{ message, finish_reason: "stop" }], usage })
          const frames = protocol === "responses" ? [{ type: "response.completed", response: terminal }] :
            [{ choices: [{ delta: message, finish_reason: "stop" }], usage: null }, { choices: [], usage }]
          return new Response(frames.map(f => "data: " + JSON.stringify(f) + "\n\n").join("") + "data: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } })
        } }
      const adapter = protocol === "chat" ? new OpenAICompatibleAdapter(options) : new OpenAIResponsesAdapter(options)
      const smith = new Smith(currentTestModel(adapter))
      const reports: (TokenUsage | undefined)[] = []
      smith.events.subscribe((event, standard) => {
        if (event.type === "model_end") reports.push(event.usage, standard.usage)
      })
      const result = await smith.open({ sessionId: "usage", systemPrompt: "" }).send("hi")
      assert.deepEqual(result.data, { status: "done", text: "ok" }, result.msg)
      assert.deepEqual(reports, Array(2).fill({ inputTokens: 12, outputTokens: 0 }))
    })
  }
}

test("missing or invalid counts leave usage unknown on an otherwise valid completion", async () => {
  for (const usage of [undefined, null, { prompt_tokens: -1, completion_tokens: 2 }]) {
    const adapter = new OpenAICompatibleAdapter({ baseUrl: "https://fixture.invalid/v1", modelName: "model",
      async fetch() { return Response.json({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage }) } })
    const reply = await adapter.generate({ messages: [], tools: [] }, new AbortController().signal)
    assert.ok(reply.ok, reply.msg)
    assert.equal(reply.data.usage, undefined)
  }
})
