import { z } from "zod"
import type { Result } from "./result.js"
import type { JsonValue } from "./storage.js"

// Node and browsers both support timers up to a signed 32-bit millisecond delay.
export const maxTimerMs = 2_147_483_647

export const OPENAI_PROTOCOLS = ["responses", "chat-completions"] as const

/** 适配器调用的 API 协议。它决定消息、工具和回复按哪种格式传输。 */
export type OpenAIProtocol = typeof OPENAI_PROTOCOLS[number]

export const budgetUnits = ["tokens", "bytes", "units"] as const

export const contextContentKinds = ["system", "instructions", "memory", "plan", "workspace", "conversation", "toolCalls", "toolResults", "tools"] as const

const category = z.enum([...contextContentKinds, "overhead", "unattributed"])
const amount = z.number().int().nonnegative()
const partSchema = z.object({ category, amount, percent: z.number().nonnegative() })

export const contextUsageSchema = z.object({
  estimated: z.literal(true), unit: z.enum(budgetUnits), window: z.number().int().positive(),
  used: amount, reserved: amount, remaining: amount, usedPercent: z.number().nonnegative(),
  breakdown: z.array(partSchema).max(category.options.length)
}).refine(usage => usage.reserved < usage.window &&
  usage.usedPercent === usage.used / usage.window * 100 &&
  usage.remaining === Math.max(0, usage.window - usage.used - usage.reserved) &&
  new Set(usage.breakdown.map(part => part.category)).size === usage.breakdown.length &&
  usage.breakdown.every(part => part.percent === part.amount / usage.window * 100) &&
  usage.breakdown.reduce((sum, part) => sum + part.amount, 0) === usage.used,
  "上下文用量与预算或分项计数不一致")

/** 对一次模型请求的上下文占用估算，包含窗口大小、已用量、输出预留和剩余量。 */
export type ContextUsage = z.infer<typeof contextUsageSchema>
/** 上下文用量的分项名称，可用来判断空间主要花在历史消息、工具定义还是其他材料上。 */
export type ContextUsageCategory = z.infer<typeof category>

