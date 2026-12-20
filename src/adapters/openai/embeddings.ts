import { classifyModelError, ModelRequestError } from "../../kernel/model/errors.js"
import { z } from "zod"
import { success, failure } from "../../kernel/result.js"
import type { EmbeddingProvider } from "../../interfaces/memory.js"
import { OpenAITransport, hasProviderError, providerFailure, readJson, type OpenAICompatibleOptions } from "./transport.js"

const responseSchema = z.object({ data: z.array(z.object({
  index: z.number().int().nonnegative(), embedding: z.array(z.number().finite()).min(1)
})) })

/** Requires its own explicit model and credentials. No implicit use of the chat provider. */
export class OpenAICompatibleEmbeddings extends OpenAITransport implements EmbeddingProvider {
  constructor(options: OpenAICompatibleOptions & { modelId: string }) {
    super(options)
    if (!options.modelId.trim()) throw new Error("请指定向量模型")
  }

  async embed(texts: readonly string[], signal: AbortSignal) {
    const result = await this.request("/embeddings", signal, async (response, active) => {
      const payload = await readJson(response, active)
      if (hasProviderError(payload)) return providerFailure(payload)
      const { data } = responseSchema.parse(payload)
      data.sort((a,b) => a.index - b.index)
      if (data.length !== texts.length || data.some((row,i) => row.index !== i || row.embedding.length !== data[0].embedding.length))
        return failure("向量响应与请求不匹配")
      return success(data.map(row => row.embedding))
    }, () => JSON.stringify({ input: texts, model: this.options.modelId, encoding_format: "float" }))
    if (!result.ok) throw new ModelRequestError(classifyModelError(result), result.msg, result.code)
    return result.data
  }
}
