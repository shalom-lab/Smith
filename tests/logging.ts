import { EventBus } from "../src/kernel/events.js"
import { failure, type Result } from "../src/kernel/result.js"
import { DiagnosticLogger, StoredLogs, attachLogger, type LogEntry } from "../src/host/logging/logger.js"
import { MemoryStorage, type JsonValue } from "../src/kernel/storage/storage.js"

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
function value<T>(result: Result<T>): T {
  if (!result.ok) throw new Error(result.msg)
  return result.data
}

class IntermittentStorage extends MemoryStorage {
  failAt = ""
  override async remove(key: string) {
    return key === this.failAt ? failure("injected removal failure") : super.remove(key)
  }
  override async set(key: string, data: JsonValue) {
    return key === this.failAt ? failure("injected write failure") : super.set(key, data)
  }
}

const storage = new IntermittentStorage()
const logs = new StoredLogs(storage)
const logger = new DiagnosticLogger(logs)
const bus = new EventBus()
const errors: string[] = []
const detach = attachLogger(bus, logger, message => errors.push(message))
const origin = { agentId: "a", traceId: "trace-1" }
bus.emit({ type: "model_delta", sessionId: "s", detail: "Hi" }, origin)
bus.emit({ type: "model_end", sessionId: "s", detail: "" }, origin)
bus.emit({ type: "tool_result", callId: "call", sessionId: "s", detail: "failed", code: 1 }, origin)
detach()
bus.emit({ type: "done", sessionId: "s", detail: "unobserved" }, origin)

const reopened = new StoredLogs(storage)
const initial = value(await reopened.list({ sessionId: "s", traceId: origin.traceId }))
check(initial.length === 2 && initial[0].level === "info" && initial[1].level === "error", "事件级别和订阅范围")
check(initial[1].agentId === "a" && initial[1].callId === "call" && initial[0].timestamp > 0, "事件链路标识")
check(JSON.stringify(initial[1].data) === JSON.stringify({ phase: "tool_result", type: "tool_call", code: 1 }), "工具错误码")
check(value(await logs.list({ sessionId: "other", traceId: origin.traceId })).length === 0, "过滤条件同时生效")

const peers = [logger, new DiagnosticLogger(reopened)]
const writes = Array.from({ length: 16 }, (_, i) =>
  peers[i % peers.length].log("info", String(i), { sessionId: "parallel", traceId: "trace-2" }))
check((await Promise.all(writes)).every(result => result.ok), "同一日志库允许并发生产者")
check(value(await logs.list({ level: "info" })).length === 17, "写入不能互相覆盖")
const subset = value(await logs.exportJSON({ level: "error" }))
check(value(await reopened.importJSON(subset)) === 0, "导回已存在的行保持幂等")

const remote: LogEntry[] = Array.from({ length: 160 }, (_, i) => ({
  id: "remote-" + i, timestamp: i, level: "info", message: String(i), traceId: "import"
}))
const archive = JSON.stringify({ version: 1, entries: remote })
for (const key of ["smith:logs:v1:page:1", "smith:logs:v1:count"]) {
  storage.failAt = key
  check(!(await logs.importJSON(archive)).ok, "存储错误返回给导入方")
  check(value(await reopened.list()).length === 18, "导入失败不会暴露半个归档")
}
storage.failAt = ""
check(value(await logs.importJSON(archive)) === remote.length, "重试完整导入")
check(value(await logs.importJSON(archive)) === 0, "重复导入")
check(value(await logs.list({ traceId: "import" })).length === 160, "按链路恢复导入记录")
check(!(await logs.importJSON('{"version":2,"entries":[]}')).ok, "拒绝未知归档版本")
check(!(await logs.importJSON(JSON.stringify({ version: 1, entries: [...remote, { id: "broken" }] }))).ok,
  "拒绝损坏条目")
check(value(await logs.list()).length === 178, "损坏归档不会写入数据")

const failed = new Promise<string>(resolve => {
  attachLogger(bus, { log: async () => failure("sink unavailable") }, resolve)
})
bus.emit({ type: "done", sessionId: "s", detail: "complete" }, origin)
check(await failed === "sink unavailable" && errors.length === 0, "错误可观测且不打断事件发送")
value(await logger.log("warn", "Authorization: Bearer raw-secret-for-test", {
  traceId: "root", subTraceId: "child", data: { headers: { "X-API-Key": "raw-secret-for-test" },
    body: [{ clientSecret: "raw-secret-for-test", maxTokens: 1024 }],
    url: "https://example.invalid/?access_token=raw-secret-for-test&ok=true" }
}))
value(await logs.importJSON(JSON.stringify({ version: 1, entries: [{
  ...remote[0], id: "secret", traceId: "root", subTraceId: "child",
  message: 'report: {"apiKey": "raw-secret-for-test"}', data: { password: "raw-secret-for-test" }
}] })))
const safe = value(await logs.exportJSON({ subTraceId: "child" }))
check(JSON.parse(safe).entries.length === 2 && safe.includes("[REDACTED]") &&
  !safe.includes("raw-secret-for-test") && safe.includes("1024"), "子链路筛选和日志脱敏")
console.log("通过：日志订阅、链路过滤、并发写入与可重试的归档导入。")

const protectedBus = new EventBus()
let streamed = ""
protectedBus.subscribeStandard(async event => {
  if (event.phase === "model_delta") streamed += event.content
  throw new Error("diagnostic subscriber failed")
})
attachLogger(protectedBus, logger)
for (const detail of ["first-fragment", "second-fragment"]) {
  protectedBus.emit({ type: "model_delta", sessionId: "private", detail }, origin)
}
protectedBus.emit({ type: "done", sessionId: "private", detail: streamed }, origin)
await new Promise(resolve => setTimeout(resolve, 0))
const privateEntries = value(await logs.list({ sessionId: "private" }))
check(streamed === "first-fragmentsecond-fragment" && privateEntries.length === 1 &&
  privateEntries[0].message === "done", "UI 收到原始增量，诊断只保存边界")

