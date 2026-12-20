# 会话与持久化

> **通俗解释**：会话保存聊天记录和任务进度。用持久存储后，关掉网页或程序再回来还能接上。

一段会话有三种需要分别管理的数据：目录信息（标题、模型选择、所属项目和直接关联的工作区）、执行快照（历史、任务状态和等待记录）、等待消费的输入。宿主用 `SessionManager` 管理目录，运行时通过 `SessionStore` 装载和保存快照，`StoredSessionInputQueue` 负责输入队列。

纯聊天会话可以没有工作区。添加或移除会话目录用 `chats.workspaces`。项目提供的共享目录会随项目配置更新。[项目与工作区](./workspace)

## 已有会话怎样加入或移出项目

> 昨天在独立会话里聊的书稿，今天可以归到「写作」项目。打开的仍是那段对话，项目共享目录会随归属一起切换。

用 `chats.setProject(sessionId, projectId)` 加入或切换到有效项目，传 `null` 恢复为独立会话。会话 ID、历史和直接关联的目录保留。可以从已归档项目移出。目标不存在或已归档时，调用失败，原归属保留。

侧栏按 `SessionMeta.projectId` 分组，收到 `session_project_changed` 后重读目录。使用会话文件工具时，变更前已获授权的单次文件操作会先完成，旧任务后续文件访问和待审批写入会被拒绝。下一任务按新归属取得目录权限。

## 会话仓库

`SessionManager` 的契约和 `SessionStore` 都定义在 `interfaces/session.ts`。管理器可注入 `StoredSessionDirectory` 保存轻量元数据，注入 `StoredSessions` 读写执行快照。两者可以共用同一个存储驱动。

> **通俗解释**：会话仓库像一本对话记录本，既存聊天内容，也存还没完成的工作。

实现 `SessionStore.load(sessionId, origin?)` 和 `save(sessionId, session)`。加载一个尚未创建的普通会话返回成功的 `null`；受管会话设置 `requireExisting` 后，已删除的会话返回 404。一个快照里的历史、待执行调用和审批记录必须对应同一进度，否则重新打开时会重复或跳过动作。

`PagedSessionStore` 增加 `loadRecent`、`saveRecent`、`prependHistory`、`archivedCallIds`。运行时要求四项齐全或全部省略。全部省略时读写完整快照，只实现部分方法时返回 400 并列出缺失项。增量保存适用于尾部追加与执行元数据。修改旧消息时要完整加载并保存。[会话仓库](https://github.com/shalom-lab/Smith/blob/83b3636/src/session/store.ts)

## 存储驱动与执行权

> **通俗解释**：存储决定数据放在哪里，执行权则避免两个窗口同时改坏同一段会话。

| 契约 | 关键约定 |
| --- | --- |
| `IStorage` | 必须实现 JSON 值的 `get/set/remove`。键不存在时 `get` 返回成功的 `null` |
| `keys(prefix)?` | 按区分大小写的字面前缀枚举键 |
| `applyBatch(changes)?` | 一次提交主记录和索引。若任意一项失败，整批键保持提交前的值 |
| `SessionOwnership.runExclusive(sessionId, action)` | 所有访问同一后端的协作写入方须共享同一锁域 |
| `tryRunExclusive?` | 已有所有者时立即返回 `undefined`，调用方可以推迟执行 |

单进程演示可以用内存实现；浏览器持久化可以选 IndexedDB，Node 宿主可以选 SQLite。后端存储和并发协调是两个独立契约。[存储签名](https://github.com/shalom-lab/Smith/blob/83b3636/src/storage/storage.ts) · [会话所有权](https://github.com/shalom-lab/Smith/blob/83b3636/src/session/ownership.ts)

## 历史、记忆与排队输入

> **通俗解释**：历史用来回看、搜索，记忆用来记住重要信息，输入队列用来暂存还没轮到处理的消息。

`SessionHistoryReader` 按页搜索或读取历史消息，`StoredMemory` 按会话保存显式记忆。需补充当前任务的输入携带任务身份，排队输入等待后续任务。使用持久化输入队列时，要让消费回执和执行快照相互对应，重启后才能判断同一条输入是否已经消费。[输入队列](https://github.com/shalom-lab/Smith/blob/83b3636/src/session/inbox.ts) · [历史分页](https://github.com/shalom-lab/Smith/blob/83b3636/src/session/history-pages.ts) · [重启测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/sqlite-restart.ts)
