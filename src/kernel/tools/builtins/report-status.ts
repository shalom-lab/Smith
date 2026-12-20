import { z } from "zod"
import type { ToolDefinition } from "../../../interfaces/tools.js"
import { success } from "../../result.js"
import { smithToolCategories } from "../categories.js"

export const reportStatusTool: ToolDefinition<{ text: string }> = {
  name: "report_status", category: smithToolCategories.status, readOnly: true,
  description: "向用户报告一句当前任务的进度。界面通过当前工具调用接收这段文本。",
  inputSchema: z.strictObject({ text: z.string().trim().min(1).max(400) }),
  async execute({ text }, ctx) {
    ctx.reportProgress(text)
    return success(null)
  }
}
