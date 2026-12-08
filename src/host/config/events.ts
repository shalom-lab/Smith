import { emitSafely } from "../../kernel/events.js"
import type { EventSink } from "../../interfaces/events.js"

const details = {
  config_changed: "应用配置已更新", prompts_changed: "提示词模板已更新",
  providers_changed: "Provider 配置已更新", default_model_changed: "默认模型已更新"
} as const

/** Publish invalidations only. Names, values, prompts and credential references stay private. */
export function settingsChanged(events: EventSink | undefined, type: keyof typeof details) {
  emitSafely(events, { type, detail: details[type] })
}
