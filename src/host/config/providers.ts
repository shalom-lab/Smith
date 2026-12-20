import { prepareOutput } from "../../kernel/model/features.js"
import { z } from "zod"
import { waitWithSignal } from "../../kernel/abort.js"
import { failure, success } from "../../kernel/result.js"
import { storedSelection } from "../../kernel/storage/model-selection.js"
import { Catalog } from "../../kernel/storage/catalog.js"
import { settingsChanged } from "./events.js"
import type { EventSink } from "../../interfaces/events.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionLock } from "../../interfaces/persistence.js"
import type { IStorage } from "../../interfaces/storage.js"
import {
  providerSchema, modelSelectionSchema, type ProviderConfig, type ProviderInfo,
  type ModelSelection, type ModelConfig, type CredentialResolver, type ConnectionProbe, type ModelBinding,
  OPENAI_PROTOCOLS, type ModelCatalogAdapter, type DiscoveredModel, type OpenAIProtocol
} from "../../interfaces/model.js"
import { abortedRequest, classifyModelError, modelFailure } from "../../kernel/model/errors.js"
import { applyModelLimits } from "../../kernel/model/context-budget.js"
import { resolveOpenAIProtocol } from "../../adapters/openai/protocol.js"

export type {
  ModelSelection, ProviderConfig, ProviderInfo, CredentialResolver, ConnectionProbe
} from "../../interfaces/model.js"

// Old catalogs are converted at the storage boundary. Only the new schema accepts writes.
const previousConfig = providerSchema.extend({
  models: z.array(z.string()).nonempty(), textOnlyModels: z.array(z.string()).optional(),
  modelProtocols: z.record(z.string(), z.enum(OPENAI_PROTOCOLS)).optional()
}).transform<z.input<typeof providerSchema>>(({ models, textOnlyModels, modelProtocols, ...provider }) => {
  const textOnly = new Set(textOnlyModels)
  return { ...provider, models: models.map(modelId => ({
    id: modelId, ...(textOnly.has(modelId) && { capabilities: { tools: false } }),
    ...(modelProtocols && Object.hasOwn(modelProtocols, modelId) && { protocol: modelProtocols[modelId] })
  })) }
})
const storedProvider = z.union([providerSchema, previousConfig.pipe(providerSchema)]).refine(p => p.models.length > 0)

const catalogSchema = z.object({
  providers: z.array(storedProvider).refine(rows => new Set(rows.map(p => p.id)).size === rows.length),
  selection: z.preprocess(storedSelection, modelSelectionSchema).nullable(),
  revisions: z.record(z.string(), z.string()).optional()
})
type ProviderCatalog = z.infer<typeof catalogSchema>

function publicInfo(value: ProviderConfig): ProviderInfo {
  const { credentialRef, ...info } = value
  return { ...info, protocol: resolveOpenAIProtocol(info.baseUrl, info.protocol),
    models: structuredClone(info.models), hasCredential: credentialRef !== undefined }
}

// The storage contract rejects explicit undefined values, including nested overrides.
function omitUndefined(record: object) {
  for (const [key, value] of Object.entries(record)) if (value === undefined) Reflect.deleteProperty(record, key)
}

function validated(config: ProviderConfig, discovery = false): Result<z.output<typeof providerSchema>> {
  const parsed = providerSchema.safeParse(config)
  if (!parsed.success || (!discovery && !parsed.data.models.length)) return modelFailure("configuration", "Provider 配置无效")
  const item = parsed.data
  omitUndefined(item)
  for (const model of item.models) {
    omitUndefined(model)
    if (model.capabilities) omitUndefined(model.capabilities)
    if (!model.name) delete model.name
    if (model.capabilities && !Object.keys(model.capabilities).length) delete model.capabilities
  }
  return success(item)
}

// Never expose a serialized provider (including its credentialRef) as a revision.
// Older catalogs have no version. Their first edit replaces this per-ID marker with a UUID.
function savedRevision(state: ProviderCatalog, providerId: string) {
  return state.revisions?.["id:" + providerId] ?? "legacy:" + providerId
}

function savedInfo(state: ProviderCatalog, item: ProviderConfig) {
  return { ...publicInfo(item), revision: savedRevision(state, item.id) }
}

function bumpRevision(state: ProviderCatalog, providerId: string) {
  state.revisions ??= {}
  state.revisions["id:" + providerId] = crypto.randomUUID()
}

function conflict() {
  return failure("服务商配置已变更或删除，请重新读取后再编辑", 409)
}

// Both records have been parsed by the same strict schema. Only display names are local.
// Future fields require a probe by default, including per-model overrides.
function connectionSettings({ name: _name, models, ...connection }: ProviderConfig) {
  return JSON.stringify([connection, models.map(({ name: _alias, ...model }) => model)])
}

