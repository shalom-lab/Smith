import { registerMountedFileTools } from "../../workspace/tools.js"
import type { Result } from "../../interfaces/result.js"
import type { SessionWorkspaces } from "../../interfaces/session.js"
import type { ApprovalBinding } from "../../interfaces/tools.js"
import type { WorkspaceFiles } from "../../interfaces/workspace.js"
import type { ToolRegistry } from "../../kernel/tools/registry.js"

/** Install file tools for the combined project and session workspace grants. */
export function registerSessionFileTools(registry: ToolRegistry, mounts: Pick<SessionWorkspaces, "listMounts" | "withMount">,
  sessionId: string, resolveWorkspace: (workspaceId: string) => WorkspaceFiles, binding?: ApprovalBinding): Result<void> {
  return registerMountedFileTools(registry, { kind: "session", mounts, scopeId: sessionId, resolveWorkspace }, binding)
}
