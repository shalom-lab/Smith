import { smithToolCategories } from "./categories.js"
import { z } from "zod"
import { success } from "../result.js"
import type { ToolRegistry } from "./registry.js"
import type { Result } from "../../interfaces/result.js"

export function registerStatusTool(registry: ToolRegistry): Result<void> {
  return registry.registerBuiltinGroup(smithToolCategories.status, group => group.register("report_status",
    "向用户报告一句当前任务的进度。界面通过当前工具调用接收这段文本。",
    z.strictObject({ text: z.string().trim().min(1).max(400) }),
    async ({ text }, _signal, reportProgress) => {
      reportProgress(text)
      return success(null)
    }))
}
