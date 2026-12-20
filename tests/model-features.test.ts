import assert from "node:assert/strict"
import test from "node:test"
import { MessageChannel } from "node:worker_threads"
import {
  createOpenAIAdapter, MemoryLock, MemoryStorage, OPENAI_PROTOCOLS, ProviderManager, Smith, StoredSessions,
  success, testModel, type ModelBinding, type ModelCapabilities, type ModelRequest, type OpenAIProtocol,
  type ResponseFormat, type Result
} from "../src/index.js"
import { bindWorkerAgent, WorkerAgentClient } from "../src/host/worker.js"

const signal = new AbortController().signal
const baseUrl = "https://example.org/v1"
const model = { providerId: "local", modelId: "translation" }
const url = "https://example.org/screenshot.png"
const inline = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
const images = [{ url, detail: "low" }, { url: inline }] as const
const capabilities: ModelCapabilities = { tools: false, vision: true, structuredOutput: true, reasoning: true }
const budget = { window: 100000, reserve: 500, count: (request: ModelRequest) => JSON.stringify(request).length }
const responseFormat = {
  type: "json_schema", name: "translation", schema: {
    type: "object", additionalProperties: false, required: ["lines"],
    properties: { lines: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } } }
  }
} satisfies ResponseFormat
const translated = { lines: ["你好"] }
const text = JSON.stringify(translated)
const request: ModelRequest = {
  model: { ...model, reasoningEffort: "high", responseFormat },
  messages: [{ role: "user", content: "Translate", images }], tools: []
}

function good<T>(result: Result<T>) { assert.ok(result.ok, result.msg); return result.data }
function rejected(result: Result<unknown>, kind: string) {
  assert.equal(result.ok, false)
  assert.equal(result.errorKind, kind, result.msg)
}
function payload(protocol: OpenAIProtocol, content: string, mode?: "length" | "refusal") {
  if (protocol === "chat-completions") return { choices: [{ finish_reason: mode === "length" ? "length" : "stop",
    message: { role: "assistant", ...(mode === "refusal" ? { refusal: content } : { content }) } }] }
  return { status: mode === "length" ? "incomplete" : "completed", incomplete_details: { reason: "max_output_tokens" },
    output: [{ type: "message", role: "assistant",
      content: [mode === "refusal" ? { type: "refusal", refusal: content } : { type: "output_text", text: content }] }] }
}

