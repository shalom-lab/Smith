# 模型与上下文

> **通俗解释**：Smith 把统一格式的对话交给模型适配器，由它转换成具体服务能听懂的请求，再把答案翻译回来。

运行时处理统一的消息结构，宿主选择供应商和模型，协议适配器处理 HTTP 请求与回复。新增供应商时，从模型绑定和下面的生成接口开始。

## 从会话选到模型

> **通俗解释**：同一段对话可能选了不同服务和模型。任务开始时确定这个任务实际用谁，整个任务都不换。

`ModelBinding` 将 `model`（提供方和模型名）、`adapter`、`capabilities.tools` 和 `budget` 绑定在一起。`routeKey` 可区分相同模型名指向的不同连接，内容应排除密钥。`ModelCatalogAdapter.listModels(signal)` 是独立的可选能力，适合宿主的模型选择器。任务开始时运行时解析一次绑定，把 `{ providerId, modelId, routeKey? }` 记为任务的 `route`；之后每一步用 `resolveModel(signal, route)` 取回同一个模型，会话改选的模型从下一个任务开始生效。

## 请求构建与预算

> **通俗解释**：模型一次能看到的内容有限。Smith 会挑选放进请求的历史和工具，避免上下文超出模型容量。

```ts
type ContextBuilder = (
  prompt: string, history: readonly Message[], tools: readonly ToolSpec[],
  selection: ModelBinding, signal: AbortSignal
) => Result<ModelRequest> | Promise<Result<ModelRequest>>
```

