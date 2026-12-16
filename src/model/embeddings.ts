import { z } from "zod"
import { success, failure } from "../core/result.js"
import type { EmbeddingProvider } from "../interfaces/memory.js"
import { OpenAITransport, readJson, type OpenAICompatibleOptions } from "./openai-transport.js"

const responseSchema = z.object({ data: z.array(z.object({
  index: z.number().int().nonnegative(), embedding: z.array(z.number().finite()).min(1)
})) })

/** Requires its own explicit model and credentials. No implicit use of the chat provider. */
export class OpenAICompatibleEmbeddings extends OpenAITransport implements EmbeddingProvider {
  constructor(options: OpenAICompatibleOptions & { modelName: string }) {
    super(options)
    if (!options.modelName.trim()) throw new Error("请指定向量模型")
  }

  async embed(texts: readonly string[], signal: AbortSignal) {
    const result = await this.request("/embeddings", signal, async (response, active) => {
      const { data } = responseSchema.parse(await readJson(response, active))
      data.sort((a,b) => a.index - b.index)
      if (data.length !== texts.length || data.some((row,i) => row.index !== i || row.embedding.length !== data[0].embedding.length))
        return failure("向量响应与请求不匹配")
      return success(data.map(row => row.embedding))
    }, () => JSON.stringify({ input: texts, model: this.options.modelName, encoding_format: "float" }))
    if (!result.ok) throw new Error(result.msg)
    return result.data
  }
}
