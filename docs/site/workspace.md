# 项目与工作区

> **通俗解释**：工作区就是 Agent 能读取和修改的文件范围，项目则能把多个目录按权限组合起来。

项目记录可共享的目录和访问策略。每段对话保留自己的会话历史；多个会话可以通过同一个项目读写共同的文件。宿主负责把目录身份解析为实际文件系统。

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

[文件契约](https://github.com/shalom-lab/Smith/blob/83b3636/src/workspace/files.ts) · [浏览器目录测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/workspace-browser-directory.test.ts)

## 项目如何约束目录

> **通俗解释**：项目规则告诉 Agent 哪个目录能读、哪个能写。换了或收回权限后，正在执行的任务也要重新核对。

`ProjectManager` 管理目录成员关系。一个 `ProjectRoot` 包含根 ID、实际 `workspaceId`、展示名称和 `mode`。主目录可读写，附加目录可以只读。一次任务开始时采集 `ProjectAccessSnapshot { id, version }`。任务执行期间新增的授权不会自动扩大它的范围，已经撤销的写权限应在执行时生效。

宿主用 `registerFileTools` 安装单工作区工具，或用 `registerProjectFileTools` 安装项目文件工具。Node 可从 `smith-agent-harness/workspace/node` 引入驱动，浏览器目录与 Tauri 驱动由根入口导出。文件树、预览和选择目录的交互由宿主实现。[项目策略](https://github.com/shalom-lab/Smith/blob/83b3636/src/workspace/projects.ts) · [文件工具接线](https://github.com/shalom-lab/Smith/blob/83b3636/src/tools/workspace.ts) · [项目文件测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/project-file-tools.test.ts)
