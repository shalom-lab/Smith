# Smith 内核架构

Smith 把模型、会话和工具装配成可嵌入的 Agent。宿主可以是终端、浏览器或桌面程序。本文档以[内核提交 `83b3636`](https://github.com/shalom-lab/Smith/tree/83b3636) 为依据。

## 从目录找到实现

| 代码目录 | 子模块与职责 | 查阅 |
| --- | --- | --- |
| `src/smith.ts`、`src/core/` | 装配入口、统一结果、事件总线 | [宿主接入](./host) |
| `src/runtime/` | `agent` 控制执行循环，`ask-user` 和 `approval` 处理等待，`session-io` 与 `interruption` 保存进度 | [内部协作接口](./internals) |
| `src/session/`、`src/storage/` | 会话快照、历史分页、收件箱和执行权；底层 JSON 存储驱动 | [持久化](./sessions) · [刷新恢复](./recovery) |
| `src/model/`、`src/config/` | 上下文预算、协议编码、供应商配置与模型选择 | [模型与上下文](./models) |
| `src/tools/` | 工具注册、可见性与权限，文件、计划、笔记和 MCP 工具 | [工具契约](./tools) · [审批实作](./approval-walkthrough) |
| `src/workspace/` | 项目目录策略、文件版本契约，以及 Node、浏览器和 Tauri 驱动 | [项目与工作区](./workspace) |
| `src/orchestration/`、`src/host/` | 角色委派、并发调度，以及可选的 Worker 和命令接线 | [多 Agent 与 Worker](./orchestration) |

## 从一次文件修改看模块分工

假设用户说「把草稿的标题改成周报」。打开了同一份文件的另一个窗口，也可能正在修改它。

1. **宿主**给出会话 ID、模型绑定和文件工具授权，调用 `chat.send(text)`。[宿主接入](./host)
2. **运行时**取得会话执行权，载入最近的记录，开始当前任务。[任务执行](./runtime)
3. **上下文构建器**按模型预算选入系统提示、历史和可见工具。**模型适配器**将请求编码为供应商协议，把回复还原成文本或工具调用。[模型与上下文](./models)
4. **文件工具**读取草稿的版本。若修改需要授权，运行时保存预览和待审批记录，把控制权交回宿主。[工具与权限](./tools)
5. 用户批准后，文件适配器核对版本。匹配才能写入；文件已被其他窗口修改时返回冲突。工具结果进入历史，模型可以据此作答。[项目与工作区](./workspace)
6. **会话仓库**保存历史和执行状态。宿主可以重新打开会话，读取结果或继续处理待回答、待审批的请求。[会话与持久化](./sessions)

## 选一个入口

| 我想做什么 | 从哪里读 |
| --- | --- |
| 跑通第一次对话 | [接入示例](./host#first-run) |
| 实现自己的模型、存储或文件驱动 | [公开接口索引](./interfaces) |
| 理解审批、取消和故障恢复 | [运行时状态](./runtime) · [内部协作接口](./internals) |
| 让多个 Agent 分工 | [编排与 Worker](./orchestration) |

源码中的 `examples/` 提供可运行的参考宿主。浏览器界面在独立的 [Smith Web 工作台](https://shalom-lab.github.io/smith-web/)。
