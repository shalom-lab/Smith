/** Preset IDs identify setup templates. Each saved connection has its own provider ID. */
export const OPENAI_COMPATIBLE_PRESETS = Object.freeze([
  Object.freeze({ id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", protocol: "responses" }),
  Object.freeze({ id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", protocol: "chat-completions" }),
  Object.freeze({ id: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", protocol: "chat-completions" })
])
