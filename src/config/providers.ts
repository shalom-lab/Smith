import { z } from "zod"
import { maxTimerMs, waitWithSignal } from "../core/abort.js"
import type { EventSink } from "../core/events.js"
import { failure, success, type Result } from "../core/result.js"
import { OPENAI_PROTOCOLS, resolveOpenAIProtocol, type OpenAIProtocol } from "../model/openai-protocol.js"
import type { SessionOwnership } from "../session/ownership.js"
import type { IStorage } from "../storage/storage.js"
import { Catalog } from "./catalog.js"
import { settingsChanged } from "./events.js"

const name = z.string().trim().min(1)
const modelIds = z.array(name).refine(list => new Set(list).size === list.length)
const endpoint = name.refine(value => {
  try {
    const url = new URL(value)
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
})
const provider = z.strictObject({
  id: name, name, baseUrl: endpoint, models: modelIds.nonempty(), textOnlyModels: modelIds.optional(),
  modelProtocols: z.record(name, z.enum(OPENAI_PROTOCOLS)).optional(),
  protocol: z.enum(OPENAI_PROTOCOLS).optional(), timeoutMs: z.number().int().positive().optional(), credentialRef: name.optional()
}).refine(item => item.textOnlyModels?.every(id => item.models.includes(id)) ?? true)
  .refine(item => Object.keys(item.modelProtocols ?? {}).every(id => item.models.includes(id)))
const selection = z.object({ providerId: name, modelName: name })
const catalogSchema = z.object({
  providers: z.array(provider), selection: selection.nullable(),
  revisions: z.record(z.string(), z.string()).optional()
})
type ProviderCatalog = z.infer<typeof catalogSchema>
export type ProviderSelection = z.infer<typeof selection>
export type ProviderInput = Omit<z.input<typeof provider>, "models" | "textOnlyModels"> & {
  models: readonly string[]
  textOnlyModels?: readonly string[]
}
export type ProviderInfo = Omit<ProviderInput, "credentialRef" | "protocol" | "textOnlyModels"> & {
  hasCredential: boolean
  protocol: OpenAIProtocol
  textOnlyModels: readonly string[]
}

/** The host resolves opaque references using its vault, OS keychain or environment. */
export type CredentialResolver = (ref: string, providerId: string, signal?: AbortSignal) => Promise<Result<string>>
export type ConnectionProbe = (config: ProviderInfo, apiKey: string | undefined, signal: AbortSignal) => Promise<Result<void>>

function publicInfo(value: ProviderInput): ProviderInfo {
  const { credentialRef, ...info } = value
  return { ...info, protocol: resolveOpenAIProtocol(info.baseUrl, info.protocol),
    models: [...info.models], textOnlyModels: [...(info.textOnlyModels ?? [])], hasCredential: credentialRef !== undefined }
}

function validated(config: ProviderInput): Result<z.output<typeof provider>> {
  const parsed = provider.safeParse(config)
  if (!parsed.success) return failure("Provider 配置无效")
  const item = parsed.data
  if (!Object.keys(item.modelProtocols ?? {}).length) delete item.modelProtocols
  if (item.protocol === undefined) delete item.protocol
  if (item.textOnlyModels === undefined) delete item.textOnlyModels
  if (item.timeoutMs === undefined) delete item.timeoutMs
  else if (item.timeoutMs > maxTimerMs) return failure("Provider 超时配置无效")
  if (item.credentialRef === undefined) delete item.credentialRef
  return success(item)
}

// Keep revisions separate from provider records so existing catalogs and older readers remain compatible.
function revision(state: ProviderCatalog, id: string) {
  return state.revisions?.["id:" + id] ?? JSON.stringify(state.providers.find(item => item.id === id))
}

export class ProviderManager {
  private readonly catalog: Catalog<ProviderCatalog>
  constructor(storage: IStorage, private readonly resolveCredential: CredentialResolver,
    private readonly testConnection: ConnectionProbe, owner?: SessionOwnership, private readonly events?: EventSink) {
    this.catalog = new Catalog(storage, "smith:providers", catalogSchema, () => ({ providers: [], selection: null }), owner)
  }

  async list(): Promise<Result<ProviderInfo[]>> {
    const state = await this.catalog.read()
    return state.ok ? success(state.data.providers.map(publicInfo)) : state
  }

  async get(id: string): Promise<Result<ProviderInfo | null>> {
    const state = await this.catalog.read()
    if (!state.ok) return state
    const item = state.data.providers.find(row => row.id === id)
    return success(item ? publicInfo(item) : null)
  }

  private async withCredentials<T>(item: ProviderInput,
    action: (config: ProviderInfo, apiKey?: string) => Promise<Result<T>>,
    signal = new AbortController().signal): Promise<Result<T>> {
    try {
      let apiKey: string | undefined
      const ref = item.credentialRef
      if (ref) {
        const secret = await waitWithSignal(signal, () => this.resolveCredential(ref, item.id, signal))
        if (!secret.ok || !secret.data) return failure("无法读取 Provider 凭据")
        apiKey = secret.data
      }
      const result = await waitWithSignal(signal, () => action(publicInfo(item), apiKey))
      // Vendor/credential exceptions and messages can echo authorization headers.
      return result.ok ? success(result.data) : failure("Provider 连接失败", result.code)
    } catch { return failure("Provider 连接失败") }
  }

  /** Host-only adapter construction. UI code only needs get/list. */
  async connect<T>(id: string,
    create: (config: ProviderInfo, apiKey?: string) => Promise<Result<T>>,
    signal = new AbortController().signal): Promise<Result<T>> {
    try {
      const state = await waitWithSignal(signal, () => this.catalog.read())
      if (!state.ok) return state
      const item = state.data.providers.find(row => row.id === id)
      if (!item) return failure("Provider 不存在")
      const result = await this.withCredentials(item, create, signal)
      return signal.aborted ? failure("Provider 连接已取消") : result
    } catch { return failure(signal.aborted ? "Provider 连接已取消" : "Provider 连接失败") }
  }

  async test(config: ProviderInput, signal: AbortSignal): Promise<Result<void>> {
    const parsed = validated(config)
    if (!parsed.ok) return parsed
    return this.probe(parsed.data, signal)
  }

  private async probe(item: ProviderInput, signal: AbortSignal): Promise<Result<void>> {
    if (signal.aborted) return failure("连接测试已取消")
    const { timeoutMs } = item
    const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
    const active = timeout ? AbortSignal.any([signal, timeout]) : signal
    const result = await this.withCredentials(item, (info, apiKey) => this.testConnection(info, apiKey, active), active)
    if (active.aborted) return failure(timeout?.aborted && active.reason === timeout.reason ? "连接测试超时" : "连接测试已取消")
    return result
  }

  async saveAfterTest(config: ProviderInput, signal: AbortSignal): Promise<Result<ProviderInfo>> {
    const parsed = validated(config)
    if (!parsed.ok) return parsed
    const item = parsed.data
    if (signal.aborted) return failure("连接测试已取消")
    const initial = await this.catalog.read()
    if (!initial.ok) return initial
    const expected = revision(initial.data, item.id)
    const tested = await this.probe(item, signal)
    if (!tested.ok) return tested
    let clearedDefault = false
    return this.catalog.edit(state => {
      if (signal.aborted) return failure("连接测试已取消")
      if (revision(state, item.id) !== expected) return failure("测连期间 Provider 已变更，请重新读取后再保存", 409)
      const index = state.providers.findIndex(row => row.id === item.id)
      if (index < 0) state.providers.push(item)
      else state.providers[index] = item
      state.revisions ??= {}
      state.revisions["id:" + item.id] = crypto.randomUUID()
      if (state.selection?.providerId === item.id && !item.models.includes(state.selection.modelName)) {
        state.selection = null
        clearedDefault = true
      }
      return success(publicInfo(item))
    }, () => this.providerChanged(clearedDefault))
  }

  /** Migrate a previously persisted host configuration without transmitting its credential.
   * An existing record or deletion wins over any late migration. New user input uses saveAfterTest. */
  async importExisting(config: ProviderInput): Promise<Result<ProviderInfo>> {
    const parsed = validated(config)
    if (!parsed.ok) return parsed
    const item = parsed.data
    return this.catalog.edit(state => {
      if (revision(state, item.id) !== undefined) return failure("已处理此 Provider，不能覆盖或恢复", 409)
      state.providers.push(item)
      state.revisions ??= {}
      state.revisions["id:" + item.id] = crypto.randomUUID()
      return success(publicInfo(item))
    }, () => this.providerChanged(false))
  }

  remove(id: string): Promise<Result<void>> {
    let removed = false
    let clearedDefault = false
    return this.catalog.edit(state => {
      const index = state.providers.findIndex(row => row.id === id)
      if (index >= 0) {
        state.providers.splice(index, 1)
        // An earlier probe may have seen this ID before it was first created.
        state.revisions ??= {}
        state.revisions["id:" + id] = crypto.randomUUID()
        removed = true
      }
      if (state.selection?.providerId === id) {
        state.selection = null
        clearedDefault = true
      }
      return success(undefined)
    }, () => { if (removed || clearedDefault) this.providerChanged(clearedDefault) })
  }

  private providerChanged(clearedDefault: boolean) {
    settingsChanged(this.events, "providers_changed")
    if (clearedDefault) settingsChanged(this.events, "default_model_changed")
  }

  setDefault(providerId: string, modelName: string): Promise<Result<void>> {
    return this.catalog.edit(state => {
      if (!state.providers.find(row => row.id === providerId)?.models.includes(modelName)) return failure("Provider 或模型不存在")
      state.selection = { providerId, modelName }
      return success(undefined)
    }, () => settingsChanged(this.events, "default_model_changed"))
  }

  async getDefault(): Promise<Result<ProviderSelection | null>> {
    const state = await this.catalog.read()
    return state.ok ? success(state.data.selection) : state
  }
}
