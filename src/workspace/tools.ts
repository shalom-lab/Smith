import type { IStorage } from "../interfaces/storage.js"
import type { SessionResource } from "../interfaces/session.js"
import { MemoryStorage } from "../kernel/storage/storage.js"
import { smithToolCategories } from "../kernel/tools/categories.js"
import { z } from "zod"
import { waitWithSignal } from "../kernel/abort.js"
import { failure, success } from "../kernel/result.js"
import { splitsCharacter } from "../kernel/text.js"
import { validateWorkspacePath, validateWorkspaceText } from "./files.js"
import { defineTool } from "../kernel/tools/definition.js"
import type { Result } from "../interfaces/result.js"
import { TOOL_ERRORS, type TaskScope, type ToolContext, type ToolDefinition, type ToolScope } from "../interfaces/tools.js"
import type { WorkspaceEntry, WorkspaceFiles, WorkspaceMount, WorkspaceText } from "../interfaces/workspace.js"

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
const workspaceText = z.string().superRefine((text, ctx) => {
  const valid = validateWorkspaceText(text)
  if (!valid.ok) ctx.addIssue({ code: "custom", message: valid.msg })
})
const writeInput = z.strictObject({
  path: pathSchema,
  text: workspaceText.describe("Complete UTF-8 text to save. Replaces the entire file."),
  expectedRevision: z.string().min(1).nullable().optional()
    .describe("Use the revision from read_file for edits or null to create only. Omit to preview the current version.")
})
const editInput = z.strictObject({
  path: pathSchema,
  expectedRevision: z.string().min(1).describe("Required revision returned by read_file."),
  oldText: workspaceText.min(1).describe("Literal text that appears exactly once. Include surrounding text to disambiguate."),
  newText: workspaceText.describe("Literal replacement, including exact whitespace. Empty removes the matched text.")
})
type EditInput = z.output<typeof editInput>
type FileChange = z.output<typeof writeInput> | EditInput
const targetSchema = z.tuple([z.string().min(1).nullable(), z.string()])
const mountIdPattern = /^[A-Za-z0-9._:-]{1,128}$/

/** 文件工具的短纸条：只留路径、版本和合法目录 ID，不留正文。目录 ID 不合法时整张纸条作废。 */
export function fileReceipt(result: Result<unknown>): string | undefined {
  if (!result.ok || !result.data || typeof result.data !== "object") return undefined
  const data = result.data as Record<string, unknown>
  if (typeof data.path !== "string" || data.path.length === 0 || data.path.length > 512) return undefined
  const rawMount = typeof data.mountId === "string" ? data.mountId : typeof data.rootId === "string" ? data.rootId : undefined
  if (rawMount !== undefined && !mountIdPattern.test(rawMount)) return undefined
  const revision = typeof data.revision === "string" && data.revision.length > 0 && data.revision.length <= 128
    ? data.revision : undefined
  return [data.path, revision && "版本 " + revision, rawMount && "目录 " + rawMount].filter(Boolean).join(" ")
}

function applyEdit(input: EditInput, file: WorkspaceText): Result<string> {
  if (file.revision !== input.expectedRevision) return failure("文件版本已改变，请重新读取文件再编辑", TOOL_ERRORS.stalePreview)
  const start = file.text.indexOf(input.oldText)
  if (start < 0) return failure("找不到完全匹配的原文，请重新读取并核对空格和换行", 422)
  if (file.text.indexOf(input.oldText, start + 1) !== -1) return failure("原文匹配多处，请补充前后文以定位唯一位置", 422)
  if (input.oldText === input.newText) return failure("替换内容与原文相同", 422)
  const text = file.text.slice(0, start) + input.newText + file.text.slice(start + input.oldText.length)
  const valid = validateWorkspaceText(text)
  return valid.ok ? success(text) : valid
}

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

