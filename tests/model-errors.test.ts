import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:net"
import test from "node:test"
import { currentTestModel } from "./fixtures/binding.js"
import {
  classifyModelError, createOpenAIAdapter, failure, MemoryStorage, ModelRequestError, OpenAICompatibleEmbeddings,
  OPENAI_PROTOCOLS, ProviderManager, Smith, testModel, type ModelErrorKind, type Result
} from "../src/index.js"

const signal = new AbortController().signal
const options = { baseUrl: "http://127.0.0.1:11434/v1", modelId: "fixture" }
const model = { providerId: "local", modelId: options.modelId }
const request = { messages: [], tools: [] }
const secret = "private-prompt-or-key"
const quota = { error: { code: "insufficient_quota", type: "invalid_request_error", message: secret } }

function check(result: Result<unknown>, expected: ModelErrorKind, code?: number) {
  assert.equal(result.ok, false)
  assert.equal(result.errorKind, expected)
  assert.equal(classifyModelError(result), expected)
  assert.equal(result.data, null)
  if (code !== undefined) assert.equal(result.code, code)
  assert.ok(!JSON.stringify(result).includes(secret))
}

test("real loopback connection refusal is distinguishable from an opaque fetch failure", async () => {
  const server = createServer().listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  server.close()
  await once(server, "close")
  assert.ok(address && typeof address !== "string")
  const adapter = createOpenAIAdapter({ baseUrl: "http://127.0.0.1:" + address.port + "/v1" })
  check(await adapter.listModels(signal), "network_unreachable")
})

test("transport causes are bounded, redacted and conservative", async () => {
  const cycle = { cause: {} }
  cycle.cause = cycle
  for (const [cause, expected] of [
    [{ code: "ENOTFOUND" }, "network_unreachable"], [{ code: "ECONNRESET" }, "network"],
    [{ code: "UND_ERR_CONNECT_TIMEOUT" }, "timeout"], [{ code: "CERT_HAS_EXPIRED" }, "tls"],
    [{ code: "ERR_PROXY_CONNECTION_FAILED", cause: { code: "ECONNREFUSED" } }, "proxy"],
    [new Error("net::ERR_TUNNEL_CONNECTION_FAILED " + secret), "proxy"],
    [new AggregateError([{ code: "ECONNREFUSED" }, { code: "ETIMEDOUT" }]), "unknown"],
    [new Error("proxy timeout ECONNREFUSED " + secret), "unknown"], [cycle, "unknown"]
  ] as const) {
    const adapter = createOpenAIAdapter({ ...options, fetch: async () => { throw new TypeError(secret, { cause }) } })
    check(await adapter.listModels(signal), expected)
    check(await testModel({ model, adapter }, signal), expected)
  }
  assert.equal(classifyModelError(failure("legacy", 401)), "authentication")
  assert.equal(classifyModelError(failure("proxy timeout")), "unknown")
})

test("HTTP status and provider error fields survive discovery, generation and probes", async () => {
  for (const [status, kind, error] of [
    [401, "authentication"], [403, "permission"], [407, "proxy"], [408, "timeout"], [504, "timeout"],
    [429, "rate_limit"], [429, "quota", quota.error], [502, "server"], [404, "unknown"],
    [400, "invalid_request"], [415, "protocol"], [400, "protocol", { message: "not a chat model " + secret }]
  ] as const) {
    const adapter = createOpenAIAdapter({ ...options, fetch: async () =>
      Response.json({ error: error ?? { message: secret } }, { status }) })
    check(await adapter.listModels(signal), kind, status)
    check(await adapter.generate(request, signal), kind, status)
    check(await testModel({ adapter, model }, signal), kind, status)
  }
})

for (const protocol of OPENAI_PROTOCOLS) {
  test(protocol + " recognizes JSON and streaming errors and rejects malformed data", async () => {
    for (const [response, kind] of [
      [Response.json(quota), "quota"],
      [new Response("data: " + JSON.stringify(quota) + "\n\n", { headers: { "Content-Type": "text/event-stream" } }), "quota"],
      [new Response("{broken " + secret), "invalid_response"],
      [new Response(new Uint8Array([255])), "invalid_response"],
      [Response.json({ unrelated: secret }), "invalid_response"]
    ] as const) {
      const adapter = createOpenAIAdapter({ ...options, fetch: async () => response }, protocol)
      check(await testModel({ adapter, model }, signal), kind)
    }
  })
}

test("caller cancellation, deadline and credential setup are distinct", async () => {
  const adapter = createOpenAIAdapter({ ...options, getApiKey: () => { throw new Error(secret) } })
  check(await adapter.listModels(signal), "configuration")
  check(await adapter.generate(request, AbortSignal.abort(secret)), "cancelled")
  check(await testModel({ adapter, model }, AbortSignal.abort(new DOMException(secret, "TimeoutError"))), "timeout")
  const slow = createOpenAIAdapter({ ...options, timeoutMs: 5, fetch: async () => new Promise(() => {}) })
  const keepAlive = setTimeout(() => {}, 1000)
  try { check(await slow.listModels(signal), "timeout") } finally { clearTimeout(keepAlive) }
})

test("credential boundary and embeddings retain categories without returning upstream text", async () => {
  const manager = new ProviderManager(new MemoryStorage(), async () => failure(secret),
    async () => ({ ok: false, errorKind: "quota", msg: secret, code: 429, data: null, notifyType: "toast" }))
  const config = { id: "local", name: "local", baseUrl: options.baseUrl, models: [{ id: "fixture" }] }
  check(await manager.test(config, signal), "quota", 429)
  check(await manager.save(config, signal), "quota", 429)
  const vectors = new OpenAICompatibleEmbeddings({ ...options, fetch: async () => Response.json(quota) })
  await assert.rejects(vectors.embed(["example"], signal), error =>
    error instanceof ModelRequestError && classifyModelError(error) === "quota" && !error.message.includes(secret))
})

test("Smith preserves the adapter category through a complete session turn", async () => {
  const adapter = createOpenAIAdapter({ ...options, fetch: async () => Response.json(quota, { status: 429 }) })
  const session = new Smith(currentTestModel(adapter)).open({ sessionId: "failure", systemPrompt: "" })
  const outcome = await session.send("hello")
  assert.ok(outcome.ok && outcome.data.status === "suspended")
  const error = outcome.data.suspension
  assert.equal(error.reason, "error")
  assert.equal(error.code, 429)
  assert.equal(error.errorKind, "quota")
  assert.ok(!error.message.includes(secret))
})
