import { failure, success } from "../result.js"
import { type Ask, answersSchema } from "../../interfaces/tools.js"

export { askSchema, answerSchema, answersSchema, type Ask, type Answer } from "../../interfaces/tools.js"

export function validateAnswers(ask: Ask, input: unknown) {
  const parsed = answersSchema.safeParse(input)
  if (!parsed.success) return failure("答案格式无效")
  const answers = parsed.data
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
