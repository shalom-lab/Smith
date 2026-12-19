import { mountedFileTools, type FileWriteReceipts } from "../../workspace/tools.js"
import type { SessionWorkspaces } from "../../interfaces/session.js"
import type { ToolDefinition } from "../../interfaces/tools.js"
import type { WorkspaceFiles } from "../../interfaces/workspace.js"

/** 会话的文件工具，覆盖项目继承和会话直接关联的工作区。 */
export function sessionFileTools(mounts: Pick<SessionWorkspaces, "listMounts" | "withMount">,
  sessionId: string, resolveWorkspace: (workspaceId: string) => WorkspaceFiles, receipts?: FileWriteReceipts): ToolDefinition[] {
  return mountedFileTools({ kind: "session", mounts, scopeId: sessionId, resolveWorkspace, receipts })
}