for (const protocol of OPENAI_PROTOCOLS) {
  const chat = protocol === "chat-completions"
  test(protocol + " maps ordered images, reasoning and strict output, isolating the credential await", async () => {
    let serialized = ""
    const adapter = createOpenAIAdapter({ baseUrl, capabilities, stream: false, fetch: async (_, init) => {
      serialized = String(init?.body)
      return Response.json(payload(protocol, text))
    } }, protocol)
    const events: string[] = []
    const first = { url, detail: "low" as const }
    const mutable = { ...request, messages: [{ role: "user" as const, content: "Translate", images: [first, { url: inline }] }] }
    const running = adapter.generate(mutable, signal, part => events.push(part))
    first.url = "https://changed.invalid/"
    const result = good(await running)
    assert.equal(result.content, text)
    assert.deepEqual(result.structured, translated)
    assert.deepEqual(events, [])
    const body = JSON.parse(serialized)
    const format = { name: responseFormat.name, schema: responseFormat.schema, strict: true }
    if (chat) {
      assert.deepEqual(body.messages[0].content, [
        { type: "text", text: "Translate" }, { type: "image_url", image_url: images[0] },
        { type: "image_url", image_url: { url: inline, detail: "auto" } }
      ])
      assert.equal(body.reasoning_effort, "high")
      assert.deepEqual(body.response_format, { type: "json_schema", json_schema: format })
      assert.equal(body.reasoning, undefined)
    } else {
      assert.deepEqual(body.input[0].content, [
        { type: "input_text", text: "Translate" }, { type: "input_image", image_url: url, detail: "low" },
        { type: "input_image", image_url: inline, detail: "auto" }
      ])
      assert.deepEqual(body.reasoning, { effort: "high" })
      assert.deepEqual(body.text.format, { type: "json_schema", ...format })
      assert.equal(body.response_format, undefined)
    }
  })

  test(protocol + " refuses malformed, nonconforming, refused and truncated JSON without leaking text", async () => {
    for (const [content, mode] of [
      ["{private"], ["[]"], ["null"], ["{}"], ['{"lines":[]}'], ['{"lines":[""]}'], ['{"lines":[1]}'],
      ['{"lines":["ok"],"extra":true}'], [text, "refusal"], [text, "length"]
    ] as const) {
      const adapter = createOpenAIAdapter({ baseUrl, fetch: async () => Response.json(payload(protocol, content, mode)) }, protocol)
      const events: string[] = []
      const result = await adapter.generate(request, signal, part => events.push(part))
      rejected(result, "invalid_response")
      assert.doesNotMatch(result.msg, /private|你好/)
      assert.deepEqual(events, [])
    }
  })

  test(protocol + " streams JSON objects privately until the terminal frame validates", async () => {
    for (const content of [text, "[1]", "{"]) {
      const frames = chat ? [
        { choices: [{ delta: { role: "assistant", content } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] }
      ] : [
        { type: "response.output_text.delta", delta: content },
        { type: "response.completed", response: payload(protocol, content) }
      ]
      let serialized = ""
      const adapter = createOpenAIAdapter({ baseUrl, fetch: async (_, init) => {
        serialized = String(init?.body)
        return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join(""),
          { headers: { "Content-Type": "text/event-stream" } })
      } }, protocol)
      const events: string[] = []
      const result = await adapter.generate({ ...request, model: { ...model, responseFormat: { type: "json_object" } } },
        signal, part => events.push(part))
      const body = JSON.parse(serialized)
      assert.deepEqual(chat ? body.response_format : body.text.format, { type: "json_object" })
      assert.equal(body.stream, true)
      assert.equal(body.reasoning_effort ?? body.reasoning, undefined)
      assert.deepEqual(events, [])
      if (content === text) assert.deepEqual(good(result).structured, translated)
      else rejected(result, "invalid_response")
    }
  })

  test(protocol + " fails closed before reading credentials for unsupported features or unsafe image references", async () => {
    let calls = 0
    const adapter = createOpenAIAdapter({ baseUrl, capabilities: { tools: true, vision: false },
      getApiKey: () => { calls++; return "unused" }, fetch: async () => { calls++; throw Error() } }, protocol)
    for (const item of [
      { ...request, model }, { messages: [], tools: [], model: { ...model, reasoningEffort: "low" as const } },
      { messages: [], tools: [], model: { ...model, responseFormat } }
    ]) rejected(await adapter.generate(item, signal), "invalid_request")
    const direct = createOpenAIAdapter({ baseUrl, fetch: async () => { calls++; throw Error() } }, protocol)
    for (const invalid of ["file:///tmp/1.png", "http://insecure.invalid/", "https://name:secret@invalid/",
      "data:text/html;base64,AAAA", "data:image/png;base64,A", "data:image/svg+xml;base64,AAAA"]) {
      rejected(await direct.generate({ model, messages: [{ role: "user", content: "", images: [{ url: invalid }] }], tools: [] }, signal), "invalid_request")
    }
    const invalidFields = [{ type: "string", default: "filled" }, { type: "string", enum: [] },
      { type: "integer", multipleOf: 0 }, { type: "string", minLength: "1" }, { type: "string", pattern: 3 }]
    for (const schema of [...invalidFields.map(lines => ({ ...responseFormat.schema, properties: { lines } })), { type: "array" }, { ...responseFormat.schema, anyOf: [] },
      { ...responseFormat.schema, required: [] }, { ...responseFormat.schema, additionalProperties: true }]) {
      rejected(await direct.generate({ ...request, model: { ...model, responseFormat: { ...responseFormat, schema } } }, signal), "invalid_request")
    }
    rejected(await direct.generate(request, AbortSignal.abort()), "cancelled")
    assert.equal(calls, 0)
  })
}

test("provider capabilities are persisted once, constrain binding, and keep business schemas out of probes", async () => {
  const storage = new MemoryStorage()
  let calls = 0
  const providers = new ProviderManager(storage, async () => { calls++; return success("unused") }, async () => success(undefined))
  const config = { id: model.providerId, name: "Local", baseUrl, credentialRef: "key" }
  for (const invalid of [
    { inputModalities: ["image"], vision: false }, { outputModalities: ["text", "text"] }, { inputModalities: [] },
    { outputModalities: ["unknown"] }
  ]) rejected(await providers.save({ ...config, models: [{ id: model.modelId, capabilities: invalid as Partial<ModelCapabilities> }] }, signal), "configuration")
  rejected(await providers.save({ ...config, models: [{ id: model.modelId, reasoningEffort: "high" }] }, signal), "configuration")
  good(await providers.importExisting({ ...config, models: [
    { id: model.modelId, reasoningEffort: "low", capabilities: {
      inputModalities: ["text", "image"], outputModalities: ["text"], reasoning: true, structuredOutput: true
    } }, { id: "basic" }, { id: "audio", capabilities: { outputModalities: ["audio"] } }
  ] }))
  const create = () => ({ budget, adapter: { async generate(input: ModelRequest) {
    assert.equal(input.model?.responseFormat, undefined)
    return success({ role: "assistant" as const, content: "OK" })
  } } })
  rejected(await providers.bind({ ...model, modelId: "basic" }, create, signal, { responseFormat }), "invalid_request")
  rejected(await providers.bind({ ...model, modelId: "audio" }, create, signal), "invalid_request")
  assert.equal(calls, 0)
  const binding = good(await providers.bind(model, create, signal))
  assert.equal(binding.capabilities.vision, true)
  assert.equal(binding.model.reasoningEffort, "low")
  const override = good(await providers.bind(model, create, signal, { reasoningEffort: "high", responseFormat }))
  assert.equal(override.model.reasoningEffort, "high")
  assert.deepEqual(override.model.responseFormat, responseFormat)
  good(await testModel(override, signal))
  assert.equal(good(await providers.get(model.providerId))?.models[0].reasoningEffort, "low")
})

