import { describe, failure } from "../../kernel/result.js"
import { settingsChanged } from "./events.js"
import type { Result } from "../../interfaces/result.js"
import type { EventSink } from "../../interfaces/events.js"
import type { IStorage, JsonValue } from "../../interfaces/storage.js"

export class ConfigManager {
  constructor(private readonly storage: IStorage, private readonly events?: EventSink) {}

  async get(name: string): Promise<Result<JsonValue | null>> {
    if (typeof name !== "string" || !name.trim()) return failure("配置名称需要非空文本")
    try { return await this.storage.get("smith:config:" + name) }
    catch (error) { return failure(describe(error)) }
  }

  async set(name: string, value: JsonValue): Promise<Result<void>> {
    if (typeof name !== "string" || !name.trim()) return failure("配置名称需要非空文本")
    try {
      const result = await this.storage.set("smith:config:" + name, value)
      if (result.ok) settingsChanged(this.events, "config_changed")
      return result
    }
    catch (error) { return failure(describe(error)) }
  }

  async remove(name: string): Promise<Result<void>> {
    if (typeof name !== "string" || !name.trim()) return failure("配置名称需要非空文本")
    try {
      const result = await this.storage.remove("smith:config:" + name)
      if (result.ok) settingsChanged(this.events, "config_changed")
      return result
    }
    catch (error) { return failure(describe(error)) }
  }
}
