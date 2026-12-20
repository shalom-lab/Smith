import { waitWithSignal } from "../core/abort.js"
import type { MemoryEntry, MemoryOptions, MemoryOwner, MemoryScope, VectorIndex } from "../interfaces/memory.js"

export async function owners(options: MemoryOptions, sessionId: string): Promise<MemoryOwner[]> {
  const result: MemoryOwner[] = [{ scope: "session", id: sessionId }]
  const scopeIds = await options.resolve?.(sessionId)
  if (scopeIds?.projectId) result.push({ scope: "project", id: scopeIds.projectId })
  if (scopeIds?.userId) result.push({ scope: "user", id: scopeIds.userId })
  return result
}

export class CosineVectorIndex implements VectorIndex {
  async score(query: readonly number[], vectors: readonly (readonly number[])[]) {
    const size = Math.sqrt(query.reduce((sum, n) => sum + n * n, 0))
    return vectors.map(vector => {
      if (vector.length !== query.length || !size) return 0
      let dot = 0, length = 0
      for (let i = 0; i < vector.length; i++) {
        dot += query[i] * vector[i]
        length += vector[i] * vector[i]
      }
      return length ? dot / (size * Math.sqrt(length)) : 0
    })
  }
}

export type Candidate = MemoryEntry & { scope: MemoryScope }
const local = new CosineVectorIndex()
const normalize = (text: string) => text.normalize("NFKC").toLowerCase().trim()

// Match full terms and adjacent Chinese characters without requiring a tokenizer.
function terms(text: string) {
  const tokens = new Set<string>()
  for (const word of normalize(text).match(/\p{Script=Han}+|[\p{L}\d_]+/gu) ?? []) {
    if (/^\p{Script=Han}/u.test(word)) {
      for (let i = 1; i < word.length; i++) tokens.add(word.slice(i - 1, i + 1))
    } else tokens.add(word)
  }
  return tokens
}

export async function rank(options: MemoryOptions, candidates: Candidate[], input: string,
  signal: AbortSignal, preview = false, filter = false): Promise<Candidate[]> {
  const query = normalize(input.slice(0, 2048))
  const tokens = terms(query)
  const rows = candidates.map((entry, order) => {
    const key = normalize(entry.key)
    const words = terms(key + " " + entry.value)
    let hits = 0
    for (const token of tokens) if (words.has(token)) hits++
    const exact = !!query && (query === key || (key.length > 1 && query.includes(key)) || key.includes(query) || normalize(entry.value).includes(query))
    const score = (exact ? 4 : 0) + (entry.pinned ? 2 : 0) + hits / Math.sqrt(Math.max(1, words.size * tokens.size))
    return { entry, score, order, matched: exact || hits > 0 }
  })
  // Never send partially typed drafts to an embedding service. Only score authorized candidates.
  const provider = options.embedding
  if (!preview && query && provider && rows.length) {
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(2000)])
    const subset = rows.slice().sort((a,b) => b.score - a.score).slice(0, 64)
    try {
      const texts = [query, ...subset.map(({entry}) => entry.key + "\n" + entry.value)]
      const [vector, ...vectors] = await waitWithSignal(timeout, () => provider.embed(texts, timeout))
      const scores = await waitWithSignal(timeout, () => (options.vectorIndex ?? local).score(vector, vectors, timeout))
      if (scores.length === subset.length) scores.forEach((score, i) => {
        if (Number.isFinite(score) && score >= .55) {
          subset[i].score += Math.min(1, score)
          subset[i].matched = true
        }
      })
    } catch { signal.throwIfAborted() }
  }
  return rows.filter(row => !filter || row.matched).sort((a,b) => b.score - a.score || a.order - b.order).map(row => row.entry)
}
