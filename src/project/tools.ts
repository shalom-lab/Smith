import { registerMountedFileTools } from "../workspace/tools.js"
import type { Result } from "../interfaces/result.js"
import type { ApprovalBinding } from "../interfaces/tools.js"
import type { ProjectManager } from "../interfaces/project.js"
import type { WorkspaceFiles } from "../interfaces/workspace.js"
import type { ToolRegistry } from "../kernel/tools/registry.js"

/** Bind a registry to one project and resolve only mounts authorized for the current task. */
export function registerProjectFileTools(registry: ToolRegistry, projects: Pick<ProjectManager, "listMounts" | "withMount">,
  projectId: string, resolveWorkspace: (workspaceId: string) => WorkspaceFiles, binding?: ApprovalBinding): Result<void> {
  return registerMountedFileTools(registry, { kind: "project", mounts: projects, scopeId: projectId, resolveWorkspace }, binding)
}
