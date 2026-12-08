import { z } from "zod"
import { success, type Result } from "../src/kernel/result.js"
import { registerMcpTools, type McpToolClient } from "../src/adapters/mcp/client.js"
import { ToolRegistry, type Grant, type OperationContext } from "../src/kernel/tools/registry.js"

function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message) }
const registry = new ToolRegistry()
const signal = new AbortController().signal
const schema = { type: "object", properties: { id: { type: "integer", minimum: 1 } }, required: ["id"], additionalProperties: false }
const tool = { name: "read", description: "读目录项", inputSchema: schema }
let remoteCalls = 0
const client: McpToolClient = {
  async listTools({ cursor }) {
    return cursor ? { tools: [{ ...tool, name: "read.more" }] } : { tools: [tool], nextCursor: "second" }
  },
  async callTool({ name, arguments: args }, options) {
    check(options.signal === signal && options.operationId === "op", "远端执行上下文错误")
    check(name === "read" && args.id === 7, "远端调用数据错误")
    remoteCalls++
    return remoteCalls === 1 ? { content: [{ type: "text", text: "ok" }], structuredContent: { id: 7 } } :
      { isError: true, content: [{ type: "text", text: "目录已离线" }] }
  }
}
const catalog = await registerMcpTools(registry, "files", client, signal)
check(catalog.ok && catalog.data.length === 2, "分页获取 MCP 目录失败")
const [name, dotted] = catalog.data
check(/^[A-Za-z0-9_-]{1,64}$/.test(dotted), "远端工具名不适用于模型协议")
const grants = new Map<string, Grant>([[name, "discoverable"]])
const scope = registry.scope(grants)
const cards = scope.search("目录")
check(scope.visible([]).length === 0 && cards.length === 1 && !("inputSchema" in cards[0]), "渐进披露失败")
check(JSON.stringify(scope.visible([name])[0].inputSchema) === JSON.stringify(schema), "原始 schema 未保留")
check(!(await scope.execute(name, { id: 7 }, [], signal)).ok, "未展开的工具可以直接调用")
check(!(await scope.execute(name, { id: 0 }, [name], signal)).ok && remoteCalls === 0, "本地校验未生效")
check(!(await registry.scope(grants, { allowNetwork: false }).execute(name, { id: 7 }, [name], signal)).ok, "权限掩码漏检 MCP")
check((await scope.execute(name, { id: 7 }, [name], signal, undefined, "op")).ok, "远端结果未接入")
const remoteError = await scope.execute(name, { id: 7 }, [name], signal, undefined, "op")
check(!remoteError.ok && remoteError.msg === "目录已离线", "远端业务错误未映射")
registry.unregister(name)
check(!scope.has(name), "断开后已授权实例仍能发现工具")
const looping = await registerMcpTools(registry, "cycle", { ...client, async listTools() {
  return { tools: [tool], nextCursor: "repeat" }
} }, signal)
check(!looping.ok && !registry.scope(new Map([["mcp__cycle__read", "resident"]])).has("mcp__cycle__read"), "异常目录有部分注册")
const unsupported = await registerMcpTools(registry, "unsupported", { ...client, async listTools() {
  return { tools: [{ ...tool, inputSchema: { ...schema, minProperties: 1 } }] }
} }, signal)
check(!unsupported.ok, "导入器忽略的约束未被识别")

const invalidValidator = await registerMcpTools(registry, "invalid_validator", client, signal,
  () => () => ({ ok: true }) as Result<void>)
check(invalidValidator.ok, "应成功安装目录")
const invalidName = invalidValidator.data[0]
const beforeInvalid = remoteCalls
const invalidReply = await registry.scope(new Map([[invalidName, "resident"]])).execute(invalidName, { id: 7 }, [], signal, undefined, "op")
check(!invalidReply.ok && invalidReply.msg.includes("Result") && remoteCalls === beforeInvalid, "校验器返回格式错误时不能执行远程调用")

let executed = 0
let checked = 0
let retained: OperationContext | undefined
registry.register("inside", "内部子工具", z.object({ value: z.number() }), async (_, s, _progress, context) => {
  check(context.operationId === "parent/1" && s === signal, "嵌套上下文错误")
  executed++
  return success(1)
}, async args => { checked++; return success(args.value === 1) }, ["delete"])
registry.register("outer", "组合工具", z.object({ value: z.number() }), async (args, _s, _p, context) => {
  retained = context
  return context.invoke("inside", args)
})
grants.set("inside", "internal")
grants.set("outer", "resident")
check(!scope.has("inside") && scope.search("内部").length === 0 && !(await scope.execute("inside", { value: 1 }, ["inside"], signal)).ok,
  "内部工具直接暴露给模型")
check((await scope.execute("outer", { value: 1 }, [], signal, undefined, "parent")).ok && executed === 1 && checked === 1,
  "嵌套工具未执行")
check(retained && !(await retained.invoke("inside", { value: 1 })).ok, "越过父调用生命周期")
check(!(await scope.execute("outer", { value: 0 }, [], signal)).ok && Number(executed) === 1 && Number(checked) === 2,
  "嵌套调用跳过前置校验")
check(!(await registry.scope(grants, { allowDelete: false }).execute("outer", { value: 1 }, [], signal)).ok, "嵌套操作跳过删除掩码")
grants.set("inside", { visibility: "resident", permission: "ask" })
const permission = await scope.execute("outer", { value: 1 }, [], signal)
check(!permission.ok && permission.msg.includes("顶层") && Number(executed) === 1, "嵌套操作跳过审批")
grants.delete("inside")
check(!(await scope.execute("outer", { value: 1 }, [], signal)).ok, "撤销权限未生效")
check((await scope.checkOutcome("outer", {}, "op", signal)).ok, "未知结果查询未返回")
registry.registerOutcomeCheck("outer", async (_, id) => success({ status: "completed", result: success(id) }))
const known = await scope.checkOutcome("outer", {}, "op", signal)
check(known.ok && known.data.status === "completed" && known.data.result.data === "op", "未按操作 ID 核实")
check(!(await scope.execute("outer", { value: 1 }, [], AbortSignal.abort())).ok, "取消的调用被执行")
console.log("通过：MCP 分页、注册与注销、渐进披露、本地参数校验、受限嵌套工具与结果核实。")