async function targetToken(input: FileChange, revision: string | null, target?: MountTarget) {
  const content = "text" in input ? { text: input.text } : { oldText: input.oldText, newText: input.newText }
  // Keep the serialized field order for outstanding smith.write_file/1 approvals.
  const payload = JSON.stringify({ path: input.path, ...content, expectedRevision: input.expectedRevision, revision,
    ...(target && { destination: [target.scopeId, target.mount.id, target.mount.workspaceId] }) })
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload))
  const digest = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, "0")).join("")
  return JSON.stringify([revision, digest])
}

const receiptSchema = z.object({
  operationId: z.string(), taskId: z.string(), name: z.string(), approvalScope: z.string().optional(),
  target: z.string(), previousRevision: z.string().nullable(), revision: z.string().min(1)
})

/** One confirmed write per session. Missing evidence never proves a write failed. */
export class FileWriteReceipts implements SessionResource {
  constructor(private readonly store: IStorage = new MemoryStorage()) {}

  private key(sessionId: string) { return JSON.stringify(["smith:file-receipt", sessionId]) }

  async save(sessionId: string, receipt: z.infer<typeof receiptSchema>) {
    return this.store.set(this.key(sessionId), receipt)
  }

  async read(sessionId: string) {
    const stored = await this.store.get(this.key(sessionId))
    if (!stored.ok) return stored
    const parsed = receiptSchema.safeParse(stored.data)
    return success(parsed.success ? parsed.data : null)
  }

  removeSession(sessionId: string) { return this.store.remove(this.key(sessionId)) }
}

const mountSelector = { mountId: z.string().min(1).optional()
  .describe("Directory ID from list_mounts. Omit for the default workspace. Paths are relative to this workspace.") }
const mountsInput = z.strictObject({
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(64).default(16)
})
/** Mount lookups a project or session grants to file tools. Access is checked against the task's scope. */
export interface MountAccess {
  listMounts(scope: ToolScope): Promise<Result<readonly (WorkspaceMount & { source?: "project" | "session" })[]>>
  withMount<T>(scope: ToolScope, mountId: string | undefined, access: "read" | "write",
    work: (mount: WorkspaceMount) => Promise<Result<T>>): Promise<Result<T>>
}
/** kind selects the approval revision and whether the task scope must carry session mounts. */
export interface MountedFiles {
  receipts?: FileWriteReceipts
  kind: "session" | "project"
  mounts: MountAccess
  scopeId: string
  resolveWorkspace: (workspaceId: string) => WorkspaceFiles
}
type MountTarget = { scopeId: string; mount: WorkspaceMount }
type SelectedMount = { mountId?: string }
type FileSource = { files: WorkspaceFiles; approvalScope?: string; receipts?: FileWriteReceipts } | MountedFiles

/** 单个工作区的文件工具。approvalScope 标识这个工作区，提供时审批可以跨重启保留。 */
export function fileTools(files: WorkspaceFiles, approvalScope?: string, receipts?: FileWriteReceipts): ToolDefinition[] {
  return buildFileTools({ files, receipts, ...(approvalScope && { approvalScope }) })
}

/** 按任务授权的挂载点解析根目录的文件工具。 */
export function mountedFileTools(source: MountedFiles): ToolDefinition[] {
  return buildFileTools(source)
}

