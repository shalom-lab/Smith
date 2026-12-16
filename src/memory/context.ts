import type { MemoryOptions } from "../interfaces/memory.js"
import type { ContextSections } from "../interfaces/model.js"
import type { ScopedTools } from "../interfaces/tools.js"
import type { SessionStore } from "../interfaces/session.js"
import type { MemoryJobs } from "./extraction.js"
import { owners, rank, type Candidate } from "./retrieval.js"

export function memoryContext(options: MemoryOptions, jobs: MemoryJobs, sessions: SessionStore,
  sessionId: string, tools: ScopedTools, sections?: ContextSections, planning = false) {
  const allowed = (name: string) => tools.has(name) && tools.permission(name) === "allow"
  const read = () => allowed("search_memory")
  const learn = () => {
    try { return !planning && read() && allowed("save_memory") && (options.canExtract?.() ?? true) }
    catch { return false }
  }
  let cache: { key: string; entries: Candidate[] } | undefined
  let source: { taskId: string; text: string; revision: string } | undefined
  const contextSections: ContextSections = async scope => {
    const base = typeof sections === "function" ? await sections(scope) : sections ?? []
    const { input, signal, taskId } = scope
    signal.throwIfAborted()
    if (!read()) { cache = source = undefined; return base }
    const scopes = await owners(options, sessionId).catch(() => [{ scope: "session" as const, id: sessionId }])
    const snapshots = await Promise.all(scopes.map(owner => options.store.snapshot(owner).catch(() => null)))
    signal.throwIfAborted()
    const first = snapshots[0]
    if (taskId && source?.taskId !== taskId && first?.ok && options.extractor && learn())
      source = { taskId, text: input, revision: first.data.revision }
    const key = JSON.stringify([taskId, input, scopes, snapshots.map(r => r?.ok ? r.data.revision : null)])
    if (!taskId || cache?.key !== key) {
      const seen = new Set<string>()
      const candidates: Candidate[] = []
      for (const [i, result] of snapshots.entries()) {
        if (!result?.ok) continue
        for (const entry of result.data.items) {
          if (seen.has(entry.key)) continue
          seen.add(entry.key)
          candidates.push({ ...entry, scope: scopes[i].scope })
        }
      }
      if (!read()) return base
      const ranked = await rank(options, candidates, input, signal, scope.mode === "preview")
      signal.throwIfAborted()
      // The project may move or a fact may be forgotten while a vector service is in flight.
      if (options.embedding && scope.mode === "request" && input && candidates.length) {
        if (JSON.stringify(scopes) !== JSON.stringify(await owners(options, sessionId).catch(() => []))) return base
        const current = await Promise.all(scopes.map(owner => options.store.snapshot(owner).catch(() => null)))
        if (current.some((row, i) => !row?.ok || row.data.revision !== snapshots[i]?.data?.revision)) return base
      }
      cache = { key, entries: ranked.slice(0, 3) }
    }
    if (!read()) return base
    return [...base, ...cache.entries.map(item => ({ kind: "memory" as const, content: JSON.stringify(item) }))]
  }
  return { contextSections, onTaskComplete(taskId: string, reply: string) {
    if (source?.taskId === taskId && learn())
      jobs.enqueue(options, sessions, sessionId, taskId, source.revision, { text: source.text, reply }, learn)
    source = cache = undefined
  } }
}
