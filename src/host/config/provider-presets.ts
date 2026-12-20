import { z } from "zod"
import { providerSchema } from "../../interfaces/model.js"

/** Preset IDs identify setup templates. Each saved connection has its own provider ID. */
export const OPENAI_COMPATIBLE_PRESETS = Object.freeze([
  Object.freeze({ id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", protocol: "responses" }),
  Object.freeze({ id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", protocol: "chat-completions" }),
  Object.freeze({ id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", protocol: "chat-completions" })
])

const { id, name, baseUrl, protocol } = providerSchema.shape
const customPreset = z.strictObject({ id, name, baseUrl, protocol: protocol.unwrap(), requiresApiKey: z.boolean() })
/** id 是预设模板标识，如 deepseek。保存时由宿主分配独立的连接 providerId。 */
export type ProviderPreset = Readonly<z.infer<typeof customPreset>>

const builtins = [
  ...OPENAI_COMPATIBLE_PRESETS.map(preset => ({ ...preset, requiresApiKey: true })),
  { id: "ollama", name: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", protocol: "chat-completions", requiresApiKey: false }
] as const satisfies readonly ProviderPreset[]
export type ProviderPresetId = typeof builtins[number]["id"]

/** Ordered copies. Pass custom templates inline. IDs must be unique and cannot shadow built-ins. */
export function getProviderPresets(
  presets: readonly (ProviderPresetId | ProviderPreset)[] = builtins.map(p => p.id)
): ProviderPreset[] {
  const used = new Set<string>()
  return presets.map(item => {
    const preset = typeof item === "string" ? builtins.find(p => p.id === item) : customPreset.parse(item)
    if (!preset) throw new RangeError("未知的模型服务预设")
    if (used.has(preset.id) || (typeof item !== "string" && builtins.some(p => p.id === preset.id)))
      throw new RangeError("模型服务预设 ID 重复或与内置预设冲突")
    used.add(preset.id)
    return Object.freeze({ ...preset })
  })
}
