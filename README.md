# Smith

![Smith · TypeScript Agent Harness](assets/brand/smith-banner.png)

[内核技术文档](https://shalom-lab.github.io/Smith/) · [接口索引](https://shalom-lab.github.io/Smith/interfaces.html)

Smith 是一个可嵌入终端、浏览器和桌面应用的 TypeScript Agent 内核。宿主选择模型、存储和工具，Smith 负责维护对话并执行工具调用。遇到信息不足或需要授权的操作时，Smith 会保存进度，等用户回答或批准后继续。

接入新版本前，参阅[版本与宿主升级](CHANGELOG.md)，其中包含模型配置迁移、错误分类和 Ollama 预设的用法。[架构总图和 16 张模块图](docs/blueprints/README.md)

## 嵌入已有宿主

已有模型绑定 `binding: ModelBinding` 时，可以用内存会话完成第一轮对话。宿主只需给对话一个可复用的 `sessionId`。

```ts
import { Smith } from "smith-agent-harness/core"
import type { ModelBinding } from "smith-agent-harness/interfaces"

async function firstTurn(binding: ModelBinding) {
  const smith = new Smith({ currentModel: () => binding })
  const chat = smith.open({ sessionId: "demo", systemPrompt: "用中文简短回答。" })
  return chat.send("你好")
}
```

持续对话时复用同一个 Smith 实例和会话 ID。需要 OpenAI 或持久化驱动时，可分别从 `smith-agent-harness/adapters/openai` 和 `smith-agent-harness/adapters/storage` 导入。

## 快速开始

需要 Node.js 22.16 或更高版本。在项目根目录运行以下命令。

```sh
npm ci
npm run smith
```

未配置模型时，CLI 会运行离线演示，无需 API 密钥。在 `你 >` 后输入 `Smith`，选 `1` 统计字符数。Smith 会展示结果 `5` 并询问是否写入记忆。输入 `y`，它就会把结果记下来。

`npm run smith` 启动的是 **参考宿主（CLI）**，源码在 `examples/`，不是内核本身。它演示如何装配模型、存储、斜杠命令与工具；产品宿主应对照其装配方式自行接入，而不是把 `examples` 当成库的一部分。

CLI 支持连续对话，也可以用 `npm run smith -- "你好，Smith"` 带入第一条消息。输入 `/exit` 退出。示例的会话和记忆都存在内存中，只在本次运行期间保留。可通过 [装配指南](docs/创建与运行Agent.md#给-agent-开放会话历史与记忆) 选择是否启用会话记忆。

输入 `/tools` 查看当前会话可用的工具及来源，`/help` 查看命令。接入支持工具调用的模型后，可以试试「把刚才商定的接口约束存成记忆」或「找出这段对话里第一次提到存储驱动的原话」。写记忆时 CLI 会先展示审批预览。[内核工具与数据范围](ARCHITECTURE.md#工具如何暴露校验与审批)

要处理项目里的真实文件，启动时用 `--workspace` 指定目录。例如，在项目根目录运行下面的命令，然后输入「读一下 README.md，用三句话介绍这个项目」。`read_file` 按需分段读取。`edit_file` 可以在已读版本上精确替换一段文字，`write_file` 可以新建文件或替换全文。CLI 默认在执行这两种修改前展示预览并请求批准。[工作区接入](docs/创建与运行Agent.md#给-agent-一个工作区)

```sh
npm run smith -- --workspace .
```

需要让几段对话共用一组文件时，宿主可创建项目。比如把文稿放在可写的主目录，把资料文件夹设为只读。每段项目对话都有自己的历史和记忆，文件工具按当前任务的目录权限读写。[项目与多目录接入](docs/创建与运行Agent.md#让多个对话共用一个项目)

CLI 可把两类提示词存为预设，重启后继续使用。

| 想做的事 | 示例 |
| --- | --- |
| 保存系统提示，设为新会话默认值 | `/preset save 评审 你是代码评审员，只报告可验证的问题。`，再执行 `/preset default 评审` |
| 把系统预设用于当前会话 | `/preset apply 评审` |
| 存一句常用提问，作为用户消息发送 | `/prompt save 总结 请用三点总结以上内容。`，再执行 `/prompt use 总结` |

两类预设都支持 `list / show / save / edit / rename / delete / default`。名称含空格时可用双引号，例如 `/prompt save "Code review" 请检查这次修改的回归风险。`。改名后仍保留原来的默认选择。预设默认保存在用户目录下的 `.smith/presets.sqlite`，可通过 `SMITH_PRESETS_DB` 指定其他文件或 `:memory:`。

## 接入大模型

复制 `.env.example` 为 `.env`，在 `SMITH_API_KEY` 中填入自己的密钥。

```dotenv
SMITH_MODEL_MODE=openai-compatible
SMITH_BASE_URL=https://api.openai.com/v1
SMITH_MODEL_NAME=gpt-4.1-mini
SMITH_API_KEY=
```

重新运行 `npm run smith` 即可与模型对话。OpenAI 官方地址默认使用 Responses API，其他地址默认使用 Chat Completions。代理或自建服务可用 `SMITH_API_PROTOCOL=responses` 或 `SMITH_API_PROTOCOL=chat-completions` 指定协议。切回离线演示时将 `SMITH_MODEL_MODE` 设为 `offline`。终端中已有的同名环境变量优先于 `.env`。

## 开发

`npm run build` 编译 TypeScript，`npm test` 编译并运行测试。

编译后可运行 `node --env-file-if-exists=.env scripts/eval-long-task.mjs`，用配置的真实模型评测任务中断恢复。脚本在失败回执落盘后退出子进程，新进程用 `resumeTask(taskId)` 继续执行。验收覆盖任务与链路标识、计划、重测记录和 1,001 个金额的折扣结果。

推荐按边界引入模块（根导出仍可用，便于兼容旧代码）：

```ts
import { Smith, AgentRuntime, EventBus } from "smith-agent-harness"
import { createOpenAIAdapter } from "smith-agent-harness/adapters/openai"
import { openHostStorage } from "smith-agent-harness/adapters/storage"
import { NodeWorkspaceFiles } from "smith-agent-harness/workspace/node"
```

- **选择应用能力**　查看装配全景图，对照聊天、编程、知识库和多 Agent 的组合方式。[宿主装配指南](docs/宿主装配指南.md)
- **接入应用**　运行第一个 Agent，了解模型、存储和工具权限分别在哪里配置。[创建与运行 Agent](docs/创建与运行Agent.md) · [宿主装配示例](ARCHITECTURE.md#宿主如何组装-smith)
- **开发自定义工具**　[工具定义、原子安装与会话授权](docs/创建与运行Agent.md#自定义工具)
- **扩展内核**　查阅模型适配器、存储驱动和工具的接口签名。[TypeScript 接口约定](docs/单Agent-TypeScript接口约定.md)
- **理解运行流程**　了解工具按需加载、用户追问和审批恢复的设计依据。[单 Agent 开发设计](docs/单Agent开发设计.md)
