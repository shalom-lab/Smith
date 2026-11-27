# <img src="assets/brand/smith-logo.svg" alt="" width="48" height="48" align="absmiddle"> Smith · TypeScript Agent Harness

![Smith 项目横幅，黑衣特工的墨镜映着荧光绿代码](assets/brand/smith-banner.png)

Smith 是用 TypeScript 写的通用 Agent 内核。它负责维护对话、请求模型、执行工具，并在需要用户回答或批准操作时暂停和继续。终端、浏览器或桌面应用都可以作为宿主，自行选择模型、存储和工具。仓库自带一个可以连续对话的 CLI。

[技术架构](ARCHITECTURE.md) · [TypeScript 接口约定](docs/单Agent-TypeScript接口约定.md) · [单 Agent 开发设计](docs/单Agent开发设计.md)

[Logo · SVG](assets/brand/smith-logo.svg) · [Logo · PNG](assets/brand/smith-logo.png) · [竖版海报](assets/brand/smith-poster.png)

## 在终端运行

在项目根目录使用 Node.js 22.16 或更高版本运行以下命令。

```sh
npm ci
npm run smith
```

在 `你 >` 后输入第一条消息，也可以用 `npm run smith -- "你好，Smith"` 带入首条消息。回复后可以继续聊，输入 `/exit` 退出。示例把会话和笔记保存在内存里，退出进程后清空。

**离线试跑**　未设置模型模式时，CLI 使用离线统计演示，也可以显式设置 `SMITH_MODEL_MODE=offline`。输入 `Smith`，选 `1` 统计字符数，预览中会显示 `5`。输入 `y` 批准后，结果会写入本次运行的笔记。

**接入大模型**　在项目根目录的 `.env` 填写以下配置。使用其他兼容 Chat Completions 的服务时，把地址、模型名和密钥一起换成该服务的值。启动命令会读取 `.env`，终端已有的同名变量优先。

```dotenv
SMITH_MODEL_MODE=openai-compatible
SMITH_BASE_URL=https://api.openai.com/v1
SMITH_MODEL_NAME=gpt-4.1-mini
SMITH_API_KEY=
```

## 开发与验证

`npm run build` 编译 TypeScript，`npm test` 编译并运行测试。想把 Smith 接进自己的应用，可以从宿主如何注入模型和存储看起。[宿主组装示例](ARCHITECTURE.md#宿主如何组装-smith) · [CLI 源码](examples/smith.ts)
