import { z } from "zod"
import { failure, success } from "../core/result.js"
const id = z.string().trim().min(1)
const choice = z.object({ id, label: id })
const choices = z.array(choice).min(1).refine(xs => new Set(xs.map(x => x.id)).size === xs.length)
const common = { id, prompt: id }
export const askSchema = z.object({ responder: z.string().trim().min(1).optional(), questions: z.array(z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("text") }),
  z.object({ ...common, kind: z.literal("single_select"), options: choices, allowOther: z.boolean() }),
  z.object({ ...common, kind: z.literal("multi_select"), options: choices, allowOther: z.boolean() })
])).min(1).refine(xs => new Set(xs.map(x => x.id)).size === xs.length) })
export type Ask = z.infer<typeof askSchema>
export interface Answer { questionId: string; text?: string; optionIds?: string[]; otherText?: string }
export function validateAnswers(ask: Ask, answers: Answer[]) {
  if (answers.length !== ask.questions.length) return failure("请回答所有问题")
  for (const q of ask.questions) {
    const a = answers.find(item => item.questionId === q.id)
    if (!a) return failure("缺少问题答案")
    const selected = a.optionIds ?? []
    if (q.kind === "text") {
      if (!a.text?.trim() || selected.length || a.otherText !== undefined) return failure("需要文本答案")
    } else {
      const other = a.otherText?.trim()
      const count = selected.length + Number(Boolean(other))
      if (a.text !== undefined || (a.otherText !== undefined && (!q.allowOther || !other)) ||
          !count || (q.kind === "single_select" && count !== 1) ||
          new Set(selected).size !== selected.length || selected.some(value => !q.options.some(o => o.id === value))) {
        return failure("选项或自填答案无效")
      }
    }
  }
  return success(answers)
}
