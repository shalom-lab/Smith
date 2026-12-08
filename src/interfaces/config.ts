import { z } from "zod"
import type { Result } from "./result.js"

export const OPENAI_PROTOCOLS = ["responses", "chat-completions"] as const

/** 适配器调用的 API 协议。它决定消息、工具和回复按哪种格式传输。 */
export type OpenAIProtocol = typeof OPENAI_PROTOCOLS[number]

const providerName = z.string().trim().min(1)
const modelIds = z.array(providerName).refine(list => new Set(list).size === list.length)
const endpoint = providerName.refine(value => {
  try {
    const url = new URL(value)
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
  } catch { return false }
})

export const providerSchema = z.strictObject({
  id: providerName, name: providerName, baseUrl: endpoint, models: modelIds.nonempty(), textOnlyModels: modelIds.optional(),
  modelProtocols: z.record(providerName, z.enum(OPENAI_PROTOCOLS)).optional(),
  protocol: z.enum(OPENAI_PROTOCOLS).optional(), timeoutMs: z.number().int().positive().optional(), credentialRef: providerName.optional()
}).refine(item => item.textOnlyModels?.every(id => item.models.includes(id)) ?? true)
  .refine(item => Object.keys(item.modelProtocols ?? {}).every(id => item.models.includes(id)))

/** 宿主创建或更新模型连接时提交的配置，包含服务地址和可选模型。凭据可用引用指定。 */
export type ProviderInput = Omit<z.input<typeof providerSchema>, "models" | "textOnlyModels"> & {
  models: readonly string[]
  textOnlyModels?: readonly string[]
}

/** 展示给宿主的连接信息，包含可用模型和协议。hasCredential 表示是否配置了凭据。 */
export type ProviderInfo = Omit<ProviderInput, "credentialRef" | "protocol" | "textOnlyModels"> & {
  hasCredential: boolean
  protocol: OpenAIProtocol
  textOnlyModels: readonly string[]
}

/** 宿主用凭据引用到密钥库、系统钥匙串或环境变量中取得实际密钥。 */
export type CredentialResolver = (ref: string, providerId: string, signal?: AbortSignal) => Promise<Result<string>>
/** 宿主用给定配置和凭据试连模型服务，返回连接是否成功。 */
export type ConnectionProbe = (config: ProviderInfo, apiKey: string | undefined, signal: AbortSignal) => Promise<Result<void>>

export const promptInputSchema = z.object({
  name: z.string().trim().min(1), content: z.string().min(1), description: z.string().optional(),
  isDefault: z.boolean().default(false)
})

export const promptTemplateSchema = promptInputSchema.extend({ id: z.string().min(1), createdAt: z.number() })

/** 用户新建提示词模板时填写的内容。模板 ID 和创建时间由管理器补上。 */
export type PromptInput = z.input<typeof promptInputSchema>
/** 已保存的提示词模板，带有 ID，宿主可用它再次打开或编辑同一份模板。 */
export type PromptTemplate = z.infer<typeof promptTemplateSchema>
/** 区分系统提示和用户提示，让宿主分别管理两类模板。 */
export type PromptKind = "system" | "user"

/** 会话目录读取系统提示词预设所需的最小能力。kind 为 user 的目录不能用作系统提示。 */
export interface PromptSource {
  readonly kind?: PromptKind
  get(id: string): Promise<Result<PromptTemplate | null>>
  getDefault(): Promise<Result<PromptTemplate | null>>
}
