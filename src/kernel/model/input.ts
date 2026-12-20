import { startsTurn } from "./adapter.js"
import { forContinuationScope } from "./continuation.js"
import { success } from "../result.js"
import type { AgentInput, Message, ModelCapabilities } from "../../interfaces/model.js"
import type { QueuedMessage } from "../../interfaces/persistence.js"
import { modelFailure } from "./errors.js"

export function queuedInput(entry: Pick<QueuedMessage, "text" | "images">): AgentInput {
  return entry.images ? { text: entry.text, images: entry.images } : entry.text
}

export function userMessage(input: AgentInput, steer = false): Extract<Message, { role: "user" }> {
  return { role: "user", ...(typeof input === "string" ? { content: input } : { content: input.text, images: input.images }),
    ...(steer && { steer: true }) }
}

function supportsImages(capabilities: ModelCapabilities) {
  return capabilities.inputModalities?.includes("image") ?? capabilities.vision
}

export function checkInput(input: AgentInput, capabilities: ModelCapabilities) {
  if (typeof input !== "string" && !supportsImages(capabilities))
    return modelFailure("invalid_request", "当前模型不支持图片输入", 400)
  if ((typeof input === "string" ? input : input.text) && capabilities.inputModalities && !capabilities.inputModalities.includes("text"))
    return modelFailure("invalid_request", "当前模型不支持文本输入", 400)
  return success(undefined)
}

/** Preserve the durable transcript while hiding prior images from a text-only model or summarizer. */
export function omitImages(row: Message): Message {
  if (row.role !== "user" || !row.images) return row
  const { images, ...rest } = row
  return { ...rest, content: row.content + "[已省略 " + images.length + " 张历史图片]" }
}

export function modelHistory(history: readonly Message[], capabilities: ModelCapabilities, scope?: string) {
  let turn = 0
  if (!supportsImages(capabilities)) {
    for (let i = history.length - 1; i >= 0; i--) {
      if (startsTurn(history[i])) { turn = i; break }
    }
  }
  return history.map((row, index) => forContinuationScope(index < turn ? omitImages(row) : row, scope))
}
