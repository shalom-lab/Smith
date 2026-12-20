# 项目与工作区

> **通俗解释**：工作区就是 Agent 能读取和修改的文件范围，项目则能把多个目录按权限组合起来。

项目记录可共享的目录和访问策略。每段对话保留自己的会话历史；多个会话可以通过同一个项目读写共同的文件。宿主负责把目录身份解析为实际文件系统。

## 项目和工作区分别保存什么

> 假设把本地“参考资料”目录挂到写作项目。关掉网站再回来，项目仍记得它是只读资料，浏览器则需要确认现在还能打开这个目录。

`ProjectManager` 通过 `ProjectStore` 保存项目的目录成员和授权版本，默认实现是 `StoredProjects`。从项目移除一个目录只会更新这份关联。

`WorkspaceManager` 管理工作区清单。用 `add(record)` 添加工作区，用 `update(workspaceId, { name })` 改名，`delete(workspaceId)` 调用宿主提供的删除实现。Web 断开本地文件夹时只移除记录，删除浏览器工作区时也会移除其中的文件。`list()` 返回每条记录的 `id` 和 `name`，适合工作区选择器。`get(workspaceId)` 返回含 `binding` 的完整记录，找不到时返回 `null`。

打开目录由宿主负责。Web 根据记录查找 OPFS 目录或取出保存在 IndexedDB 的本地目录句柄，检查目录和读取权限，需要授权时由用户点击重新连接。文件工具通过 `WorkspaceFiles` 读写。

## 一个会话能用哪些工作区

> 写作项目共享「书稿」和只读的「参考资料」。会话 A 另加「采访笔记」后能用三个目录，同项目的 B 仍能用前两个。独立会话也可以主动关联同一份笔记。

内核允许直接用 `chats.create()` 创建无目录会话。Web 在新建独立对话和项目时默认登记自带工作区，首次访问文件时才创建浏览器目录。项目内的新对话直接继承项目目录。`chats.create({ projectId, workspaces })` 可同时指定项目和会话直接关联的目录。项目目录从项目实时读取，`SessionMeta.workspaces` 只保存直接关联。

| 宿主操作 | 内核入口 |
| --- | --- |
| 显示当前会话可用的工作区 | `chats.workspaces.list(sessionId)`，每项的 `source` 为 `project` 或 `session` |
| 切换已有会话继承的项目目录 | `chats.setProject(sessionId, projectId)`，传 `null` 移出项目 |
| 为当前会话添加目录 | `chats.workspaces.attach(sessionId, { workspaceId, label, mode })`，返回关联及其 `id` |
| 从当前会话移除直接关联 | `chats.workspaces.detach(sessionId, mountId)` |
| 为任务装配文件工具 | `registry.registerGroup({ tools: sessionFileTools(chats.workspaces, sessionId, resolveWorkspace) })` 配合 `captureToolScope: () => chats.workspaces.snapshot(sessionId)` |

已继承的工作区再次添加会返回 409。如果项目后来加入了会话已关联的同一个工作区，项目关联和权限优先生效，原会话关联暂时隐藏。项目主目录是默认目标。独立会话以任务开始时的首个关联为默认目标，执行期间移除它后，需要明确指定其他已授权目录。

删除会话或解除关联会保留工作区记录和文件。其他会话可以继续使用同一工作区。宿主在集中管理工作区时决定何时卸载本地句柄或清理 OPFS 文件。

## 文件驱动要实现什么

> **通俗解释**：内核只要求文件驱动能读、写和可选地列目录。真实数据放在浏览器、电脑目录还是其他地方，由宿主决定。

```ts
interface WorkspaceDirectoryListing {
  listDirectory(directory: string, signal: AbortSignal): Promise<Result<WorkspaceEntry[]>>
}
interface WorkspaceFiles extends Partial<WorkspaceDirectoryListing> {
  readText(path: string, signal: AbortSignal): Promise<Result<WorkspaceText>>
  writeText(path: string, text: string, expectedRevision: string | null,
    signal: AbortSignal): Promise<Result<WorkspaceWrite>>
}
```

- **读取**返回 `{ text, revision }`。文件缺失返回 404。版本是由驱动解释的不透明值，应与工作区和路径一起使用。
- **新建**传 `expectedRevision: null`，只允许创建。**修改**传读到的版本，已变化的目标返回 409，调用者应保留草稿并重新读取。
- **列目录**是可选能力。空字符串表示根，只返回直接子项，条目包含工作区相对路径和 `file` 或 `directory` 类型。
- **通知更新**可用 `withWorkspaceEvents` 包装驱动，在成功写入后发送 `workspace_files_changed`，让订阅者重新读取。