export class ProviderManager {
  private readonly catalog: Catalog<ProviderCatalog>
  constructor(storage: IStorage, private readonly resolveCredential: CredentialResolver,
    private readonly testConnection: ConnectionProbe, owner?: SessionLock, private readonly events?: EventSink) {
    this.catalog = new Catalog(storage, "smith:providers", catalogSchema, () => ({ providers: [], selection: null }), owner)
  }

  async list(): Promise<Result<ProviderInfo[]>> {
    const state = await this.catalog.read()
    return state.ok ? success(state.data.providers.map(item => savedInfo(state.data, item))) : state
  }

  /** providerId 对应 ProviderConfig.id。找不到这条连接时返回 null。 */
  async get(providerId: string): Promise<Result<ProviderInfo | null>> {
    const state = await this.catalog.read()
    if (!state.ok) return state
    const item = state.data.providers.find(row => row.id === providerId)
    return success(item ? savedInfo(state.data, item) : null)
  }

  private async withCredentials<T>(item: ProviderConfig, signal: AbortSignal,
    action: (config: ProviderInfo, apiKey: string | undefined, active: AbortSignal) => Promise<Result<T>>): Promise<Result<T>> {
    if (signal.aborted) return abortedRequest(signal)
    if (item.timeoutMs !== undefined) signal = AbortSignal.any([signal, AbortSignal.timeout(item.timeoutMs)])
    try {
      let apiKey: string | undefined
      const ref = item.credentialRef
      if (ref) {
        const secret = await waitWithSignal(signal, () => this.resolveCredential(ref, item.id, signal))
        if (!secret.ok || !secret.data) return modelFailure("configuration", "无法读取 Provider 凭据")
        apiKey = secret.data
      }
      const result = await waitWithSignal(signal, () => action(publicInfo(item), apiKey, signal))
      if (signal.aborted) return abortedRequest(signal)
      // Do not expose vendor or credential error text to the UI.
      return result.ok ? success(result.data) : modelFailure(classifyModelError(result), "Provider 连接失败", result.code)
    } catch (error) {
      return signal.aborted ? abortedRequest(signal) : modelFailure(classifyModelError(error), "Provider 连接失败")
    }
  }

  /** 用服务商连接 providerId 和模型调用标识 modelId 绑定模型。宿主提供适配器和预算。 */
  async bind(selection: ModelSelection,
    create: (info: ProviderInfo, model: ModelSelection & { protocol: OpenAIProtocol }, apiKey?: string) =>
      Pick<ModelBinding, "adapter" | "budget">,
    signal: AbortSignal, options: Omit<ModelConfig, keyof ModelSelection> = {}): Promise<Result<ModelBinding>> {
    if (signal.aborted) return abortedRequest(signal)
    const parsed = modelSelectionSchema.safeParse(selection)
    if (!parsed.success) return modelFailure("configuration", "模型选择无效")
    const { providerId, modelId } = parsed.data
    const state = await waitWithSignal(signal, () => this.catalog.read()).catch(() => null)
    if (signal.aborted) return abortedRequest(signal)
    if (!state) return failure("无法读取服务商配置")
    if (!state.ok) return state
    const provider = state.data.providers.find(p => p.id === providerId)
    const model = provider?.models.find(m => m.id === modelId)
    if (!provider || !model) return modelFailure("configuration", "服务商或模型已不存在，请重新选择", 404)
    const capabilities = { tools: true, vision: model.capabilities?.inputModalities?.includes("image") ?? false, ...model.capabilities }
    const reasoningEffort = options.reasoningEffort ?? model.reasoningEffort
    const config = { ...options, providerId, modelId, ...(reasoningEffort !== undefined && { reasoningEffort }) }
    const prepared = prepareOutput(config, capabilities)
    if (!prepared.ok) return prepared
    if (prepared.data.format) config.responseFormat = prepared.data.format
    return this.withCredentials(provider, signal, async (info, key) => {
      const protocol = model.protocol ?? info.protocol
      const { adapter, budget } = create(info, { providerId, modelId, protocol }, key)
      return success(applyModelLimits({ model: config, adapter, budget, capabilities,
        routeKey: JSON.stringify([provider.baseUrl, protocol]) }))
    })
  }

  /** Discovery is read-only. New connections may discover models before selecting any. */
  async discoverModels(config: ProviderConfig, create: (info: ProviderInfo, apiKey?: string) => ModelCatalogAdapter,
    signal: AbortSignal): Promise<Result<DiscoveredModel[]>> {
    const parsed = validated(config, true)
    if (!parsed.ok) return parsed
    return this.withCredentials(parsed.data, signal, (info, key, active) => create(info, key).listModels(active))
  }

  async test(config: ProviderConfig, signal: AbortSignal): Promise<Result<void>> {
    const parsed = validated(config)
    if (!parsed.ok) return parsed
    return this.withCredentials(parsed.data, signal, this.testConnection)
  }

