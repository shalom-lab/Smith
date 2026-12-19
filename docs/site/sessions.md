# 会话与持久化

> **通俗解释**：会话保存聊天记录和任务进度。用持久存储后，关掉网页或程序再回来还能接上。

一段会话有两类需要分别管理的数据：目录信息（标题、模型选择、所属项目和直接关联的工作区），以及会话记录（对话历史、任务检查点、输入队列、待核实操作和审批规则）。宿主用 `SessionManager` 管理目录，运行时通过 `SessionStore` 读写会话记录。

纯聊天会话可以没有工作区。添加或移除会话目录用 `chats.workspaces`。项目提供的共享目录会随项目配置更新。[项目与工作区](./workspace)

## 已有会话怎样加入或移出项目

> 昨天在独立会话里聊的书稿，今天可以归到「写作」项目。打开的仍是那段对话，项目共享目录会随归属一起切换。

用 `chats.setProject(sessionId, projectId)` 加入或切换到有效项目，传 `null` 恢复为独立会话。会话 ID、历史和直接关联的目录保留。可以从已归档项目移出。目标不存在或已归档时，调用失败，原归属保留。

侧栏按 `SessionMeta.projectId` 分组，收到 `session_project_changed` 后重读目录。正在进行的任务沿用开始时取得的授权范围，范围失效后它的文件访问和待审批写入会被拒绝；下一个任务按新归属取得目录权限。

## 会话仓库

> **通俗解释**：会话仓库像一本对话记录本，既存聊天内容，也存还没完成的工作。

`SessionStore` 定义在 `interfaces/persistence.ts`，运行时只依赖它：

| 方法 | 约定 |
| --- | --- |
| `read(id)` | 返回近期窗口：系统提示、最近的消息及之前还有多少条、任务检查点、待核实操作、审批规则、输入队列。会话不存在时返回成功的 `null` |
| `commit(id, change)` | 一次状态变化原子生效。`change` 可以是函数，在短锁内按最新记录决定变化，用于"检查后修改"。会话不存在时返回 404 |
| `replace(id, snapshot)` | 整体写入，用于创建会话和编辑历史 |
| `readHistory(id, before, limit)` | 向前分页读取更早的历史 |
| `lock` | 会话锁，同一会话同时只有一个执行者 |
| `inputQueue` | `list`、`edit`、`remove` 尚未被取走的消息 |

`SessionChange` 里的字段一起生效：例如"取走插话"是从队列删除、追加到历史、更新任务检查点三件事一起提交。每次状态变化提交什么，见[一次任务如何执行](./runtime#持久化一致性)。

`StoredSessions` 是基于 `IStorage` 的实现：一条头记录保存最近的消息、任务和输入队列，写满 32 条的消息封存为不可变的页，每次提交把新页、头记录和活动索引放进同一次批量写入。`SessionManager` 另用 `StoredSessionDirectory` 保存轻量元数据，两者可以共用同一个存储驱动。[会话仓库](https://github.com/shalom-lab/Smith/blob/main/src/session/store.ts)

## 存储驱动与会话锁

> **通俗解释**：存储决定数据放在哪里，会话锁避免两个窗口同时改坏同一段会话。

| 契约 | 关键约定 |
| --- | --- |
| `IStorage` | 必须实现 JSON 值的 `get/set/remove` 和 `applyBatch`。键不存在时 `get` 返回成功的 `null` |
| `applyBatch(changes)` | 一次提交主记录和索引。任意一项失败时，整批键保持提交前的值（localStorage 在空间不足时可能只写入一部分） |
| `keys(prefix)?` | 按区分大小写的字面前缀枚举键 |
| `SessionLock.run(id, action)` | 等锁后执行。所有访问同一后端的写入方须共享同一把锁 |
| `SessionLock.tryRun(id, action)` | 锁被占用时立即返回 `null`；宿主编辑会话时用它，任务运行中直接返回 409 |
| `SessionLock.isHeld(id)` | 是否有持有者；"存储里运行中、锁没有持有者"即失联 |

单进程演示用 `MemoryLock`；浏览器多标签页用 `BrowserLock`（Web Locks），`BrowserSessions` 已经预装；Node 宿主可以选 SQLite。后端存储和并发协调是两个独立契约。[存储签名](https://github.com/shalom-lab/Smith/blob/main/src/interfaces/storage.ts) · [会话锁](https://github.com/shalom-lab/Smith/blob/main/src/kernel/session/lock.ts)

## 历史、笔记与输入队列

> **通俗解释**：历史用来回看、搜索，笔记用来记住重要信息，输入队列用来暂存还没被 Agent 取走的消息。

`SessionHistoryReader` 按页搜索或读取历史消息，`SessionNotes` 按会话保存显式笔记。用户说的每一句话都先进输入队列，与会话记录在同一次提交里取走，所以重启后不会重复消费，也不会丢失。崩溃前排队的消息在新进程里照常开始任务。[重启测试](https://github.com/shalom-lab/Smith/blob/main/tests/sqlite-restart.ts)