const providerName = z.string().trim().min(1)
const endpoint = providerName.refine(value => {
  try {
    const url = new URL(value)
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
})

const modality = z.enum(["text", "image", "audio", "video", "file"])
export type ModelModality = z.infer<typeof modality>
const modalities = z.array(modality).nonempty().refine(list => new Set(list).size === list.length).readonly()
export const reasoningEffortSchema = z.enum(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>

const capabilities = z.strictObject({
  /** 省略时按文本和 vision 处理。显式声明时必须与 vision 一致。 */
  inputModalities: modalities.optional(),
  /** 当前对话适配器要求输出包含 text。 */
  outputModalities: modalities.optional(),
  reasoning: z.boolean().optional(), structuredOutput: z.boolean().optional(),
  tools: z.boolean(), vision: z.boolean(),
  /** 输入与输出合计的 token 窗口，仅用于明确以 tokens 计数的预算。 */
  contextWindowTokens: z.int().min(2).optional(),
  /** 一次回复的 token 上限，保留宿主设置的更小上限。 */
  maxOutputTokens: z.int().positive().optional()
})
export type ModelCapabilities = Readonly<z.infer<typeof capabilities>>

const modelDefinition = z.strictObject({
  id: providerName, name: z.string().trim().optional(),
  protocol: z.enum(OPENAI_PROTOCOLS).optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  capabilities: capabilities.partial()
    .refine(c => c.contextWindowTokens === undefined || c.maxOutputTokens === undefined ||
      c.maxOutputTokens <= c.contextWindowTokens)
    .refine(c => !c.inputModalities || c.vision === undefined || c.vision === c.inputModalities.includes("image")).optional()
}).refine(m => m.reasoningEffort === undefined || m.capabilities?.reasoning === true)

/** id 是请求使用的 modelId，name 是本地别名。协议默认继承连接，工具默认开启，视觉默认关闭。 */
export type ModelDefinition = Readonly<z.infer<typeof modelDefinition>>

export const providerSchema = z.strictObject({
  id: providerName, name: providerName, baseUrl: endpoint,
  models: z.array(modelDefinition).refine(models => new Set(models.map(m => m.id)).size === models.length),
  protocol: z.enum(OPENAI_PROTOCOLS).optional(), timeoutMs: z.number().int().positive().max(maxTimerMs).optional(), credentialRef: providerName.optional()
})
export const modelSelectionSchema = z.object({ providerId: providerName, modelId: providerName })
/** providerId 引用 ProviderConfig.id，modelId 引用这条连接下的 ModelDefinition.id。 */
export type ModelSelection = z.infer<typeof modelSelectionSchema>

/** id 是这条已配置连接的 providerId。同一个预设可创建多个独立连接。凭据由宿主管理。 */
export type ProviderConfig = Omit<z.input<typeof providerSchema>, "models"> & {
  models: readonly ModelDefinition[]
}

/** id 沿用 ProviderConfig.id。读取时隐藏凭据引用，补齐服务商协议。 */
export type ProviderInfo = Omit<ProviderConfig, "credentialRef" | "protocol"> & {
  hasCredential: boolean
  /** 已保存连接的编辑版本。试连和发现回调收到的临时配置不含版本。 */
  readonly revision?: string
  protocol: OpenAIProtocol
}

/** 发给模型的工具说明，列出工具名称、用途和参数格式。 */
export interface ToolSpec { name: string; description: string; inputSchema: object }
/** 工具调用的 id 是 callId。工具结果通过同一个调用 ID 与它配对。 */
export interface ToolCall { id: string; name: string; args: JsonValue }
/** 仅传递给目标模型，不在内核下载远程图片。 */
export const imageInputSchema = z.strictObject({
  url: z.string().refine(value => {
    if (value.startsWith("data:")) {
      const prefix = /^data:image\/(?:png|jpeg|webp|gif);base64,/.exec(value)
      if (!prefix) return false
      const data = value.slice(prefix[0].length)
      return data.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(data)
    }
    try {
      const url = new URL(value)
      return value.startsWith("https://") && !url.username && !url.password && !/\s/.test(value)
    } catch { return false }
  }),
  detail: z.enum(["auto", "low", "high"]).optional()
}).transform(image => image.detail === undefined ? { url: image.url } : image)
export type ImageInput = Readonly<z.infer<typeof imageInputSchema>>
export const messageImagesSchema = z.array(imageInputSchema).nonempty().readonly()
/** 文本或带图消息。只发图片时将 text 设为空字符串。 */
export type AgentInput = string | { readonly text: string; readonly images: readonly ImageInput[] }
export const agentInputSchema = z.union([z.string().refine(s => !!s.trim()),
  z.strictObject({ text: z.string(), images: messageImagesSchema })])

/** 对话历史中的一条消息。role 决定它携带用户文字、系统指令、模型回复还是工具结果。 */
export type Message =
  | { role: "user"; content: string; images?: readonly ImageInput[]; steer?: true; retry?: true }
  | { role: "system"; content: string }
  | { role: "assistant"; content: string; structured?: Record<string, JsonValue>; stopReason?: "complete" | "length" | "stopped"; calls?: ToolCall[]; continuation?: { scope: string; data: JsonValue } }
  | { role: "tool"; callId: string; result: Result<unknown> }
/** 模型服务实际报告的输入和输出 token 数。服务支持时随回复返回。 */
export interface TokenUsage { readonly inputTokens: number; readonly outputTokens: number }
/** 模型适配器交回的助手消息，可带正文、工具调用和用量。正常生成结束时可省略 stopReason。 */
export type Reply = Extract<Message, { role: "assistant" }> & { usage?: TokenUsage }

/** json_schema 使用严格的对象结构。所有属性必填，各级对象都需禁止额外属性。 */
export type ResponseFormat = { type: "json_object" } |
  { type: "json_schema"; name: string; schema: Record<string, unknown> }
/** 单次模型调用的设置，指定服务商和模型，也可设置采样参数和输出上限。 */
export interface ModelConfig extends Readonly<ModelSelection> {
  /** 省略时沿用绑定的模型默认值。 */
  readonly reasoningEffort?: ReasoningEffort
  /** 启用后仅在最终完整回复通过校验时返回 structured，暂停文本增量。 */
  readonly responseFormat?: ResponseFormat
  readonly temperature?: number
  readonly topP?: number
  readonly maxTokens?: number
}
/** 内核交给适配器的一次完整请求，包含已选好的消息和本次向模型开放的工具。 */
export interface ModelRequest {
  readonly model?: ModelConfig
  readonly messages: readonly Message[]
  readonly tools: readonly ToolSpec[]
}
/** 模型接入点。内核把统一的 ModelRequest 交给 generate，适配器负责请求服务并转回 Smith 的 Reply。 */
export interface LLMAdapter {
  /** 把统一请求发给模型。支持流式输出时可用 onTextDelta 逐段报告文字，最终通过 Result 返回完整回复或错误。 */
  generate(request: ModelRequest, signal: AbortSignal, onTextDelta?: (text: string) => void): Promise<Result<Reply>>
  /** 标识允许接收私有工具续接数据的模型连接，供内核判断能否沿用上一轮的数据。 */
  continuationScope?(model?: ModelConfig): string
}
/** 远程候选模型的 id 对应 modelId。displayName 是远端显示名。 */
export interface DiscoveredModel { readonly id: string; readonly displayName?: string }
/** 可选的模型目录接口。宿主可以先列出服务商提供的模型，再选择一个生成回复。 */
export interface ModelCatalogAdapter {
  listModels(signal: AbortSignal): Promise<Result<DiscoveredModel[]>>
}
/** 把一次调用所用的模型、适配器、工具能力和预算绑在一起，供运行时使用。 */
export interface ModelBinding {
  readonly model: ModelConfig
  /** 宿主可用它标记实际目的地，例如服务地址和协议。标识中应排除凭据。 */
  readonly routeKey?: string
  readonly adapter: LLMAdapter
  readonly capabilities: ModelCapabilities
  readonly budget: Budget
}
/** 构建请求时的容量约定。window 给出总容量，reserve 给输出留空间，count 计算请求占用。 */
export interface Budget {
  /** window、reserve 和 count 共用的单位。省略时用通用单位报告占用。 */
  unit?: BudgetUnit
  window: number
  reserve: number
  /** 只有在添加消息一定不会减少计数时才设为 true，内核可据此提前停止读取更早的历史。 */
  monotonic?: boolean
  /** 设为 false 可跳过逐项估算，只统计完整请求的占用。 */
  usageBreakdown?: boolean
  count(request: ModelRequest): number
}
/** 决定本次给模型看什么。接收系统提示、历史和可用工具，返回符合所选模型要求的请求。 */
export type ContextBuilder = (prompt: string, history: readonly Message[], tools: readonly ToolSpec[],
  selection: ModelBinding, signal: AbortSignal) => Result<ModelRequest> | Promise<Result<ModelRequest>>

/** 预算的计量单位。比较窗口大小和请求占用时，两者须使用同一种单位。 */
export type BudgetUnit = typeof budgetUnits[number]
/** 标明材料来自宿主指令、记忆、计划还是工作区，供内核决定如何放入上下文。 */
export type ContextSectionKind = "instructions" | "memory" | "plan" | "workspace"

/** 宿主追加的一段材料。只有宿主指令进入系统指令位置，记忆、计划和文件按参考资料传给模型。 */
export interface ContextSection { readonly kind: ContextSectionKind; readonly content: string }

/** 动态读取材料时传入的会话、任务及用途。mode 区分界面预览和实际发送请求。 */
export interface ContextSectionScope {
  readonly input: string
  readonly sessionId: string
  readonly taskId?: string
  readonly mode: "preview" | "request"
  readonly signal: AbortSignal
}

/** 宿主可以直接提供一组材料，也可以提供函数，在每次预览或请求时按需取得材料。 */
export type ContextSections = readonly ContextSection[] |
  ((scope: ContextSectionScope) => readonly ContextSection[] | Promise<readonly ContextSection[]>)

/** 历史过长时，将选定的旧消息概括为一段文字的回调。 */
export type HistorySummarizer = (omitted: readonly Message[], signal: AbortSignal) => Promise<Result<string>>

/** 宿主用凭据引用到密钥库、系统钥匙串或环境变量中取得实际密钥。 */
export type CredentialResolver = (ref: string, providerId: string, signal?: AbortSignal) => Promise<Result<string>>
/** 宿主用给定配置和凭据试连模型服务，返回连接是否成功。 */
export type ConnectionProbe = (config: ProviderInfo, apiKey: string | undefined, signal: AbortSignal) => Promise<Result<void>>

/** 创建 OpenAI 协议适配器时使用的连接设置，包括 API 地址、鉴权方式、超时和流式选项。 */
export interface OpenAICompatibleOptions {
  /** 直接调用适配器时可提供能力约束。经 Smith 运行时调用时由绑定检查。 */
  capabilities?: ModelCapabilities
  /** 服务的 API 根地址，例如 https://api.openai.com/v1。 */
  baseUrl: string
  modelId?: string
  getApiKey?: (signal: AbortSignal) => string | undefined | Promise<string | undefined>
  fetch?: typeof fetch
  timeoutMs?: number
  /** 控制是否流式接收回复。省略时，如果调用方要求逐段文字，默认启用流式接收。 */
  stream?: boolean
  /** 在 Chat Completions 的流式请求中要求服务返回用量。官方 OpenAI 地址默认启用。 */
  includeStreamUsage?: boolean
  maxTokensField?: "max_completion_tokens" | "max_tokens"
}
