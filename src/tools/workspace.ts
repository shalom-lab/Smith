import { smithToolCategories } from "./categories.js"
import { z } from "zod"
import { waitWithSignal } from "../core/abort.js"
import { failure, success } from "../core/result.js"
import { splitsCharacter } from "../core/text.js"
import { validateWorkspacePath, validateWorkspaceText } from "../workspace/files.js"
import { boundGuardRevision, STALE_APPROVAL, type ToolRegistry } from "./registry.js"
import { MemoryStorage } from "../storage/storage.js"
import type { IStorage } from "../interfaces/storage.js"
import type { SessionResource } from "../interfaces/session.js"
import type { Result } from "../interfaces/result.js"
import type { ApprovalBinding, ExecutionScope, GuardedTool, OperationOutcome } from "../interfaces/tools.js"
import type { WorkspaceEntry, WorkspaceFiles, WorkspaceText } from "../interfaces/workspace.js"
import type { SessionWorkspaces } from "../interfaces/session.js"
import type { ProjectManager, ProjectWorkspace } from "../interfaces/project.js"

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

function applyEdit(input: EditInput, file: WorkspaceText): Result<string> {
  if (file.revision !== input.expectedRevision) return failure("文件版本已改变，请重新读取文件再编辑", STALE_APPROVAL)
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

const mountSelector = { mountId: z.string().min(1).optional()
  .describe("Directory ID from list_mounts. Omit for the default workspace. Paths are relative to this workspace.") }
const mountsInput = z.strictObject({
  cursor: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(64).default(16)
})
type ScopedFiles = {
  kind: "session" | "project"
  mounts: Pick<ProjectManager, "withMount" | "listMounts">
  scopeId: string
  resolveWorkspace: (workspaceId: string) => WorkspaceFiles
}
type MountTarget = { scopeId: string; mount: ProjectWorkspace }
type SelectedMount = { mountId?: string }

const receiptSchema = z.object({
  operationId: z.string(), executionId: z.string(), name: z.string(), approvalScope: z.string().optional(),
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

type FileBinding = ApprovalBinding & { receipts?: FileWriteReceipts }

/** A single workspace retains its original schemas, result shapes and persisted write approvals. */
export function registerFileTools(registry: ToolRegistry, files: WorkspaceFiles, binding?: FileBinding): Result<void> {
  return installFiles(registry, { files }, binding)
}

/** Bind a registry to one project and resolve only mounts authorized for the current task. */
export function registerProjectFileTools(registry: ToolRegistry, projects: ScopedFiles["mounts"], projectId: string,
  resolveWorkspace: (workspaceId: string) => WorkspaceFiles, binding?: FileBinding): Result<void> {
  return installFiles(registry, { kind: "project", mounts: projects, scopeId: projectId, resolveWorkspace }, binding)
}

/** Install file tools for the combined project and session workspace grants. */
export function registerSessionFileTools(registry: ToolRegistry, mounts: Pick<SessionWorkspaces, "listMounts" | "withMount">,
  sessionId: string, resolveWorkspace: (workspaceId: string) => WorkspaceFiles, binding?: FileBinding): Result<void> {
  return installFiles(registry, { kind: "session", mounts, scopeId: sessionId, resolveWorkspace }, binding)
}

function installFiles(registry: ToolRegistry, source: { files: WorkspaceFiles } | ScopedFiles, binding?: FileBinding) {
  const receipts = binding?.receipts ?? new FileWriteReceipts()
  const scoped = "mounts" in source ? source : undefined
  const accessDenied = () => failure("本次任务没有对应的目录授权", 403)
  async function withFiles<T>(mountId: string | undefined, execution: ExecutionScope | undefined, access: "read" | "write",
    run: (files: WorkspaceFiles, target?: MountTarget) => Promise<Result<T>>): Promise<Result<T>> {
    if ("files" in source) return run(source.files)
    const scope = execution?.toolScope
    if (!scope || scope.id !== source.scopeId || (source.kind === "session") !== !!scope.sessionMounts) return accessDenied()
    return source.mounts.withMount(scope, mountId, access, mount =>
      run(source.resolveWorkspace(mount.workspaceId), { scopeId: source.scopeId, mount }))
  }

  function fileGuard(name: "write_file" | "edit_file"): GuardedTool<FileChange & SelectedMount,
    { path: string; revision: string; mountId?: string }> {
    return {
      revision: boundGuardRevision((scoped ? "smith." + scoped.kind + "." : "smith.") + name + "/1", binding),
      prepare(input, signal, execution) {
        return withFiles(input.mountId, execution, "write", async (files, target) => {
          const file = await waitWithSignal(signal, () => files.readText(input.path, signal))
          if (!file.ok && file.code !== 404) return file
          const revision = file.data?.revision ?? null
          let text: string
          if ("text" in input) {
            if (input.expectedRevision !== undefined && input.expectedRevision !== revision)
              return failure("文件状态与预期版本不同，请重新读取文件再编辑", STALE_APPROVAL)
            text = input.text
          } else {
            if (!file.ok) return file
            const edit = applyEdit(input, file.data)
            if (!edit.ok) return edit
            text = edit.data
          }
          const heading = target ? "工作区目录 " + quoted(target.mount.label) + " (" + quoted(target.mount.id) + ")\n" : ""
          return success({ preview: heading + previewChange(input.path, file.data, text),
            preconditionToken: await targetToken(input, revision, target) })
        })
      },
      executeApproved(input, token, signal, _progress, { execution, operationId }) {
        return withFiles(input.mountId, execution, "write", async (files, target) => {
          let parsed
          try { parsed = targetSchema.parse(JSON.parse(token)) }
          catch { return failure("文件审批标记无效，请重新预览", STALE_APPROVAL) }
          const [revision] = parsed
          if ((input.expectedRevision !== undefined && input.expectedRevision !== revision) ||
            await targetToken(input, revision, target) !== token) return failure("批准的文件或内容已改变，请重新预览", STALE_APPROVAL)
          let text: string
          if ("text" in input) text = input.text
          else {
            const current = await waitWithSignal(signal, () => files.readText(input.path, signal))
            if (!current.ok) return current
            const edit = applyEdit(input, current.data)
            if (!edit.ok) return edit
            text = edit.data
          }
          signal.throwIfAborted()
          const written = await files.writeText(input.path, text, revision, signal)
          if (!written.ok) return written
          const version = written.data.revision
          if (execution) {
            // A lost receipt must not turn a committed write into a retryable failure.
            try {
              await receipts.save(execution.sessionId, { operationId, executionId: execution.executionId,
                name, ...(binding && { approvalScope: binding.approvalScope }), target: token, previousRevision: revision, revision: version })
            } catch { /* A later check will report unknown. */ }
          }
          return success({ ...(target && { mountId: target.mount.id }), path: input.path, revision: version })
        })
      }
    }
  }

  return registry.registerBuiltinGroup(smithToolCategories.file, group => {
    if (scoped) {
      const mounts = group.register("list_mounts", "列出本次任务可用的工作区目录、稳定 ID 和读写权限。Omit mountId in file tools to use the default workspace.",
        mountsInput, async ({ cursor = "", limit }, signal, _progress, { execution }) => {
          const scope = execution?.toolScope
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
        })
      if (!mounts.ok) return mounts
    }
    if (!("files" in source) || source.files.listDirectory) {
      const listed = group.register("list_files", "列出工作区目录的直接子项。Browse file or directory names; continue with the same directory and nextCursor.",
        scoped ? listInput.extend(mountSelector) : listInput,
        (input: z.output<typeof listInput> & SelectedMount, signal, _progress, { execution }) =>
          withFiles(input.mountId, execution, "read", async (files, target) => {
            if (!files.listDirectory) return failure("此目录未提供浏览能力", 501)
            const { directory, cursor = "", limit } = input
            const result = await waitWithSignal(signal, () => files.listDirectory!(directory, signal))
            if (!result.ok) return result
            const ordered = result.data.map(entry => ({ entry, key: entryKey(entry) }))
              .filter(row => row.key > cursor).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
            const items = ordered.slice(0, limit).map(({ entry }) => ({ path: entry.path, kind: entry.kind }))
            const hasMore = ordered.length > limit
            return success({ ...(target && { mountId: target.mount.id }), items, hasMore,
              ...(hasMore && { nextCursor: ordered[limit - 1].key }) })
          }))
      if (!listed.ok) return listed
    }
    const read = group.register("read_file", "分段读取工作区文本文件。Read text, then continue with nextOffset and revision.",
      scoped ? readInput.extend(mountSelector) : readInput,
      (input: z.output<typeof readInput> & SelectedMount, signal, _progress, { execution }) =>
        withFiles(input.mountId, execution, "read", async (files, target) => {
          const { path, offset, length, revision } = input
          const file = await waitWithSignal(signal, () => files.readText(path, signal))
          if (!file.ok) return file
          if (revision !== undefined && file.data.revision !== revision) return failure("文件版本已改变，请从头读取", 409)
          const { text } = file.data
          if (offset > text.length || splitsCharacter(text, offset)) return failure("文件偏移量超出范围或位于字符中间", 400)
          let end = Math.min(offset + length, text.length)
          if (splitsCharacter(text, end)) end--
          return success({ ...(target && { mountId: target.mount.id }), path, text: text.slice(offset, end),
            revision: file.data.revision, offset, totalLength: text.length, nextOffset: end < text.length ? end : null })
        }))
    if (!read.ok) return read
    const writes = [
      ["write_file", scoped ? writeInput.extend(mountSelector) : writeInput,
        "新建或替换工作区文本文件。Write complete file text; use expectedRevision for edits."],
      ["edit_file", scoped ? editInput.extend(mountSelector) : editInput,
        "局部编辑已有工作区文件。Use read_file first, then replace one unique literal match at its revision."]
    ] as const
    for (const [name, schema, description] of writes) {
      const registered = group.registerGuarded(name, description, schema, fileGuard(name))
      if (!registered.ok) return registered
      const check = group.registerOutcomeCheck(name, async (raw, operationId, signal, execution) => {
        const unknown = success<OperationOutcome>({ status: "unknown" })
        if (!execution || (scoped && !execution.toolScope)) return unknown
        const parsed = schema.safeParse(raw)
        if (!parsed.success) return failure(parsed.error.message)
        const input: FileChange & SelectedMount = parsed.data
        return withFiles<OperationOutcome>(input.mountId, execution, "read", async (_files, target) => {
          const saved = await receipts.read(execution.sessionId)
          if (!saved.ok) return saved
          signal.throwIfAborted()
          const receipt = saved.data
          if (!receipt || receipt.name !== name || receipt.operationId !== operationId ||
            receipt.executionId !== execution.executionId || receipt.approvalScope !== binding?.approvalScope ||
            receipt.target !== await targetToken(input, receipt.previousRevision, target))
            return unknown
          return success({ status: "completed", result: success({ ...(target && { mountId: target.mount.id }),
            path: input.path, revision: receipt.revision }) })
        })
      })
      if (!check.ok) return check
    }
    return success(undefined)
  })
}
