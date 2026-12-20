# 模型与上下文

> **通俗解释**：Smith 把统一格式的对话交给模型适配器，由它转换成具体服务能听懂的请求，再把答案翻译回来。

运行时处理统一的消息结构，宿主选择供应商和模型，协议适配器处理 HTTP 请求与回复。新增供应商时，从模型绑定和下面的生成接口开始。

## 从会话选到模型

> **通俗解释**：同一段对话可能选了不同服务和模型。这一步确定本次请求实际发给谁。

`ModelBinding` 将 `model`（提供方和模型名）、`adapter`、`capabilities` 和 `budget` 绑定在一起。`routeKey` 可区分相同模型名指向的不同连接，内容应排除密钥。`ModelCatalogAdapter.listModels(signal)` 是独立的可选能力，适合宿主的模型选择器。

## 图片和结构化回复

`run`、`send`、`inputQueue.add` 和 `context.previewUsage` 都接受字符串或 `{ text, images: [{ url, detail: "auto" }] }`。在模型定义中用 `inputModalities: ["text", "image"]` 或 `vision: true` 开启图片输入。图片会随队列和会话保存。宿主需要把图片计入预算。切换到纯文本模型后，历史图片在请求中显示为占位说明，原始会话保持完整。

`capabilities.reasoning` 和 `capabilities.structuredOutput` 声明可用功能。通过 `ProviderManager.bind` 的第四个参数设置 `reasoningEffort` 和 `responseFormat`。选择 `json_object` 或严格 `json_schema` 后，完整且通过验证的最终结果同时提供 `text` 与 `structured`。流式传输期间不发送未经校验的 JSON 片段。

## 请求构建与预算

> **通俗解释**：模型一次能看到的内容有限。Smith 会挑选放进请求的历史和工具，避免上下文超出模型容量。

```ts
type ContextBuilder = (
  prompt: string, history: readonly Message[], tools: readonly ToolSpec[],
  selection: ModelBinding, signal: AbortSignal
) => Result<ModelRequest> | Promise<Result<ModelRequest>>
```

`Budget.window`、`reserve` 和 `count(request)` 必须使用同一计量单位。预算包含工具声明，并为输出预留空间。裁剪历史时要把 assistant 的工具调用和对应结果一起保留。分页历史允许从最近一页向前扩展。宿主可用 `context.previewUsage(draft)` 在用户发送前估算请求大小。[上下文选择](https://github.com/shalom-lab/Smith/blob/83b3636/src/model/context.ts) · [分页预算测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/paged-context.ts)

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

两列中的关联值都是 `rename-1`。Responses 返回的条目还可能有自己的 `id`；将它误用为 `call_id` 会破坏工具回执的配对。[Chat 编码](https://github.com/shalom-lab/Smith/blob/83b3636/src/model/openai-compatible.ts) · [Responses 编码](https://github.com/shalom-lab/Smith/blob/83b3636/src/model/openai-responses.ts)

`ModelRequest` 携带消息、工具描述和可选模型配置。流式回调交付新增的文本片段。最终 `Reply` 是完整 assistant 消息，可包含 `calls`。每个工具调用有 `id/name/args`；后续 tool 消息通过 `callId` 与它配对。生成被长度限制截断时，适配器设置 `stopReason: 'length'`。供应商的私有续传数据应绑定到原连接作用域。

`createOpenAIAdapter(options, protocol?)` 接受 `responses` 或 `chat-completions`。显式协议优先；默认仅对官方 `https://api.openai.com/v1` 使用 Responses，其他兼容端点默认 Chat Completions。宿主解析每模型的协议设置后将协议交给工厂。适配器负责将同一段历史编码为各自的输入格式，并还原工具回执。[模型类型](https://github.com/shalom-lab/Smith/blob/83b3636/src/model/adapter.ts) · [协议路由](https://github.com/shalom-lab/Smith/blob/83b3636/src/model/openai-protocol.ts) · [Responses 回放测试](https://github.com/shalom-lab/Smith/blob/83b3636/tests/responses-replay.ts)
