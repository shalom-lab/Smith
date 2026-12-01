import { smithToolCategories } from "./categories.js"
import { z } from "zod"
import { waitWithSignal } from "../core/abort.js"
import { failure, success, type Result } from "../core/result.js"
import { splitsCharacter } from "../core/text.js"
import { validateWorkspacePath, validateWorkspaceText, type WorkspaceEntry, type WorkspaceFiles, type WorkspaceText } from "../workspace/files.js"
import { boundGuardRevision, STALE_APPROVAL, type ApprovalBinding, type ToolRegistry } from "./registry.js"

const pathSchema = z.string().min(1).describe("Path relative to the host workspace. Use / between components.")
  .transform((path, ctx) => {
    const parsed = validateWorkspacePath(path)
    if (parsed.ok) return parsed.data
    ctx.addIssue({ code: "custom", message: parsed.msg })
    return z.NEVER
  })
const readInput = z.strictObject({
  path: pathSchema,
  offset: z.number().int().nonnegative().default(0).describe("UTF-16 offset, or nextOffset from the last page."),
  length: z.number().int().min(2).max(4096).default(1024).describe("Maximum UTF-16 code units per page."),
  revision: z.string().min(1).optional().describe("Pass the last page's revision to read the same version.")
})
const listInput = z.strictObject({
  directory: z.union([z.literal(""), pathSchema]).default("").describe("Relative directory; omit for the workspace root."),
  cursor: z.string().min(1).max(4097).optional(), limit: z.number().int().min(1).max(64).default(16)
})
const entryKey = (entry: WorkspaceEntry) => entry.kind === "directory" ? entry.path + "/" : entry.path
const writeInput = z.strictObject({
  path: pathSchema,
  text: z.string().superRefine((text, ctx) => {
    const valid = validateWorkspaceText(text)
    if (!valid.ok) ctx.addIssue({ code: "custom", message: valid.msg })
  }).describe("Complete UTF-8 text to save. Replaces the entire file."),
  expectedRevision: z.string().min(1).nullable().optional()
    .describe("Use the revision from read_file for edits or null to create only. Omit to preview the current version.")
})
type WriteInput = z.output<typeof writeInput>
const targetSchema = z.tuple([z.string().min(1).nullable(), z.string()])

function quoted(text: string) {
  // JSON escapes terminal control bytes. Also quote bidi controls and Unicode line separators in previews.
  return JSON.stringify(text).replace(/[\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"))
}

function fragment(text: string) {
  if (text.length <= 480) return quoted(text)
  const head = splitsCharacter(text, 240) ? 239 : 240
  const tail = text.length - (splitsCharacter(text, text.length - 240) ? 239 : 240)
  return quoted(text.slice(0, head)) + " …〔省略 " + (tail - head) + " 个 UTF-16 码元〕… " + quoted(text.slice(tail))
}

function previewChange(path: string, current: WorkspaceText | null, text: string) {
  if (current === null) return "新建工作区文件 " + quoted(path) + "\n写入 " + fragment(text)
  const before = current.text
  if (before === text) return "写入工作区文件 " + quoted(path) + "，内容与当前版本相同"
  // Display the changed region; an edit near the end of a long file must still be visible.
  let start = 0
  const limit = Math.min(before.length, text.length)
  while (start < limit && before[start] === text[start]) start++
  if (splitsCharacter(before, start) || splitsCharacter(text, start)) start--
  let suffix = 0
  while (suffix < limit - start && before[before.length - 1 - suffix] === text[text.length - 1 - suffix]) suffix++
  if (splitsCharacter(before, before.length - suffix) || splitsCharacter(text, text.length - suffix)) suffix--
  return "替换工作区文件 " + quoted(path) + "，变更从 UTF-16 偏移 " + start + " 开始\n原文 " +
    fragment(before.slice(start, before.length - suffix)) + "\n新文 " + fragment(text.slice(start, text.length - suffix))
}

async function targetToken(input: WriteInput, revision: string | null) {
  const payload = JSON.stringify({ path: input.path, text: input.text, expectedRevision: input.expectedRevision, revision })
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload))
  const digest = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("")
  return JSON.stringify([revision, digest])
}

/** The injected adapter owns the workspace root. File access is granted separately to each agent. */
export function registerFileTools(registry: ToolRegistry, files: WorkspaceFiles, binding?: ApprovalBinding): Result<void> {
  return registry.registerBuiltinGroup(smithToolCategories.file, group => {
    const list = files.listDirectory?.bind(files)
    if (list) {
      const listed = group.register("list_files", "列出工作区目录的直接子项。Browse file or directory names; continue with the same directory and nextCursor.",
        listInput, async ({ directory, cursor = "", limit }, signal) => {
          const result = await waitWithSignal(signal, () => list(directory, signal))
          if (!result.ok) return result
          const ordered = result.data.map(entry => ({ entry, key: entryKey(entry) }))
            .filter(row => row.key > cursor).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
          const items = ordered.slice(0, limit).map(({ entry }) => ({ path: entry.path, kind: entry.kind }))
          const hasMore = ordered.length > limit
          return success({ items, hasMore, ...(hasMore && { nextCursor: ordered[limit - 1].key }) })
        })
      if (!listed.ok) return listed
    }
    const read = group.register("read_file", "分段读取工作区文本文件。Read text, then continue with nextOffset and revision.",
      readInput, async ({ path, offset, length, revision }, signal) => {
        const file = await waitWithSignal(signal, () => files.readText(path, signal))
        if (!file.ok) return file
        if (revision !== undefined && file.data.revision !== revision) return failure("文件版本已改变，请从头读取", 409)
        const { text } = file.data
        if (offset > text.length || splitsCharacter(text, offset)) return failure("文件偏移量超出范围或位于字符中间", 400)
        let end = Math.min(offset + length, text.length)
        if (splitsCharacter(text, end)) end--
        return success({ path, text: text.slice(offset, end), revision: file.data.revision, offset,
          totalLength: text.length, nextOffset: end < text.length ? end : null })
      })
    if (!read.ok) return read
    return group.registerGuarded("write_file", "新建或替换工作区文本文件。Write complete file text; use expectedRevision for edits.",
      writeInput, {
        revision: boundGuardRevision("smith.write_file/1", binding),
        async prepare(input, signal) {
          const file = await waitWithSignal(signal, () => files.readText(input.path, signal))
          if (!file.ok && file.code !== 404) return file
          const revision = file.data?.revision ?? null
          if (input.expectedRevision !== undefined && input.expectedRevision !== revision)
            return failure("文件状态与预期版本不同，请重新读取文件再编辑", STALE_APPROVAL)
          return success({ preview: previewChange(input.path, file.data, input.text), preconditionToken: await targetToken(input, revision) })
        },
        async executeApproved(input, token, signal) {
          let target
          try { target = targetSchema.parse(JSON.parse(token)) }
          catch { return failure("文件审批标记无效，请重新预览", STALE_APPROVAL) }
          const [revision] = target
          if ((input.expectedRevision !== undefined && input.expectedRevision !== revision) ||
            await targetToken(input, revision) !== token) return failure("批准的文件或内容已改变，请重新预览", STALE_APPROVAL)
          signal.throwIfAborted()
          const written = await files.writeText(input.path, input.text, revision, signal)
          return written.ok ? { ...written, data: { path: input.path, revision: written.data.revision } } : written
        }
      })
  })
}
