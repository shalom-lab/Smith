# 版本与宿主升级

## 0.2.0 · 未发布

**破坏性更新**　服务商配置是模型的唯一数据源。每个服务商的 `models` 数组保存模型定义。会话和默认选择只引用 `{ providerId, modelId }`。调整别名不会更改请求目标，队列还可以通过 `routeKey` 核对地址和协议。

| 0.1.0 | 0.2.0 |
| --- | --- |
| `ProviderInput`、`models: string[]` | `ProviderConfig`、`models: readonly ModelDefinition[]` |
| `textOnlyModels`、`modelProtocols` | 对应模型的 `capabilities.tools: false`、`protocol` |
| `ProviderSelection`、调用标识 `modelName` | `ModelSelection`、`modelId`，包括适配器选项、向量模型、会话和队列 |
| `ModelBinding.supportsTools` | `capabilities: { tools, vision }`。绑定默认开启工具、关闭视觉。`inputModalities` 可声明图片输入 |
| `saveAfterTest`、`connect` | `save` 新建或更改连接时先测后存，纯改名离线保存。`bind` 按 ID 解析最新配置。宿主提供适配器和预算 |
| 工具 `list_models` 的 `modelName` | 调用标识为 `modelId`，`modelName` 显示本地别名或原始 ID |

`ModelDefinition.name` 只供显示。清空后按 `name || id` 展示。协议优先采用模型覆盖值，其次使用服务商协议。用 `discoverModels({ ...config, models: [] }, createCatalog, signal)` 可在保存前查询远程目录。它仅返回候选项，远端的 `displayName` 不会覆盖本地别名。保存时至少选择一个模型，同一服务商下的 ID 必须唯一。

### 本地工具与审批

