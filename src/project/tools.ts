import { mountedFileTools, type FileWriteReceipts } from "../workspace/tools.js"
import type { ToolDefinition } from "../interfaces/tools.js"
import type { ProjectManager } from "../interfaces/project.js"
import type { WorkspaceFiles } from "../interfaces/workspace.js"

/** 绑定到一个项目的文件工具，只解析本次任务获准的挂载点。 */
export function projectFileTools(projects: Pick<ProjectManager, "listMounts" | "withMount">,
  projectId: string, resolveWorkspace: (workspaceId: string) => WorkspaceFiles, receipts?: FileWriteReceipts): ToolDefinition[] {
  return mountedFileTools({ kind: "project", mounts: projects, scopeId: projectId, resolveWorkspace, receipts })
}