const first = value(await logs.listPage({ traceId: "import" }, 0, 119))
const more = value(await logs.listPage({ traceId: "import" }, first.nextCursor!, 119))
check(first.entries.length === 119 && more.entries.length === 41 && more.nextCursor === null &&
  first.entries[118].id !== more.entries[0].id, "筛选分页跨越存储页且不重复")
storage.failAt = "smith:logs:v1:page:0"
check(!(await logs.retainPages(1)).ok, "存储删除失败须报告并保留重试位置")
check(value(await reopened.listPage({}, 0, 1)).entries[0].id === "remote-110", "删除中断后到期内容已隐藏")
storage.failAt = ""
value(await logs.retainPages(1))
check(value(await storage.get("smith:logs:v1:page:0")) === null, "到期页已移除")
check(value(await reopened.listPage({}, 0, 1)).entries[0].id === "remote-110", "旧游标从新保留边界继续")

const updates = new EventBus()
let calls = 0
const received: string[] = []
function render() {
  calls++
  // Bound the regression even when run against an older live-Set dispatcher.
  if (calls < 3) {
    unsubscribe()
    unsubscribe = updates.subscribe(render)
  }
}
let unsubscribe = updates.subscribe(render)
updates.subscribe((event, standard) => {
  event.detail = "changed by renderer"
  standard.content = "changed by renderer"
  standard.phase = "model_delta"
})
updates.subscribe((event, standard) => { received.push(event.detail, standard.content) })
const messages: string[] = []
attachLogger(updates, { log(_level, message) { messages.push(message) } })
const notification = { type: "error" as const, sessionId: "s", detail: "Authorization: Bearer testcredential" }
updates.emit(notification)
check(calls === 1 && notification.detail === "Authorization: Bearer testcredential" &&
  received.every(text => text === notification.detail) && messages.length === 1 && !messages[0].includes("testcredential"),
  "订阅者重订阅或修改副本时影响了当前分发与诊断")
updates.emit(notification)
check(Number(calls) === 2, "新订阅从下一条事件开始")
const replacedBus = new EventBus()
let laterCalls = 0
const later = () => { laterCalls++ }
const replace = replacedBus.subscribe(() => {
  replace()
  oldSubscription()
  replacedBus.subscribe(later)
})
const oldSubscription = replacedBus.subscribe(later)
replacedBus.emit(notification)
check(laterCalls === 0, "同一回调重新注册后不应收到先前已发出的事件")
oldSubscription()
replacedBus.emit(notification)
check(Number(laterCalls) === 1, "过期的取消句柄不应移除新版订阅")
let failures = 0
const rejected = async () => { failures++; throw Error("failed to display diagnostic") }
attachLogger(updates, { log() { throw Error("synchronous storage failure") } }, rejected)
attachLogger(updates, { async log() { return failure("asynchronous storage failure") } }, rejected)
updates.emit(notification)
await new Promise(resolve => setTimeout(resolve, 0))
check(failures === 2, "同步和异步日志失败应各通知一次，观察回调拒绝应被隔离")

let enter!: () => void, release!: () => void
const entered = new Promise<void>(resolve => { enter = resolve })
const gate = new Promise<void>(resolve => { release = resolve })
class SlowStore extends MemoryStorage {
  override async get(key: string) { enter(); await gate; return super.get(key) }
}
const blocked = new StoredLogs(new SlowStore()).list()
await entered
let timer: ReturnType<typeof setTimeout> | undefined
try {
  const separate = new StoredLogs(new MemoryStorage())
  const result = await Promise.race([separate.append(remote[0]), new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("独立日志库被慢后端的锁阻塞")), 2000)
  })])
  check(result.ok, result.msg)
} finally { clearTimeout(timer); release(); await blocked }

const shared = new MemoryStorage()
function bridge() {
  return { get: shared.get.bind(shared), set: shared.set.bind(shared), remove: shared.remove.bind(shared), applyBatch: shared.applyBatch.bind(shared) }
}
const opaqueWriters = [new StoredLogs(bridge()), new StoredLogs(bridge())]
const bridged = await Promise.all(remote.slice(0, 16).map((entry, i) => opaqueWriters[i % 2].append(entry)))
check(bridged.every(result => result.ok) && value(await opaqueWriters[0].list()).length === 16,
  "未标识底层介质的独立包装器仍须共用默认锁")

const headers = "Cookie: sid=fixture-1; account=fixture-2\r\nSet-Cookie: session=fixture-3; Path=/\nAuthorization: Custom fixture-4\nHTTP 400"
value(await logger.log("warn", headers, { traceId: "headers", data: {
  raw: JSON.stringify({ cookie: "fixture-5", "set-cookie": "fixture-6", headers, status: 400 })
} }))
const sanitized = value(await logs.exportJSON({ traceId: "headers" }))
check(!sanitized.includes("fixture-") && sanitized.includes("HTTP 400") && sanitized.includes("status"),
  "原始请求头和字符串中的 Cookie 必须脱敏，并保留后续诊断信息")
const report = JSON.parse(JSON.parse(sanitized).entries[0].data.raw)
check(report.cookie === "[REDACTED]" && report.headers.endsWith("HTTP 400") && report.status === 400,
  "脱敏后仍可解析带原始请求头的 JSON 日志正文")
