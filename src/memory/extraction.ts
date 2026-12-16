import { waitWithSignal } from "../core/abort.js"
import { success } from "../core/result.js"
import type { MemoryExtractor, MemoryOptions, MemoryEntry } from "../interfaces/memory.js"
import type { SessionStore } from "../interfaces/session.js"

/** Offline, deliberately conservative. Never infers preferences from assistant or tool output. */
export const localMemoryExtractor: MemoryExtractor = {
  async extract({ text }) {
    const entries: MemoryEntry[] = []
    for (const line of text.split(/[\n。！？]/).slice(0, 12)) {
      const sentence = line.trim()
      if (sentence.length > 160 || /密码|密钥|令牌|验证码|证件|token|secret|password|api.?key|sk-|https?:|@/i.test(sentence)) continue
      const fact = /^我的([^，,：:=]{1,20}?)(?:是|为|[:：=])(.+)$/u.exec(sentence)
      const preference = /^我(?:更)?(?:喜欢|偏好|习惯)(.+)$/u.exec(sentence)
      if (fact) entries.push({ key: fact[1], value: fact[2], kind: "fact" })
      else if (preference) entries.push({ key: "偏好 · " + preference[1].slice(0, 40), value: sentence, kind: "preference" })
      if (entries.length === 3) break
    }
    return entries
  }
}

/** Background work is owned by the kernel. It never holds a session lease during extraction. */
export class MemoryJobs {
  private readonly pending = new Set<Promise<void>>()
  private readonly controller = new AbortController()
  close() { this.controller.abort() }
  async flush() { await Promise.all(this.pending) }

  enqueue(options: MemoryOptions, sessions: SessionStore, sessionId: string, taskId: string, revision: string,
    input: { text: string; reply: string }, allowed: () => boolean) {
    const { extractor, store } = options
    const owner = sessions.ownership
    if (!extractor || !owner || !input.text || this.controller.signal.aborted) return
    const work = async () => {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(15000)])
      for (let attempt = 0; attempt < 2; attempt++) {
        await new Promise(resolve => setTimeout(resolve, attempt ? 150 : 0))
        if (signal.aborted || !allowed()) return
        try {
          const entries = await waitWithSignal(signal, () => extractor.extract(input, signal))
          if (!entries.length || signal.aborted || !allowed()) return
          const saved = await owner.runExclusive(sessionId, async () => {
            const session = await (sessions.inspectRecent?.(sessionId) ?? sessions.load(sessionId))
            if (!session.ok) return session
            if (!session.data || session.data.taskId !== taskId || session.data.active || !allowed()) return success(undefined)
            return store.learn({ scope: "session", id: sessionId }, entries, revision, signal)
          })
          if (saved.ok || saved.code === 409 || saved.code === 400) return
        } catch { if (signal.aborted) return }
      }
    }
    const job = work().catch(() => {}).finally(() => this.pending.delete(job))
    this.pending.add(job)
  }
}
