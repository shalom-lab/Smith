# 宿主接入

> **通俗解释**：宿主是包住 Smith 的产品，比如网页或桌面应用。它提供模型和界面，Smith 负责把一段对话跑起来。

`Smith` 持有可跨会话复用的模型选择器、事件总线、会话仓库和工具注册表。`open()` 为给定的会话创建一个 `AgentRuntime` 控制器。多轮对话要保留同一个仓库和 `sessionId`。

## 跑通第一次对话 {#first-run}

> **通俗解释**：先用一个只会返回固定文字的模型，确认应用能调用 Smith、Smith 也能把回答交回来。

使用 Node.js 22.16 或更高版本，在内核仓库根目录执行 `npm ci`，再运行 `npm run smith`。参考 CLI 可以离线运行。下方 TypeScript 片段展示宿主装配；想从命令行跑一个带工具调用和审批的完整脚本，可直接使用[审批实作](./approval-walkthrough)。

```ts
import { Smith, success, type ModelBinding } from 'smith-agent-harness'

const binding: ModelBinding = {
  model: { providerId: 'local', modelId: 'demo' },
  capabilities: { tools: false, vision: false },
  budget: { window: 4096, reserve: 256, count: r => JSON.stringify(r).length },
  adapter: { async generate() {
    return success({ role: 'assistant' as const, content: '已收到' })
  } }
}
const smith = new Smith({ currentModel: () => binding })
const chat = smith.open({ sessionId: 'demo', systemPrompt: '用中文回答。' })
const result = await chat.send('你好')
if (result.ok && result.data.status === 'done') console.log(result.data.text)
```

## 装配契约

> **通俗解释**：这张表说明组装 Smith 时哪些东西你必须给，哪些可以先用默认设置。

| 接口 | 宿主提供 | Smith 的行为 |
| --- | --- | --- |
| `SmithOptions` | 必填 `currentModel()`；可注入 `sessions`、`events`、`registry`、`logger` | 默认创建内存会话、事件总线和工具注册表 |
| `SmithSessionOptions` | 必填 `sessionId` 和 `systemPrompt`；可传 `tools`（`registry.access` 构建的授权）、`maxSteps`、取消信号 | 省略 `tools` 时不开放业务工具。每个任务默认 16 步，用完后挂起等用户追加 |
| `SessionModels` | `directory.getModel(sessionId)` 和 `resolve(selection, signal)` | 任务开始时按会话所选模型解析绑定并核对身份，整个任务用同一个模型。打开会话时显式提供的 `currentModel` 优先 |
| `Result<T>` | 调用方先检查 `ok` | 成功时读取 `data`；失败时读取 `code`、`msg` 和 `notifyType` |

## 观察执行

> **通俗解释**：事件就像运行中的状态通知，界面可以据此显示模型在回答、工具在执行，或正在等用户决定。

`smith.events.subscribe((event, standard) => …)` 返回取消订阅函数。用 `event.type` 区分模型增量、工具结果和挂起事件；用 `standard.traceId` 关联执行链。工具事件带有 `callId`。关闭界面组件时取消订阅，关闭宿主时调用 `smith.close()` 解绑日志器。

事件仍走同一条总线。`KernelEvent` 是任务正在做的事：模型生成、工具调用、挂起和结束，以及工具目录的注册和撤销。`HostEvent` 是配置、提示词、供应商、项目、工作区文件、会话管理和输入队列。运行时不根据宿主事件做决定。`AgentEvent` 是两者的并集，界面不用订两次。

[装配实现](https://github.com/shalom-lab/Smith/blob/main/src/smith.ts) · [事件定义](https://github.com/shalom-lab/Smith/blob/main/src/interfaces/events.ts) · [CLI 接入示例](https://github.com/shalom-lab/Smith/blob/main/examples/smith.ts)