  /** 保存完整配置，或直接改名后交回 get/list 的脱敏结果。expectedRevision 为 null 时仅允许新建。 */
  async save(config: ProviderConfig | ProviderInfo, signal: AbortSignal,
    { expectedRevision }: { expectedRevision?: string | null } = {}): Promise<Result<ProviderInfo>> {
    if (signal.aborted) return abortedRequest(signal)
    // A public view never authorizes using a stored key on a new endpoint.
    let view: { revision: string; hasCredential: boolean } | undefined
    if (config && typeof config === "object" && "hasCredential" in config) {
      const { revision, hasCredential, ...fields } = config
      if (!revision || typeof revision !== "string" || typeof hasCredential !== "boolean" || "credentialRef" in fields)
        return modelFailure("configuration", "请使用已保存的服务商信息修改名称")
      if (expectedRevision !== undefined && revision !== expectedRevision) return conflict()
      view = { revision, hasCredential }
      config = fields
    }
    const parsed = validated(config)
    if (!parsed.ok) return parsed
    const item = parsed.data
    const initial = await this.catalog.read()
    if (!initial.ok) return initial
    if (signal.aborted) return abortedRequest(signal)
    const current = initial.data.providers.find(p => p.id === item.id)
    const expected = view?.revision ?? expectedRevision
    const previous = initial.data.revisions?.["id:" + item.id]
    if (current) {
      if (expected !== undefined && expected !== savedRevision(initial.data, item.id)) return conflict()
      if (view) {
        if (view.hasCredential !== !!current.credentialRef) return conflict()
        if (current.credentialRef) item.credentialRef = current.credentialRef
        if (!current.protocol && item.protocol === resolveOpenAIProtocol(current.baseUrl)) delete item.protocol
      }
    } else if (expected !== null && (expected !== undefined || previous !== undefined)) {
      // A deleted ID can only be reused by an explicit create, never by a stale editor.
      return conflict()
    }
    if (current && connectionSettings(current) === connectionSettings(item)) {
      // Do not invalidate other editors or publish a change for an unchanged form.
      if (current.name === item.name && current.models.every((model, i) => model.name === item.models[i].name))
        return success(savedInfo(initial.data, current))
    } else {
      if (view) return modelFailure("configuration", "脱敏信息只能修改名称，修改连接请提交完整配置")
      const tested = await this.withCredentials(item, signal, this.testConnection)
      if (!tested.ok) return tested
    }
    let clearedDefault = false
    return this.catalog.edit(state => {
      if (signal.aborted) return abortedRequest(signal)
      const index = state.providers.findIndex(row => row.id === item.id)
      if ((index >= 0) !== !!current || state.revisions?.["id:" + item.id] !== previous) return conflict()
      if (current && previous === undefined && JSON.stringify(state.providers[index]) !== JSON.stringify(current))
        return conflict()
      if (index < 0) state.providers.push(item)
      else state.providers[index] = item
      bumpRevision(state, item.id)
      if (state.selection?.providerId === item.id && !item.models.some(m => m.id === state.selection?.modelId)) {
        state.selection = null
        clearedDefault = true
      }
      return success(savedInfo(state, item))
    }, () => this.providerChanged(clearedDefault))
  }

  /** Migrate a previously persisted host configuration without transmitting its credential.
   * An existing record or deletion wins over any late migration. New user input uses save. */
  async importExisting(config: ProviderConfig): Promise<Result<ProviderInfo>> {
    const parsed = validated(config)
    if (!parsed.ok) return parsed
    const item = parsed.data
    return this.catalog.edit(state => {
      if (state.revisions?.["id:" + item.id] !== undefined || state.providers.some(p => p.id === item.id))
        return failure("已处理此 Provider，不能覆盖或恢复", 409)
      state.providers.push(item)
      bumpRevision(state, item.id)
      return success(savedInfo(state, item))
    }, () => this.providerChanged(false))
  }

  /** 移除 providerId 对应的整条本地连接、其模型配置和指向它的默认选择。 */
  remove(providerId: string, { expectedRevision }: { expectedRevision?: string } = {}): Promise<Result<void>> {
    let removed = false
    let clearedDefault = false
    return this.catalog.edit(state => {
      const index = state.providers.findIndex(row => row.id === providerId)
      if (expectedRevision !== undefined && (index < 0 || savedRevision(state, providerId) !== expectedRevision)) return conflict()
      if (index >= 0) {
        state.providers.splice(index, 1)
        // An earlier probe may have seen this ID before it was first created.
        bumpRevision(state, providerId)
        removed = true
      }
      if (state.selection?.providerId === providerId) {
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

  /** 选择连接 providerId 下调用标识为 modelId 的模型。 */
  setDefault(providerId: string, modelId: string): Promise<Result<void>> {
    return this.catalog.edit(state => {
      if (!state.providers.find(row => row.id === providerId)?.models.some(m => m.id === modelId)) return failure("Provider 或模型不存在")
      state.selection = { providerId, modelId }
      return success(undefined)
    }, () => settingsChanged(this.events, "default_model_changed"))
  }

  async getDefault(): Promise<Result<ModelSelection | null>> {
    const state = await this.catalog.read()
    return state.ok ? success(state.data.selection) : state
  }
}
