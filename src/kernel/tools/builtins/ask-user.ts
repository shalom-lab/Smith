import { describe, failure } from "../../result.js"
import { defineTool } from "../definition.js"
import { smithToolCategories } from "../categories.js"
import { validateAnswers } from "../questions.js"
import { askSchema, type Answer, type Ask, type ToolContext, type ToolDefinition } from "../../../interfaces/tools.js"
import type { Result } from "../../../interfaces/result.js"

/** 把问题交给另一个 Agent 回答。responder 为空或 human 时问用户，任务挂起。 */
export type AnswerDelegate = (responder: string, ask: Ask, ctx: ToolContext) => Promise<Result<Answer[]>>

export function askUserTool(roles: readonly string[] = [], answer?: AnswerDelegate): ToolDefinition {
  return defineTool({
    name: "ask_user", category: smithToolCategories.interaction, readOnly: true, inputSchema: askSchema,
    description: "Ask for missing information. For earlier work, first check the conversation or workspace with available tools; ask if the reference is still unclear." +
      (answer && roles.length ? " Set responder to one of these roles to ask an agent instead: " + roles.join(", ") : ""),
    async execute(ask, ctx) {
      if (!ask.responder || ask.responder === "human") return { suspend: ask }
      if (!answer || !roles.includes(ask.responder)) return failure("当前实例未开放该 Agent 回答者：" + ask.responder, 403)
      try {
        const reply = await answer(ask.responder, ask, ctx)
        return reply.ok ? validateAnswers(ask, reply.data) : reply
      } catch (error) { return failure("ask_user 委派失败：" + describe(error)) }
    }
  })
}