function fixture() {
  const db = new MemoryStorage(), lock = new MemoryLock()
  const sessions = () => new StoredSessions(db, undefined, lock)
  const requests: ModelRequest[] = []
  const binding: ModelBinding = { model, capabilities, routeKey: "A", budget,
    adapter: { async generate(input) {
      requests.push(input)
      return success({ role: "assistant", content: "ok" })
    } } }
  const open = (current = binding) => new Smith({ currentModel: () => current, sessions: sessions() })
    .open({ sessionId: "s", systemPrompt: "" })
  return { requests, sessions, open, binding }
}

test("unsupported input never reaches a model, history, preview or queue", async () => {
  const { requests, sessions, open, binding } = fixture()
  const agent = open({ ...binding, capabilities: { tools: false, vision: false } })
  const draft = { text: "", images }
  rejected(await agent.send(draft), "invalid_request")
  rejected(await agent.context.previewUsage(draft), "invalid_request")
  rejected(await agent.enqueue(["also rejected", draft]), "invalid_request")
  assert.equal((await agent.send({ text: "oops", images: [] })).ok, false)
  assert.equal(good(await sessions().read("s")), null)
  assert.deepEqual(good(await sessions().inputQueue.list("s")), [])
  assert.equal(requests.length, 0)
})

test("image-only drafts, mutable inputs, stored queue replay and text-only history projection", async () => {
  const { requests, sessions, open, binding } = fixture()
  const agent = open()
  const draft = { text: "", images: [{ url, detail: undefined }] }
  const preview = good(await agent.context.previewUsage(draft))
  assert.ok(preview.used > good(await agent.context.previewUsage()).used)
  assert.equal(requests.length, 0)
  const sending = agent.send(draft)
  draft.images[0].url = "https://changed.invalid/"
  good(await sending)
  assert.deepEqual(requests[0].messages.at(-1), { role: "user", content: "", images: [{ url }] })
  good(await agent.enqueue([{ text: "", images }]))
  const other = open({ ...binding, routeKey: "B" })
  assert.equal((await other.drain()).code, 409)
  assert.equal(requests.length, 1)
  const restored = open()
  const [entry] = good(await sessions().inputQueue.list("s"))
  assert.deepEqual(entry.images, images)
  good(await sessions().inputQueue.edit("s", entry.id, "translation"))
  good(await sessions().inputQueue.edit("s", entry.id, ""))
  assert.deepEqual(good(await sessions().inputQueue.list("s"))[0].images, images)
  good(await sessions().inputQueue.edit("s", entry.id, "translation"))
  good(await restored.drain())
  assert.deepEqual(requests.at(-1)?.messages.at(-1), { role: "user", content: "translation", images })
  const plain = open({ ...binding, capabilities: { tools: false, vision: false } })
  good(await plain.send("next"))
  const projected = JSON.stringify(requests.at(-1)?.messages)
  assert.doesNotMatch(projected, /screenshot|base64/)
  assert.match(projected, /省略/)
  const stored = good(await sessions().read("s"))!
  assert.equal(stored.snapshot.conversation.messages.filter(row => row.role === "user" && row.images).length, 2)
})

test("queued images are snapshotted and can steer a running task without losing the original input", async () => {
  const { requests, open, sessions, binding } = fixture()
  let start!: () => void, finish!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const blocker = new Promise<void>(resolve => { finish = resolve })
  const agent = open({ ...binding, adapter: { async generate(input) {
    requests.push(input)
    if (requests.length === 1) { start(); await blocker }
    return success({ role: "assistant", content: "ok" })
  } } })
  const running = agent.send("first")
  await started
  try {
    const draft = { text: "", images: [{ url }] }
    const adding = agent.enqueue([draft, "next"])
    draft.images[0].url = "https://changed.invalid/"
    good(await adding)
    const [entry] = good(await sessions().inputQueue.list("s"))
    assert.deepEqual(entry.route, { ...model, routeKey: "A" })
    assert.deepEqual(entry.images, [{ url }])
    good(await agent.steer(entry.id))
  } finally { finish() }
  good(await running)
  good(await agent.drain())
  assert.deepEqual(requests[1].messages.at(-1), { role: "user", content: "", images: [{ url }], steer: true })
  assert.equal(requests.length, 3)
  assert.deepEqual(good(await sessions().inputQueue.list("s")), [])
})

