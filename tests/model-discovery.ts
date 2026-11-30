import assert from "node:assert/strict"
import test from "node:test"
import { OpenAICompatibleAdapter, type ModelCatalogAdapter } from "../src/index.js"

const baseUrl = "https://fixture.invalid/proxy/v1/"
const signal = new AbortController().signal
const secret = "fixture-private-value"

test("model discovery needs no selected model and returns distinct model IDs in provider order", async () => {
  const catalog: ModelCatalogAdapter = new OpenAICompatibleAdapter({
    baseUrl, getApiKey: () => secret, async fetch(url, init) {
      assert.equal(String(url), baseUrl + "models")
      assert.equal(init?.method ?? "GET", "GET")
      assert.equal(init?.body, undefined)
      assert.equal(init?.signal, signal)
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer " + secret)
      return Response.json({ object: "list", data: [
        { id: " beta ", display_name: "Beta Model", name: "ignored", owned_by: "vendor" },
        { id: "alpha", display_name: "  ", name: "Alpha Model" },
        { id: "beta", name: "new name from a duplicate" }, { id: "private", name: " " }
      ] })
    }
  })
  const models = await catalog.listModels(signal)
  assert.ok(models.ok, models.msg)
  assert.deepEqual(models.data, [
    { id: "beta", displayName: "Beta Model" }, { id: "alpha", displayName: "Alpha Model" }, { id: "private" }
  ])
})

test("an empty catalog is usable and a malformed catalog cannot masquerade as an empty or partial one", async () => {
  const catalog = (body: unknown) => new OpenAICompatibleAdapter({ baseUrl, fetch: async () => Response.json(body) })
  const empty = await catalog({ data: [] }).listModels(signal)
  assert.ok(empty.ok, empty.msg)
  assert.deepEqual(empty.data, [])
  for (const body of [{}, { data: {} }, { data: [null] }, { data: [{ id: "usable" }, { id: "  " }] }])
    assert.equal((await catalog(body).listModels(signal)).ok, false)
  const badJson = new OpenAICompatibleAdapter({ baseUrl, fetch: async () => new Response(secret) })
  const result = await badJson.listModels(signal)
  assert.equal(result.ok, false)
  assert.ok(!result.msg.includes(secret))
})

test("catalog errors retain the HTTP status and discard sensitive error bodies", async () => {
  let cancelled = false
  const catalog = new OpenAICompatibleAdapter({ baseUrl, fetch: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(secret)) }, cancel() { cancelled = true }
  }), { status: 403 }) })
  const denied = await catalog.listModels(signal)
  assert.equal(denied.ok, false)
  assert.equal(denied.code, 403)
  assert.ok(!denied.msg.includes(secret))
  assert.equal(cancelled, true)
})

test("catalog timeout interrupts an uncooperative credential resolver before any request", { timeout: 3000 }, async () => {
  let requests = 0
  let credentialSignal: AbortSignal | undefined
  const catalog = new OpenAICompatibleAdapter({
    baseUrl, timeoutMs: 15,
    getApiKey(active) { credentialSignal = active; return new Promise<string>(() => {}) },
    async fetch() { requests++; return new Response() }
  })
  // AbortSignal.timeout uses an unref'ed timer; keep this isolated test process alive.
  const keepAlive = setTimeout(() => {}, 3000)
  try {
    const result = await catalog.listModels(signal)
    assert.equal(result.ok, false)
    assert.match(result.msg, /超时/)
    assert.equal(credentialSignal?.aborted, true)
    assert.equal(requests, 0)
  } finally { clearTimeout(keepAlive) }
})

test("aborting discovery settles before an uncooperative fetch and disposes of its late response", { timeout: 3000 }, async () => {
  let start!: () => void, release!: (response: Response) => void, discard!: () => void
  const began = new Promise<void>(resolve => { start = resolve })
  const network = new Promise<Response>(resolve => { release = resolve })
  const discarded = new Promise<void>(resolve => { discard = resolve })
  const controller = new AbortController()
  const catalog = new OpenAICompatibleAdapter({ baseUrl, fetch() { start(); return network } })
  const result = catalog.listModels(controller.signal)
  await began
  controller.abort()
  assert.match((await result).msg, /取消/)
  release(new Response(new ReadableStream({ cancel: discard })))
  await discarded
})

test("cancelling discovery while reading a catalog releases the stalled body", { timeout: 3000 }, async () => {
  let start!: () => void
  let cancelled = false
  const began = new Promise<void>(resolve => { start = resolve })
  const body = new ReadableStream<Uint8Array>({ pull() { start() }, cancel() { cancelled = true } }, { highWaterMark: 0 })
  const controller = new AbortController()
  const catalog = new OpenAICompatibleAdapter({ baseUrl, fetch: async () => new Response(body) })
  const result = catalog.listModels(controller.signal)
  await began
  controller.abort()
  assert.match((await result).msg, /取消/)
  assert.equal(cancelled, true)
})
