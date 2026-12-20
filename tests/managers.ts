import { ConfigManager, PromptManager, ProviderManager } from "../src/host/config/index.js"
import { EventBus, type AgentStandardEvent } from "../src/kernel/events.js"
import { failure, success, type Result } from "../src/kernel/result.js"
import { MemoryStorage, type JsonValue } from "../src/kernel/storage/storage.js"

function assert(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
function data<T>(result: Result<T>) { if (!result.ok) throw new Error(result.msg); return result.data }
const storage = new MemoryStorage()
const config = new ConfigManager(storage)
for (const key of [null, 1] as unknown as string[]) {
  assert(!(await config.get(key)).ok && !(await config.set(key, "x")).ok && !(await config.remove(key)).ok,
    "JavaScript host input errors must return a Result and leave settings alone")
}
data(await config.set("providers", { enabled: true }))
assert(JSON.stringify(data(await config.get("providers"))) === '{"enabled":true}', "host settings did not round-trip")
data(await config.remove("providers"))
assert(data(await config.get("providers")) === null, "host setting not removed")

const prompts = new PromptManager(storage)
const other = new PromptManager(storage)
const [a, b] = await Promise.all([prompts.create({ name: "A", content: "a", isDefault: true }),
  other.create({ name: "B", content: "b", isDefault: true, description: undefined })])
const first = data(a)
const second = data(b)
const items = data(await prompts.list())
assert(items.length === 2 && items.filter(item => item.isDefault).length === 1, "concurrent prompts overwrote list/default")
data(await prompts.setDefault(first.id))
data(await prompts.update(first.id, { content: "new", description: "temporary" }))
data(await prompts.update(first.id, { description: undefined }))
assert(data(await other.getDefault())?.content === "new", "default content stale across managers")
data(await other.delete(first.id))
assert(data(await prompts.getDefault()) === null && data(await prompts.get(second.id))?.name === "B", "stale prompt default")

const controller = new AbortController()
const signal = controller.signal
const key = "fixture-sensitive-key"
const ref = "test-vault-ref"
let reject = false
const providers = new ProviderManager(storage, async (value, id) => {
  assert(value === ref && id === "test", "incorrect credentials requested")
  return success(key)
}, async (info, apiKey, received) => {
  assert(info.id === "test" && apiKey === key && signal === received, "incorrect probe inputs")
  return reject ? failure(key) : success(undefined)
})
const input = { id: "test", name: "example", baseUrl: "https://example.invalid/v1", models: [{ id: "test-model" }], credentialRef: ref }
data(await providers.save(input, signal))
const publicRows = JSON.stringify(data(await providers.list()))
assert(!publicRows.includes(ref) && !publicRows.includes(key), "public provider listing leaked secret or reference")
assert(!JSON.stringify(data(await storage.get("smith:providers"))).includes(key), "credential persisted in public config")
const bound = data(await providers.bind({ providerId: "test", modelId: "test-model" }, (info, _, secret) => {
  assert(info.hasCredential && secret === key, "cannot bind saved provider")
  return { adapter: { async generate() { return failure("unused") } }, budget: { window: 100, reserve: 1, count: () => 1 } }
}, signal))
assert(bound.capabilities.tools && !bound.capabilities.vision, "default capabilities")
data(await providers.setDefault("test", "test-model"))
reject = true
const failed = await providers.save({ ...input, models: [{ id: "replacement" }] }, signal)
assert(!failed.ok && !failed.msg.includes(key), "raw provider error leaked")
assert(data(await providers.get("test"))?.models[0].id === "test-model" && data(await providers.getDefault())?.modelId === "test-model", "failed probe changed existing config")
reject = false
data(await providers.save({ ...input, models: [{ id: "replacement" }] }, signal))
assert(data(await providers.getDefault()) === null, "provider update left stale model selection")
assert(!(await providers.setDefault("unknown", "replacement")).ok, "accepted unknown default")
assert(!(await providers.test({ ...input, baseUrl: "https://u:pw@example.invalid" }, signal)).ok, "public endpoint included credentials")
controller.abort()
assert(!(await providers.save(input, signal)).ok, "cancelled probe persisted")
data(await providers.remove("test"))
assert(data(await providers.list()).length === 0, "provider not removed")

// Restoring locally saved settings must work offline, and stale migrations cannot undo subsequent edits or deletions.
const offline = new ProviderManager(new MemoryStorage(), async () => { throw new Error("unexpected key read") },
  async () => { throw new Error("unexpected network request") })
assert(!(await offline.importExisting({ ...input, timeoutMs: Number.MAX_SAFE_INTEGER })).ok, "invalid import accepted")
const migrations = await Promise.all([offline.importExisting(input), offline.importExisting(input)])
assert(migrations.filter(result => result.ok).length === 1 && migrations.some(result => result.code === 409), "double import")
assert(data(await offline.getDefault()) === null, "migration silently changed default")
assert((await offline.importExisting({ ...input, name: "overwrite" })).code === 409, "migration overwrote an entry")
assert(data(await offline.get(input.id))?.name === input.name, "import lost the original settings")
data(await offline.remove(input.id))
assert((await offline.importExisting(input)).code === 409, "late migration resurrected a removed provider")

async function testInterruptedConnections() {
  const preAborted = new AbortController()
  preAborted.abort()
  let calls = 0
  const idle = new ProviderManager(new MemoryStorage(), async () => { calls++; return success(key) },
    async () => { calls++; return success(undefined) })
  assert(!(await idle.test(input, preAborted.signal)).ok && calls === 0, "cancelled test entered the vault or probe")
  for (const stage of ["credential", "probe"]) {
    for (const stop of ["cancel", "timeout"]) {
      const cancellation = new AbortController()
      let entered!: () => void
      let release!: () => void
      const started = new Promise<void>(resolve => { entered = resolve })
      const late = new Promise<void>(resolve => { release = resolve })
      let resolverSignal: AbortSignal | undefined
      let probeCalls = 0
      let probeSignal: AbortSignal | undefined
      const manager = new ProviderManager(new MemoryStorage(), async (_ref, _id, active) => {
        resolverSignal = active
        if (stage === "credential") { entered(); await late }
        return success(key)
      }, async (_info, _secret, active) => {
        probeSignal = active
        probeCalls++
        if (stage === "probe") { entered(); await late }
        return success(undefined)
      })
      const pending = manager.save({ ...input, timeoutMs: stop === "timeout" ? 20 : undefined }, cancellation.signal)
      await started
      if (stop === "cancel") cancellation.abort()
      const result = await pending
      assert(!result.ok && result.msg.includes(stop === "cancel" ? "取消" : "超时"), "wrong test interruption outcome")
      assert(resolverSignal?.aborted && (stage === "credential" || probeSignal === resolverSignal), "vault and probe must share the deadline")
      release()
      await new Promise(resolve => setTimeout(resolve, 0))
      assert(probeCalls === (stage === "credential" ? 0 : 1) && data(await manager.get(input.id)) === null,
        "late callback probed or persisted after interruption")
    }
  }
}
let guardTimer: ReturnType<typeof setTimeout> | undefined
const guard = new Promise<never>((_, reject) => { guardTimer = setTimeout(() => reject(new Error("connection test hung")), 5000) })
try { await Promise.race([testInterruptedConnections(), guard]) } finally { clearTimeout(guardTimer) }

class RejectWrites extends MemoryStorage {
  rejectWrites = false
  override set(key: string, value: JsonValue) {
    return this.rejectWrites ? Promise.resolve(failure("commit failed")) : super.set(key, value)
  }
}
const sink = new EventBus()
const seen: AgentStandardEvent[] = []
sink.subscribeStandard(event => { seen.push(event) })
const settingsStore = new RejectWrites()
const settings = new ConfigManager(settingsStore, sink)
const templates = new PromptManager(settingsStore, undefined, sink)
const selectable = new ProviderManager(settingsStore, async () => success(key),
  async () => success(undefined), undefined, sink)
data(await settings.set("test-private-setting", "test-private-value"))
data(await templates.create({ name: "private-name", content: "test-private-prompt" }))
const signal2 = new AbortController().signal
data(await selectable.save(input, signal2))
data(await selectable.setDefault("test", "test-model"))
settingsStore.rejectWrites = true
assert(!(await templates.create({ name: "new", content: "text" })).ok && !(await selectable.remove("test")).ok &&
  !(await settings.set("x", null)).ok, "write failures must be observable")
assert(seen.map(event => event.phase).join(",") === "config_changed,prompts_changed,providers_changed,default_model_changed",
  "events must describe only committed writes")
settingsStore.rejectWrites = false
data(await selectable.remove("test"))
assert(seen.slice(4).map(event => event.phase).join(",") === "providers_changed,default_model_changed",
  "removing the selected provider did not invalidate the default model")
assert(seen.every(event => event.type === "status_change") &&
  ![key, ref, "private-", "example.invalid", "test-model"].some(value => JSON.stringify(seen).includes(value)),
  "sensitive config data escaped through host events")

// Start from an older persisted catalog with no revisions and race an in-flight probe against another host.
for (const action of ["remove", "replace", "recreate", "other", "create-delete"] as const) {
  const store = new MemoryStorage()
  if (action !== "create-delete") {
    data(await store.set("smith:providers", { providers: [input], selection: { providerId: input.id, modelId: input.models[0].id } }))
  }
  const bus = new EventBus()
  let committed = 0
  bus.subscribeStandard(() => { committed++ })
  let began!: () => void, resume!: () => void
  const started = new Promise<void>(resolve => { began = resolve })
  const waiting = new Promise<void>(resolve => { resume = resolve })
  const old = new ProviderManager(store, async () => success(key), async () => {
    began()
    await waiting
    return success(undefined)
  }, undefined, bus)
  const peer = new ProviderManager(store, async () => success(key), async () => success(undefined))
  const saving = old.save({ ...input, name: "slow", baseUrl: "https://changed.invalid/v1" }, signal2)
  await started
  if (action === "remove" || action === "recreate") data(await peer.remove(input.id))
  if (action === "recreate") data(await peer.save(input, signal2, { expectedRevision: null }))
  if (action === "replace") data(await peer.save({ ...input, name: "newer" }, signal2))
  if (action === "other") data(await peer.save({ ...input, id: "another" }, signal2))
  if (action === "create-delete") {
    data(await peer.save(input, signal2))
    data(await peer.remove(input.id))
    const deleted = JSON.stringify(data(await store.get("smith:providers")))
    data(await peer.remove(input.id))
    data(await peer.remove("never-existed"))
    assert(JSON.stringify(data(await store.get("smith:providers"))) === deleted,
      "deleting an absent provider changed the revision or created a tombstone")
  }
  resume()
  const outcome = await saving
  assert(action === "other" ? outcome.ok && committed === 1 : !outcome.ok && outcome.code === 409 && committed === 0,
    "a stale provider probe committed or confused an unrelated edit with a conflict")
  const expectedName = { remove: undefined, replace: "newer", recreate: input.name, other: "slow", "create-delete": undefined }[action]
  assert(data(await peer.get(input.id))?.name === expectedName, "stale probe changed the stored provider")
}
console.log("config, prompts and providers passed")
