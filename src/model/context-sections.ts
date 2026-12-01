import type { Message, ModelRequest } from "./adapter.js"
import type { ContextSectionKind } from "./context-usage.js"

/** Only the host may supply instructions. Retrieved notes, plans and workspace data use a lower role. */
export interface ContextSection { readonly kind: ContextSectionKind; readonly content: string }
export interface ContextSectionScope {
  readonly sessionId: string
  readonly taskId?: string
  readonly mode: "preview" | "request"
  readonly signal: AbortSignal
}
export type ContextSections = readonly ContextSection[] |
  ((scope: ContextSectionScope) => readonly ContextSection[] | Promise<readonly ContextSection[]>)

// Ephemeral attribution keyed by message identity. Nothing is serialized into the wire payload or transcript.
export const contextSectionSources = new WeakMap<Message, ContextSectionKind>()
const descriptions = { memory: "会话记忆", plan: "当前任务计划", workspace: "工作区环境" }

export function prepareSections(sections: readonly ContextSection[]) {
  const pinned: Message[] = [], references: Message[] = []
  for (const { kind, content } of sections) {
    if (typeof content !== "string") throw new TypeError("上下文材料须为文本")
    if (!content.trim()) continue
    if (kind !== "instructions" && !Object.hasOwn(descriptions, kind)) throw new TypeError("未知的上下文材料类型")
    const message: Message = kind === "instructions" ? { role: "system", content }
      : { role: "user", content: descriptions[kind] + "（参考资料）\n" + JSON.stringify(content) }
    contextSectionSources.set(message, kind)
    if (kind === "instructions") pinned.push(message)
    else references.push(message)
  }
  return { pinned, references }
}

export function insertSections(request: ModelRequest, sections: readonly Message[]): ModelRequest {
  if (!sections.length) return request
  let offset = 0
  while (request.messages[offset]?.role === "system") offset++
  return { ...request, messages: [...request.messages.slice(0, offset), ...sections, ...request.messages.slice(offset)] }
}