`Budget.window`、`reserve` 和 `count(request)` 必须使用同一计量单位。预算包含工具声明，并为输出预留空间。裁剪历史时要把 assistant 的工具调用和对应结果一起保留。当前任务的调用和结果保持完整。已经结束的旧工具轮放不下时，换成工具的 `receipt` 短纸条，不改正式历史。分页历史允许从最近一页向前扩展。宿主可用 `context.previewUsage(draft)` 在用户发送前估算请求大小。窗口里哪一段会真正发给模型，见下一节。[上下文选择](https://github.com/shalom-lab/Smith/blob/main/src/kernel/model/context.ts) · [用量估算](https://github.com/shalom-lab/Smith/blob/main/src/kernel/model/context-usage.ts) · [分页预算测试](https://github.com/shalom-lab/Smith/blob/main/tests/paged-context.ts)

## 窗口里实际发出去的是哪一段

> **通俗解释**：窗口是模型的容量，不是每次请求的长度。发出去的只有这次挑中的内容。预留和空位留在我们自己的账本上。

会话保存完整历史，可以比窗口长。每一步问模型之前，从历史里挑出放得下的部分，体积记为 `used`。`reserved` 是故意留给模型写回复的空间，`remaining` 是还没用上的余量。这两段都不会变成请求正文。

`remaining = window − used − reserved`。只减 `used` 会把输出预留误当成还能继续塞历史的空位。`used + reserved` 超过 `window` 时，这次请求直接失败，不会悄悄裁掉当前任务。

下面用一组凑整的数字。真实会话的数字来自宿主的 `budget.count`，单位可以是 `tokens`、`bytes` 或 `units`。

| 名字 | 数量 | 占窗口 | 会不会发给模型 |
| --- | --- | --- | --- |
| `window` | 100,000 | 100% | 否。这是容量上限 |
| `used` | 68,000 | 68% | 是。只有这一段走线上 |
| `reserved` | 16,000 | 16% | 否。留给模型写回复 |
| `remaining` | 16,000 | 16% | 否。还空着 |

模型的回复回来后，整段写入会话历史，不写入这张用量图。下一步按变长之后的历史重新挑，`used` 的内容会变，窗口大小不变。用量随回复存在会话上，界面用 `runtime.context.getUsage()` 读取；发送前可以用 `previewUsage(draft)` 估算。

### `used` 里面有什么

保存下来的 `breakdown` 只含 `used`，不含 `reserved` 和 `remaining`。每一项的 `percent` 都是占整个窗口的比例，加起来等于 `usedPercent`，不是把已用部分再归一成 100%。某类这次没出现就不会进列表。

| 分项 | 这份例子 | 占窗口 | 放的是什么 |
| --- | --- | --- | --- |
| `overhead` | 2,000 | 2% | 空请求本身的开销，例如模型名等固定外壳 |
| `system` | 4,000 | 4% | 会话自己的系统提示 |
| `instructions` | 2,000 | 2% | 宿主另加的指令，和系统提示放在一起 |
| `memory` | 3,000 | 3% | 宿主给的会话记忆，按参考资料放进去 |
| `plan` | 2,000 | 2% | 当前任务计划 |
| `workspace` | 3,000 | 3% | 工作区环境说明 |
| `conversation` | 22,000 | 22% | 对话正文：用户的话和模型的文字回复 |
| `toolCalls` | 6,000 | 6% | 模型发出的工具调用 |
| `toolResults` | 16,000 | 16% | 工具返回的结果。旧轮放不下时这里变成短纸条 |
| `tools` | 8,000 | 8% | 这次对模型可见的工具定义 |

计数器无法逐项相减时，整份并成一条 `unattributed`。宿主把 `budget.usageBreakdown` 设为 `false` 时也只给这一条。

供应商回复里的 `inputTokens` / `outputTokens` 是另一份数，只出现在回复和 `model_end` 事件里，不拆进这些分项，也不改 `usedPercent`。这份图的 `estimated` 固定为 `true`。

## 生成契约与协议路由

> **通俗解释**：适配器是翻译员，负责把 Smith 的请求翻译成模型接口格式，并把回复转回 Smith 的格式。

```ts
interface LLMAdapter {
  generate(request: ModelRequest, signal: AbortSignal,
    onTextDelta?: (text: string) => void): Promise<Result<Reply>>
  continuationScope?(model?: ModelConfig): string
}
```

### 同一次工具调用怎样发给两种协议

> **通俗解释**：模型交代工具要做什么，工具做完还要把结果交回同一个调用。不同接口写法不同，但必须认得出是同一件事。

假设模型提出 `rename_draft`，调用 ID 是 `rename-1`。工具执行完毕后，下一次生成必须同时看到原调用与对应结果。下表列出 Smith 两个适配器使用的实际字段。

| 交接点 | Chat Completions | Responses |
| --- | --- | --- |
| 对话输入 | 请求体的 `messages` 数组 | 请求体的 `input` 数组 |
| 模型提出工具调用 | assistant 消息的 `tool_calls[]`，包含 `id`、`function.name`、`function.arguments` | `type: "function_call"` 条目，包含 `call_id`、`name`、`arguments` |
| 工具回执 | `role: "tool"`，以 `tool_call_id` 配对，`content` 为序列化的 Smith 结果 | `type: "function_call_output"`，以 `call_id` 配对，`output` 为序列化的 Smith 结果 |

两列中的关联值都是 `rename-1`。Responses 返回的条目还可能有自己的 `id`；将它误用为 `call_id` 会破坏工具回执的配对。[Chat 编码](https://github.com/shalom-lab/Smith/blob/main/src/adapters/openai/compatible.ts) · [Responses 编码](https://github.com/shalom-lab/Smith/blob/main/src/adapters/openai/responses.ts)

`ModelRequest` 携带消息、工具描述和可选模型配置。流式回调交付新增的文本片段。最终 `Reply` 是完整 assistant 消息，可包含 `calls`。每个工具调用有 `id/name/args`；后续 tool 消息通过 `callId` 与它配对。生成被长度限制截断时，适配器设置 `stopReason: 'length'`。供应商的私有续传数据应绑定到原连接作用域。

`createOpenAIAdapter(options, protocol?)` 接受 `responses` 或 `chat-completions`。显式协议优先；默认仅对官方 `https://api.openai.com/v1` 使用 Responses，其他兼容端点默认 Chat Completions。宿主解析每模型的协议设置后将协议交给工厂。适配器负责将同一段历史编码为各自的输入格式，并还原工具回执。[模型类型](https://github.com/shalom-lab/Smith/blob/main/src/kernel/model/adapter.ts) · [协议路由](https://github.com/shalom-lab/Smith/blob/main/src/adapters/openai/protocol.ts) · [Responses 回放测试](https://github.com/shalom-lab/Smith/blob/main/tests/responses-replay.ts)