test("runtime validates custom adapter replies and ignores invented structured data and partial deltas", async () => {
  for (const content of [text, "private-invalid-data"]) {
    const events: string[] = []
    const smith = new Smith({ currentModel: () => ({ model: request.model!, capabilities, budget, adapter: {
      async generate(input, _signal, delta) {
        assert.deepEqual(input.model?.responseFormat, responseFormat)
        assert.equal(input.model?.reasoningEffort, "high")
        delta?.("private-partial")
        return success({ role: "assistant", content, structured: { forged: true } })
      }
    } }) })
    smith.events.subscribe(event => { events.push(JSON.stringify(event)) })
    const result = await smith.open({ sessionId: "s", systemPrompt: "",
      buildContext: (_prompt, messages) => success({ messages, tools: [] }) }).send("JSON")
    if (content === text) assert.deepEqual(good(result), { status: "done", text, structured: translated })
    else {
      const outcome = good(result)
      assert.ok(outcome.status === "suspended" && outcome.suspension.reason === "error")
      assert.equal(outcome.suspension.errorKind, "invalid_response")
    }
    assert.doesNotMatch(events.join(""), /private-|forged|model_delta/)
  }
})

test("worker transports images, validates the final structured result and supports an intermediate tool exchange", async () => {
  let count = 0
  const smith = new Smith({ currentModel: () => ({ model: request.model!, capabilities: { ...capabilities, tools: true }, budget,
    adapter: { async generate({ messages }) {
      count++
      assert.deepEqual(messages.find(message => message.role === "user")?.images, images)
      if (count === 1) return success({ role: "assistant", content: "", calls: [{ id: "a", name: "list_tools", args: {} }] })
      assert.equal(messages.at(-1)?.role, "tool")
      return success({ role: "assistant", content: text })
    } } }) })
  const agent = smith.open({ sessionId: "s", systemPrompt: "" })
  const { port1, port2 } = new MessageChannel()
  const close = bindWorkerAgent(port1, agent)
  const client = new WorkerAgentClient(port2)
  try {
    assert.deepEqual(good(await client.send({ text: "Translate", images })), { status: "done", text, structured: translated })
    assert.equal(count, 2)
  } finally { client.close(); await close(); port1.close(); port2.close() }
})

test("an image keeps its bound provider, model and route when a custom builder omits the model", async () => {
  const providers = new ProviderManager(new MemoryStorage(), async () => success("key"), async () => success(undefined))
  good(await providers.importExisting({ id: model.providerId, name: "Translation", baseUrl, protocol: "responses",
    models: [{ id: model.modelId, capabilities: { inputModalities: ["text", "image"] } }] }))
  const requests: string[] = []
  const bound = good(await providers.bind(model, (info, target) => ({
    budget, adapter: createOpenAIAdapter({ baseUrl: info.baseUrl, stream: false, fetch: async (endpoint, init) => {
      requests.push(String(endpoint))
      const body = JSON.parse(String(init?.body))
      assert.equal(body.model, model.modelId)
      assert.deepEqual(body.input.at(-1).content, [{ type: "input_image", image_url: url, detail: "auto" }])
      return Response.json(payload("responses", "ok"))
    } }, target.protocol)
  }), signal))
  const smith = new Smith({ currentModel: () => bound })
  const input = { text: "", images: [{ url }] }
  const agent = smith.open({ sessionId: "s", systemPrompt: "",
    buildContext: (_prompt, messages) => success({ messages, tools: [] }) })
  assert.deepEqual(good(await agent.send(input)), { status: "done", text: "ok" })
  const changed = smith.open({ sessionId: "other", systemPrompt: "",
    buildContext: (_prompt, messages) => success({ model: { ...model, modelId: "changed" }, messages, tools: [] }) })
  const changedResult = good(await changed.send(input))
  assert.ok(changedResult.status === "suspended" && changedResult.suspension.reason === "error")
  assert.equal(changedResult.suspension.code, 409)
  assert.deepEqual(requests, [baseUrl + "/responses"])
})

test("a missing vision capability after queue admission does not consume a stored image", async () => {
  const { sessions, requests, binding, open } = fixture()
  const queue = sessions().inputQueue
  good(await open().enqueue([{ text: "translate", images }]))
  const disabled = open({ ...binding, capabilities: { ...capabilities, vision: false } })
  rejected(await disabled.drain(), "invalid_request")
  assert.deepEqual(good(await queue.list("s"))[0].images, images)
  assert.equal(requests.length, 0)
  good(await open().drain())
  assert.equal(requests.length, 1)
  assert.deepEqual(good(await queue.list("s")), [])
})
