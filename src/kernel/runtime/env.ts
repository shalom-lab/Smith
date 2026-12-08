import type { EventOrigin } from "../../interfaces/events.js"
import type { RuntimeOptions } from "../../interfaces/runtime.js"
import type { ToolDispatcher } from "../../interfaces/tools.js"

/** 一个运行时实例的依赖：宿主传入的选项、按授权建好的工具入口和事件来源。 */
export interface RuntimeEnv {
  readonly options: RuntimeOptions
  readonly sessionId: string
  readonly tools: ToolDispatcher
  readonly origin: EventOrigin
}

