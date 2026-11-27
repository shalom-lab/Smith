import { ConfigManager, PromptManager, ProviderManager } from "../src/config/index.js"
import { EventBus, type AgentStandardEvent } from "../src/core/events.js"
import { failure, success, type Result } from "../src/core/result.js"
import { MemoryStorage, type JsonValue } from "../src/storage/storage.js"

function assert(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
function data<T>(result: Result<T>) { if (!result.ok) throw new Error(result.msg); return result.data }
const storage = new MemoryStorage()
const config = new ConfigManager(storage)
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
const input = { id: "test", name: "example", baseUrl: "https://example.invalid/v1", models: ["test-model"], credentialRef: ref }
data(await providers.saveAfterTest(input, signal))
const publicRows = JSON.stringify(data(await providers.list()))
assert(!publicRows.includes(ref) && !publicRows.includes(key), "public provider listing leaked secret or reference")
assert(!JSON.stringify(data(await storage.get("smith:providers"))).includes(key), "credential persisted in public config")
assert(data(await providers.connect("test", async (info, secret) => success(info.hasCredential && secret === key))), "cannot bind saved provider")
data(await providers.setDefault("test", "test-model"))
reject = true
const failed = await providers.saveAfterTest({ ...input, models: ["replacement"] }, signal)
assert(!failed.ok && !failed.msg.includes(key), "raw provider error leaked")
assert(data(await providers.get("test"))?.models[0] === "test-model" && data(await providers.getDefault())?.modelName === "test-model", "failed probe changed existing config")
reject = false
data(await providers.saveAfterTest({ ...input, models: ["replacement"] }, signal))
assert(data(await providers.getDefault()) === null, "provider update left stale model selection")
assert(!(await providers.setDefault("unknown", "replacement")).ok, "accepted unknown default")
assert(!(await providers.test({ ...input, baseUrl: "https://u:pw@example.invalid" }, signal)).ok, "public endpoint included credentials")
controller.abort()
assert(!(await providers.saveAfterTest(input, signal)).ok, "cancelled probe persisted")
data(await providers.remove("test"))
assert(data(await providers.list()).length === 0, "provider not removed")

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
data(await selectable.saveAfterTest(input, signal2))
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
console.log("config, prompts and providers passed")
