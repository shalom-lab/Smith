import { waitWithSignal } from "./abort.js"

/** Stop waiting for custom transports that ignore cancellation and release any late body. */
export function fetchWithSignal(request: typeof fetch, url: URL, signal: AbortSignal, init: RequestInit) {
  return waitWithSignal(signal, async () => {
    const response = await request(url, { ...init, signal, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer" })
    if (signal.aborted) {
      void response.body?.cancel().catch(() => {})
      signal.throwIfAborted()
    }
    return response
  })
}

export class ResponseReadError extends Error {}

async function* responseChunks(response: Response, signal: AbortSignal, remaining = Infinity) {
  if (!response.body) throw new ResponseReadError("缺少响应流")
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener("abort", cancel, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      remaining -= value?.byteLength ?? 0
      if (remaining < 0) throw new ResponseReadError("响应正文过大")
      let text: string
      try { text = decoder.decode(value, { stream: !done }) }
      catch { throw new ResponseReadError("响应正文包含无效的 UTF-8 数据") }
      yield { text, done }
      if (done) return
    }
  } finally {
    signal.removeEventListener("abort", cancel)
    cancel()
    reader.releaseLock()
  }
}

export async function readJson(response: Response, signal: AbortSignal, maxBytes?: number): Promise<unknown> {
  const parts: string[] = []
  for await (const { text } of responseChunks(response, signal, maxBytes)) parts.push(text)
  return JSON.parse(parts.join(""))
}

export async function* readSseData(response: Response, signal: AbortSignal, maxBytes?: number): AsyncGenerator<string> {
  let pending = ""
  let data: string[] = []
  const newline = /\r\n|\n|\r/g
  for await (const { text, done } of responseChunks(response, signal, maxBytes)) {
    // Only the trailing CR can combine with the next chunk's first byte.
    newline.lastIndex = pending.endsWith("\r") ? pending.length - 1 : pending.length
    pending += text
    let start = 0
    let separator: RegExpExecArray | null
    while ((separator = newline.exec(pending))) {
      if (!done && separator[0] === "\r" && newline.lastIndex === pending.length) break
      const line = pending.slice(start, separator.index)
      start = newline.lastIndex
      if (line === "data" || line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""))
      if (line || !data.length) continue
      const event = data.join("\n")
      data = []
      yield event
    }
    pending = pending.slice(start)
    if (done && (pending || data.length)) throw new ResponseReadError("模型响应流被截断")
  }
}