工具定义统一为 `ToolDefinition`。移除了工具定义包装函数及其导出，旧调用直接把对象交给 `registry.register`。独立定义可以用 `satisfies ToolDefinition<z.output<typeof inputSchema>>`。`registerGroup({ tools, category })` 原子安装一组，成功后用 `result.data.dispose()` 卸载。位置参数和分别注册审批工具的入口已移除。[接入示例](docs/创建与运行Agent.md#自定义工具)

- `inputSchema` 校验参数，`outputSchema` 可选。普通调用实现 `execute`。需要核对外部状态时同时实现 `prepare` 和 `executeApproved`。两种写法均支持 `ask`。目录通过 `describe(name)` 返回标题、能力和 `approvalKind`。
- MCP 目录通过 `registerMcpTools` 接入，默认校验支持的 JSON Schema 子集。自定义校验使用 `compileSchema`。`approvalFor` 可返回 `revision`、`prepare` 和 `executeApproved`。升级前请结束正在等待审批的任务，旧凭据不能继续使用。
- `allowToolDiscovery` 默认开启。工具事件增加 `tool_start`。原有 `tool_call` 表示请求，无法据此认定处理器已开始。使用穷举事件类型的宿主要补上新分支。

### 运行时接入变化

通过 `registry.access(rules, policy)` 构建 `ToolAccess`，将成功结果的 `data` 交给 `smith.open({ sessionId, systemPrompt, tools })`。会话支持 `send(input)`、`enqueue(inputs)` 和 `command(command)`。挂起时读取 `suspension.reason`，再发送对应命令。Worker 客户端同步使用 `send` 和 `command`。接入前请同时升级两端。

### 按当前配置绑定

```ts
import { createOpenAIAdapter, type Budget, type ModelSelection, type ProviderConfig,
  type ProviderManager } from "smith-agent-harness"

const config: ProviderConfig = {
  id: "personal", name: "我的 DeepSeek", baseUrl: "https://api.deepseek.com",
  credentialRef: "vault:personal",
  models: [{ id: "deepseek-chat", name: "DeepSeek-My", capabilities: { tools: true } }]
}

function resolver(providers: ProviderManager, budget: Budget) {
  return (selection: ModelSelection, signal: AbortSignal) =>
    providers.bind(selection, (info, model, apiKey) => ({
      adapter: createOpenAIAdapter({
        baseUrl: info.baseUrl, modelId: model.modelId, timeoutMs: info.timeoutMs, getApiKey: () => apiKey
      }, model.protocol),
      budget
    }), signal)
}
```

宿主用 `providers.save(config, signal)` 提交配置。装配 Smith 时可传 `sessionModels: { directory: chats, getDefault: () => providers.getDefault(), resolve: resolver(providers, budget) }`。没有会话选择时才读默认选择，两者都没有时调用 `currentModel()`。显式选择已失效会返回失败，请用户重新选择，避免聊天记录发给另一条连接。

### 离线改名和版本冲突

`list()`、`get()`、`save()`、`importExisting()` 返回的已保存记录携带 `revision`。编辑窗口保留打开时的版本。保存成功后改用返回的新版本。不要在提交前临时重读最新版本来覆盖窗口里的版本。

```ts
import type { ProviderConfig, ProviderInfo, ProviderManager } from "smith-agent-harness"

async function editExample(providers: ProviderManager, opened: ProviderInfo,
  modelId: string, alias: string, signal: AbortSignal, changedConnection?: ProviderConfig) {
  if (!opened.revision) throw new Error("请先读取已保存的连接")
  // 修改连接时，宿主提交完整配置和原版本。只改名时直接交回脱敏视图。
  const result = changedConnection
    ? await providers.save(changedConnection, signal, { expectedRevision: opened.revision })
    : await providers.save({
        ...opened,
        models: opened.models.map(m => m.id === modelId ? { ...m, name: alias } : m)
      }, signal)
  if (!result.ok && result.code === 409) {
    // 保留草稿。展示最新数据供用户选择，不自动重试覆盖。
    return { conflict: true, latest: await providers.get(opened.id) }
  }
  return result
}
```

- 只改服务商名称和模型别名时不读取凭据、不测连。没有变化时保留版本。需要主动验证或同一凭据引用背后的密钥已经轮换时，请调用 `test(config, signal)`。
- 地址、凭据引用、协议、超时、模型列表或能力有变化时，提交完整配置并测连。内核拒绝用脱敏视图把旧凭据转发到新地址。
- 创建时用 `save(config, signal, { expectedRevision: null })`，同 ID 存在时返回 409。明确新建才允许复用已删除的 ID。编辑和删除分别用 `save(config, signal, { expectedRevision })` 和 `remove(providerId, { expectedRevision })`。省略版本的完整配置调用无法检测窗口打开后、调用前发生的覆盖，仍会阻止无意恢复已删除的记录。
- 内置 SQLite 和 IndexedDB 使用 `IStorage.compareAndSet` 原子提交目录。提交时目录已变化就返回 409，即使另一窗口改了同一目录中的其他条目也可能冲突。SQLite 桥需要支持通过 `prepare(...).get(...)` 执行带 `RETURNING` 的写语句。
- 自定义 Tauri 存储应在 Rust 或 SQLite 中原子比较并写入同一键，冲突返回 409。缺少该可选方法时，默认锁只协调同一 JavaScript 环境。此机制只覆盖使用 `Catalog` 的目录提交，不提供跨多个键或外部密钥库的联合事务。

### 模型长度限制

在单个模型的 `capabilities` 中可配置 `contextWindowTokens` 和 `maxOutputTokens`。前者包含输入和输出，在宿主明确设置 `budget.unit = "tokens"` 时与宿主窗口取较小值。字节和自定义单位不换算为 token。后者限制一次请求的输出，保留更小的显式上限。未显式设置请求上限时，正数的 token 预留也会限制默认输出长度。上下文是否能放下取决于宿主计数器的准确性。

### 图文与结构化输出

模型定义描述服务能力。宿主为当前任务选择推理强度和回复格式。以下示例假定该模型已保存，且服务实际支持这些选项。

```ts
import { createOpenAIAdapter, Smith, type Budget, type ModelDefinition,
  type ProviderManager, type ResponseFormat } from "smith-agent-harness"

const model: ModelDefinition = {
  id: "vision-model", name: "截图翻译", reasoningEffort: "low",
  capabilities: {
    tools: false, inputModalities: ["text", "image"], outputModalities: ["text"],
    reasoning: true, structuredOutput: true
  }
}
const responseFormat: ResponseFormat = {
  type: "json_schema", name: "translation",
  schema: {
    type: "object", additionalProperties: false, required: ["translation"],
    properties: { translation: { type: "string" } }
  }
}

async function translate(providers: ProviderManager, providerId: string, budget: Budget,
  url: string, signal: AbortSignal) {
  const bound = await providers.bind({ providerId, modelId: model.id }, (info, selected, key) => ({
    budget, adapter: createOpenAIAdapter({
      baseUrl: info.baseUrl, getApiKey: () => key, timeoutMs: info.timeoutMs
    }, selected.protocol)
  }), signal, { reasoningEffort: "medium", responseFormat })
  if (!bound.ok) return bound
  const smith = new Smith({ currentModel: () => bound.data })
  const agent = smith.open({ sessionId: "translation", systemPrompt: "将截图译成中文，按指定 JSON 返回。", abortSignal: signal })
  const result = await agent.send({ text: "翻译这张截图", images: [{ url, detail: "high" }] })
  if (result.ok && result.data.status === "done") return result.data.structured
  return result
}
```

- 字符串调用保持不变。`send`、`enqueue`、Worker 的 `send` 和 `context.previewUsage` 也接受 `{ text, images }`。图片可以单独发送，此时 `text` 传空字符串。`detail` 可选 `auto`、`low`、`high`。仅支持 HTTPS 地址或 PNG、JPEG、WebP、GIF 的 Base64 data URL。内核检查引用格式，图片由目标服务解码。
- 图片地址或内联数据随队列和会话保存，历史可能随上下文再次发给所选视觉模型。敏感截图请按宿主的数据保留策略处理。预算的 `count` 应考虑图片成本。含图片的队列批次记录当前模型和路由，切换目标后保留原消息。自定义队列需实现 `appendInputs` 和 `defer`。切到纯文本模型时仅给历史图片加占位说明，当前图片会被拒绝。
- 仅有 `vision: true` 也能发送图片。若同时指定 `inputModalities`，两处声明必须一致。音频、视频、文件及非文本输出目前仅可声明。内置适配器支持文本和图片输入，返回文本或由文本解析的 JSON 对象。
- `reasoningEffort` 优先取 `bind` 第四个参数，其次取模型默认值。两者都省略时由服务决定。实际支持的强度取决于模型。`responseFormat` 按绑定指定，普通测连会忽略它。直接调用适配器时在 `request.model` 设置参数，构造适配器时可以传 `capabilities` 启用同样的能力检查。
- `json_object` 只校验 JSON 对象，提示词需明确要求 JSON。`json_schema` 支持严格对象、数组、基本类型及简单枚举等约束。根类型必须是对象，各级对象都要声明全部必填项并设置 `additionalProperties: false`。不支持默认值、引用和组合条件。无效请求在发送前返回 `invalid_request`。
- 中间工具调用正常执行。结构化回复不发文本增量，最终通过校验后，适配器返回 `Reply.content` 和 `Reply.structured`，运行时返回 `done.text` 和 `done.structured`。拒答、截断或数据不匹配返回 `invalid_response`。普通文本仍支持流式增量和 `truncated` 状态。

### 数据与回退

0.1.0 宿主请先固定在已验证的旧提交。依赖精确版本的宿主需单独调整依赖、类型和调用点。使用本地链接时，重新构建 Smith 会直接改变宿主加载的产物。切换前备份数据，避免两版共同写入同一存储。内置存储读取旧服务商、会话及队列时转换到新结构，对应记录下次写入后仅保存新字段。回退需恢复旧数据备份。自定义存储由宿主同步升级。

此前的 `c210bd1` 已用可选 Memory 替换 Notes，仍使用 Notes 的宿主可以先固定在 `f6cc5b2`。内核不会自动导入旧笔记。

本次还增加可选的模型失败分类、按需选择的服务预设和 `SMITH_VERSION`。原有 `Result` 字段与 `OPENAI_COMPATIBLE_PRESETS` 的三项模板保留。

### 选择服务商

```ts
import { SMITH_VERSION, classifyModelError, createOpenAIAdapter, getProviderPresets } from "smith-agent-harness"

const presets = getProviderPresets([
  "deepseek", "openai", "ollama",
  { id: "lab", name: "Lab", baseUrl: "https://example.org/v1",
    protocol: "chat-completions", requiresApiKey: true }
])

async function listLocalModels(signal: AbortSignal) {
  const [local] = getProviderPresets(["ollama"])
  const adapter = createOpenAIAdapter({ baseUrl: local.baseUrl, timeoutMs: 5000 }, local.protocol)
  const result = await adapter.listModels(signal)
  if (!result.ok) {
    const kind = classifyModelError(result)
    if (kind === "cancelled") return
    console.warn(SMITH_VERSION, kind, result.code)
    return
  }
  return result.data
}
```

`getProviderPresets()` 默认返回四项。传入 `readonly (ProviderPresetId | ProviderPreset)[]` 可指定顺序，空数组返回空列表。未知 ID、重复 ID、覆盖内置 ID 或不合法的自定义模板都会抛错。每次返回新数组，模板只读。预设不会自动创建连接或选择默认模型。

Ollama 使用 `http://127.0.0.1:11434/v1` 和 Chat Completions。`requiresApiKey` 是配置提示。连接免密服务时省略 `getApiKey` 和 `credentialRef`。保存到 `ProviderManager` 时只传连接字段，分配独立的连接 ID 并填入实际模型列表，去掉模板专用的 `requiresApiKey`。

### 处理失败

内置适配器的 `listModels`、`generate` 和 `testModel` 在失败结果上提供 `errorKind`。宿主也可用 `classifyModelError(value)` 处理旧结果和异常。向量接口继续抛出异常，内置实现的 `ModelRequestError` 含有 `errorKind` 与 `code`。类型为 `ModelErrorKind`，运行时列表为 `modelErrorKinds`。

| 分类 | 含义 |
| --- | --- |
| `network_unreachable`、`network` | DNS 解析失败、连接被拒等不可达情况，或传输中断 |
| `proxy`、`tls` | 明确的代理或证书错误。仅凭 HTTP 502 无法断定代理故障 |
| `timeout`、`cancelled` | 请求超时或主动取消 |
| `authentication`、`permission` | 认证失败或访问被拒 |
| `rate_limit`、`quota` | 请求限流或明确的额度不足。只有 HTTP 429 时按限流处理 |
| `protocol`、`invalid_response` | 接口不兼容，或 JSON、流事件、响应结构无效 |
| `configuration`、`invalid_request` | 本地配置不完整或请求参数有误 |
| `server`、`unknown` | 服务端错误或证据不足 |

请保留通用失败分支。浏览器可能只给出模糊的 fetch 异常，此时不能判断 Ollama 是否已启动。避免解析提示文案或记录原始请求、异常及响应正文。

## 版本约定

- `package.json` 的 `version` 是唯一手工维护的版本。根入口和 `/core` 导出 `SMITH_VERSION`，构建会校验生成文件以及锁文件中的两处版本。
- 0.x 阶段兼容新增与修复递增补丁版本，破坏性变更递增次版本并写明迁移步骤。
- 确定版本后在 Smith 仓运行 `npm version minor --no-git-tag-version` 或相应的 `patch` 命令，再执行 `npm run version:sync`，更新本页变更记录并运行 `npm test`。这些步骤不会发布包或更新宿主。
- `npm run check:version` 单独核对版本。`npm test` 依次构建、按 [公开 API 示例](scripts/public-api.mts) 编译检查包入口和子路径，再运行测试。单独执行 `npm run check:api` 前需先构建。

## 宿主升级

| 引用方式 | 操作 |
| --- | --- |
| 拾译的 `link:../Smith` | 确认链接指向预期提交，在 Smith 运行 `npm ci` 和 `npm test`，重启宿主开发进程，再做宿主构建与测试。链接会直接看到新构建产物 |
| smith-web 的 Git 子模块 | 日常用 `git submodule update --init --recursive` 恢复宿主记录的提交。升级时单独选定已验证的内核提交，核对宿主依赖版本、构建并测试，再由宿主仓记录子模块指针 |

回退时恢复上次验证过的内核提交和匹配的宿主依赖，再重新构建。精确依赖版本有变化时由宿主显式更新。