function buildFileTools(source: FileSource): ToolDefinition[] {
  const receipts = source.receipts ?? new FileWriteReceipts()
  const scoped = "mounts" in source ? source : undefined
  const accessDenied = () => failure("本次任务没有对应的目录授权", 403)
  async function withFiles<T>(mountId: string | undefined, task: TaskScope, access: "read" | "write",
    run: (files: WorkspaceFiles, target?: MountTarget) => Promise<Result<T>>): Promise<Result<T>> {
    if ("files" in source) return run(source.files)
    const scope = task.toolScope
    if (!scope || scope.id !== source.scopeId || (source.kind === "session") !== !!scope.sessionMounts) return accessDenied()
    return source.mounts.withMount(scope, mountId, access, mount =>
      run(source.resolveWorkspace(mount.workspaceId), { scopeId: source.scopeId, mount }))
  }

  const approvalScope = "files" in source ? source.approvalScope : undefined
  function changeTool<I extends FileChange & SelectedMount>(name: "write_file" | "edit_file", description: string,
    input: z.ZodType<I>): ToolDefinition {
    return defineTool({
      name, description, inputSchema: input, category: smithToolCategories.file,
      receipt: (_args, result) => fileReceipt(result),
      revision: scoped ? "smith." + scoped.kind + "." + name + "/1" : approvalScope && "smith." + name + "/1:" + approvalScope,
      prepare(args: I, { signal, task }: ToolContext) {
        return withFiles(args.mountId, task, "write", async (files, target) => {
          const file = await waitWithSignal(signal, () => files.readText(args.path, signal))
          if (!file.ok && file.code !== 404) return file
          const revision = file.data?.revision ?? null
          let text: string
          if ("text" in args) {
            if (args.expectedRevision !== undefined && args.expectedRevision !== revision)
              return failure("文件状态与预期版本不同，请重新读取文件再编辑", TOOL_ERRORS.stalePreview)
            text = args.text
          } else {
            if (!file.ok) return file
            const edit = applyEdit(args, file.data)
            if (!edit.ok) return edit
            text = edit.data
          }
          const heading = target ? "工作区目录 " + quoted(target.mount.label) + " (" + quoted(target.mount.id) + ")\n" : ""
          return success({ preview: heading + previewChange(args.path, file.data, text), preconditionToken: await targetToken(args, revision, target) })
        })
      },
      checkOutcome(args: I, { task, operationId }: ToolContext) {
        return withFiles<import("../interfaces/tools.js").OperationOutcome>(args.mountId, task, "write", async (_, target) => {
          const saved = await receipts.read(task.sessionId)
          if (!saved.ok) return saved
          const item = saved.data
          if (!item || item.taskId !== task.taskId || item.operationId !== operationId || item.name !== name ||
              item.approvalScope !== approvalScope || item.target !== await targetToken(args, item.previousRevision, target))
            return success({ status: "unknown" })
          return success({ status: "completed", result: success({ ...(target && { mountId: target.mount.id }),
            path: args.path, revision: item.revision }) })
        })
      },
      executeApproved(args: I, token: string, { signal, task, operationId }: ToolContext) {
        return withFiles(args.mountId, task, "write", async (files, target) => {
          let parsed
          try { parsed = targetSchema.parse(JSON.parse(token)) }
          catch { return failure("文件审批标记无效，请重新预览", TOOL_ERRORS.stalePreview) }
          const [revision] = parsed
          if ((args.expectedRevision !== undefined && args.expectedRevision !== revision) ||
            await targetToken(args, revision, target) !== token) return failure("批准的文件或内容已改变，请重新预览", TOOL_ERRORS.stalePreview)
          let text: string
          if ("text" in args) text = args.text
          else {
            const current = await waitWithSignal(signal, () => files.readText(args.path, signal))
            if (!current.ok) return current
            const edit = applyEdit(args, current.data)
            if (!edit.ok) return edit
            text = edit.data
          }
          signal.throwIfAborted()
          const written = await files.writeText(args.path, text, revision, signal)
          if (!written.ok) return written
          try {
            await receipts.save(task.sessionId, { operationId, taskId: task.taskId, name,
              ...(approvalScope && { approvalScope }), target: token, previousRevision: revision, revision: written.data.revision })
          } catch { /* A missing receipt leaves the outcome unknown, never retry a successful write here. */ }
          return success({ ...(target && { mountId: target.mount.id }), path: args.path, revision: written.data.revision })
        })
      }
    })
  }

  const tools: ToolDefinition[] = []
  if (scoped) tools.push(defineTool({
    name: "list_mounts", category: smithToolCategories.file, readOnly: true, inputSchema: mountsInput,
    description: "列出本次任务可用的工作区目录、稳定 ID 和读写权限。Omit mountId in file tools to use the default workspace.",
    async execute({ cursor = "", limit }, { signal, task }) {
      const scope = task.toolScope
      if (!scope || scope.id !== scoped.scopeId || (scoped.kind === "session") !== !!scope.sessionMounts) return accessDenied()
      const available = await waitWithSignal(signal, () => scoped.mounts.listMounts(scope))
      if (!available.ok) return available
      const first = available.data[0]?.id
      const primaryMountId = scope.defaultMountId !== undefined
        ? (available.data.some(m => m.id === scope.defaultMountId) ? scope.defaultMountId ?? undefined : undefined)
        : scope.sessionMounts && scope.version === 0 && first !== scope.sessionMounts[0] ? undefined : first
      const ordered = available.data.filter(mount => mount.id > cursor)
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      const items = ordered.slice(0, limit).map(mount => ({ mountId: mount.id, label: mount.label, mode: mount.mode,
        ...("source" in mount && { source: mount.source }) }))
      const hasMore = ordered.length > limit
      return success({ ...(primaryMountId && { primaryMountId }), items, hasMore, ...(hasMore && { nextCursor: ordered[limit - 1].id }) })
    }
  }))
  if (!("files" in source) || source.files.listDirectory) tools.push(defineTool({
    name: "list_files", category: smithToolCategories.file, readOnly: true,
    description: "列出工作区目录的直接子项。Browse file or directory names; continue with the same directory and nextCursor.",
    inputSchema: (scoped ? listInput.extend(mountSelector) : listInput) as z.ZodType<z.output<typeof listInput> & SelectedMount>,
    execute: (args, { signal, task }) => withFiles(args.mountId, task, "read", async (files, target) => {
      if (!files.listDirectory) return failure("此目录未提供浏览能力", 501)
      const { directory, cursor = "", limit } = args
      const result = await waitWithSignal(signal, () => files.listDirectory!(directory, signal))
      if (!result.ok) return result
      const ordered = result.data.map(entry => ({ entry, key: entryKey(entry) }))
        .filter(row => row.key > cursor).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
      const items = ordered.slice(0, limit).map(({ entry }) => ({ path: entry.path, kind: entry.kind }))
      const hasMore = ordered.length > limit
      return success({ ...(target && { mountId: target.mount.id }), items, hasMore,
        ...(hasMore && { nextCursor: ordered[limit - 1].key }) })
    })
  }))
  tools.push(defineTool({
    name: "read_file", category: smithToolCategories.file, readOnly: true,
    receipt: (_args, result) => fileReceipt(result),
    description: "分段读取工作区文本文件。Read text, then continue with nextOffset and revision.",
    inputSchema: (scoped ? readInput.extend(mountSelector) : readInput) as z.ZodType<z.output<typeof readInput> & SelectedMount>,
    execute: (args, { signal, task }) => withFiles(args.mountId, task, "read", async (files, target) => {
      const { path, offset, length, revision } = args
      const file = await waitWithSignal(signal, () => files.readText(path, signal))
      if (!file.ok) return file
      if (revision !== undefined && file.data.revision !== revision) return failure("文件版本已改变，请从头读取", 409)
      const { text } = file.data
      if (offset > text.length || splitsCharacter(text, offset)) return failure("文件偏移量超出范围或位于字符中间", 400)
      let end = Math.min(offset + length, text.length)
      if (splitsCharacter(text, end)) end--
      return success({ ...(target && { mountId: target.mount.id }), path, text: text.slice(offset, end),
        revision: file.data.revision, offset, totalLength: text.length, nextOffset: end < text.length ? end : null })
    })
  }))
  tools.push(changeTool("write_file", "新建或替换工作区文本文件。Write complete file text; use expectedRevision for edits.",
    (scoped ? writeInput.extend(mountSelector) : writeInput) as z.ZodType<z.output<typeof writeInput> & SelectedMount>))
  tools.push(changeTool("edit_file", "局部编辑已有工作区文件。Use read_file first, then replace one unique literal match at its revision.",
    (scoped ? editInput.extend(mountSelector) : editInput) as z.ZodType<EditInput & SelectedMount>))
  return tools
}