[文件契约](https://github.com/shalom-lab/Smith/blob/main/src/workspace/files.ts) · [浏览器目录测试](https://github.com/shalom-lab/Smith/blob/main/tests/workspace-browser-directory.test.ts)

## 项目如何约束目录

> **通俗解释**：项目规则告诉 Agent 哪个目录能读、哪个能写。换了或收回权限后，正在执行的任务也要重新核对。

`Project.workspaces` 的每一项都是一个 `ProjectWorkspace`。比如同一个「资料库」加入两个项目，它的 `workspaceId` 相同，在两个项目里的关联记录各有自己的 `id`，也可以有不同的读写权限。文件工具把这条关联的 `id` 称为 `mountId`。

模型调用 `list_mounts` 可以看到本次任务可用的工作区。传 `mountId` 就能访问指定工作区，省略它会使用任务开始时选定的默认目录。项目可以没有工作区，也可以全部只读，`defaultMountId: null` 表示没有默认目录，此时工具调用需要指定 `mountId`。任务开始时保存 `ProjectAccessSnapshot { id, version, defaultMountId }`，之后每次访问由 `withMount` 检查权限。进行中的任务可以失去权限，新增授权从后续任务起生效。

宿主用 `fileTools(files, approvalScope?)` 得到单工作区工具，或用 `projectFileTools(projects, projectId, resolveWorkspace)` 得到项目文件工具，再交给 `registry.registerGroup({ tools })` 注册。Node 可从 `smith-agent-harness/adapters/node` 引入驱动，浏览器目录与 Tauri 驱动由根入口导出。文件树、预览和选择目录的交互由宿主实现。[项目管理](https://github.com/shalom-lab/Smith/blob/main/src/project/manager.ts) · [文件工具](https://github.com/shalom-lab/Smith/blob/main/src/workspace/tools.ts) · [项目文件测试](https://github.com/shalom-lab/Smith/blob/main/tests/project-file-tools.test.ts)

## 删除、归档与权限修改

自带工作区属于一个项目或对话。停用会撤销访问，文件仍然保留。需要共享时，先启用自带目录，通过 `projects.updateMount` 或 `chats.workspaces.update` 传入 `{ makeIndependent: true }`。转换保留原关联和文件，允许其他项目和对话直接关联。

会话删除先检查运行状态和队列。队列允许移除后，保存 `deleting` 标记，再清理计划、记忆、消息及目录记录。中途失败的记录可以重试，读取会话列表时也会继续清理，避免留下看不到的工作区引用。

归档保留对话和文件。归档项目仍可通过 `detach()` 解除独立工作区关联，恢复后需要新任务取得授权。

- 只移除记录时调用 `chats.delete(sessionId)` 或 `projects.delete(projectId)`。后者要求项目没有成员对话。
- Web 删除对话时调用 `chats.deleteWithContents(session, removeWorkspace)`。删除整个项目时先用 `projects.previewDeletion(projectId)` 展示范围，用户确认后调用 `projects.deleteWithContents(preview, chats, removeWorkspace)`。范围包含已归档对话和已停用的专属自带目录。项目中有待核实操作时会拦截批量删除。若旧操作无法核实，宿主须提示用户核实记录将丢失，用户明确确认后才可在单独删除对话时传入第三个参数 `discardUnresolved = true`。
- 宿主须在目录锁内复查引用，保留独立工作区、仍被其他对象使用的目录和本地文件夹。删除跨越多种存储，部分清理失败时应提示用户检查剩余记录。

会话直接关联的工作区通过 `chats.workspaces.update()` 修改名称或权限。权限变化会更换关联 ID，旧任务不能使用新的授权。同一目录同时直接关联并由项目继承时，以项目设置为准；直接关联仍保存，移出项目后恢复，管理界面应标明这一规则。

默认工作区通过 `setDefaultMount()` 选择或清空。新任务先使用对话显式指定的可用目录，然后继承项目默认目录，最后使用对话已启用的自带目录。项目未指定可用目录时回退到已启用的项目自带目录。没有默认目录时需要明确指定目标，不能自动选用剩下的本地目录。已开始的任务始终使用原快照中的关联 ID，无法自动改写到其他目录。
