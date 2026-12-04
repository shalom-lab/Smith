# 实作：给工具接入审批

运行这个例子会发生三件事：模型请求把「草稿」改名为「周报」，另一位编辑者抢先改了标题，用户看过更新后的预览才提交成功。标题保存在进程内，模型由本地函数实现，整个过程可以离线运行。

## 在仓库根目录运行

需要 Node.js 22.16 或更高版本。首次运行先安装依赖，再编译内核。示例通过包的公开入口加载编译产物。

```sh
npm ci
npm run build
node examples/approval-walkthrough.js
```

```text
首次审批：草稿 → 周报
重新审批：会议记录 → 周报
最终标题：周报
```

## 模型提出调用

第一次生成返回工具名、参数和调用 ID。收到工具结果后，第二次生成才给出最终文本。这使读者可以单独验证运行循环和审批。

<<< ../../examples/approval-walkthrough.js#model

## 工具决定什么条件下可以写入

`prepare` 读取当前标题和版本。用户批准后，`executeApproved` 在同一个同步代码段里比较版本并写入。若后端是数据库，要在事务或条件更新中完成比较与写入。

<<< ../../examples/approval-walkthrough.js#guard

## 宿主消费审批结果

审批的结果仍可能是 `waiting_approval`。下面的断言验证旧审批没有覆盖「会议记录」，同时验证新预览得到新的审批 ID。实际界面每次都应展示最新预览，等待用户决定。

<<< ../../examples/approval-walkthrough.js#host

[工具授权契约](./tools) · [刷新后找回审批](./recovery)
