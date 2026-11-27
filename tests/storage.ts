import { BrowserSessions, MemoryStorage, WebStorage, type IStorage, type JsonValue } from "../src/index.js"

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}
const kv = new Map<string, string>()
const backend = {
  get length() { return kv.size },
  key: (index: number) => [...kv.keys()][index] ?? null,
  getItem: (key: string) => kv.get(key) ?? null,
  setItem: (key: string, value: string) => { kv.set(key, value) },
  removeItem: (key: string) => { kv.delete(key) }
}
const web = new WebStorage(backend)
const cycle: { self?: unknown } = {}
cycle.self = cycle

for (const storage of [new MemoryStorage(), web] as IStorage[]) {
  await storage.set("prefix%_a", 1)
  await storage.set("PREFIX%_b", 2)
  check(JSON.stringify((await storage.keys!("prefix%_")).data) === '["prefix%_a"]', "只枚举字面前缀")
  const dto = { present: true, rows: [null, "2026-11-27T00:00:00Z", 42] }
  const before = JSON.stringify(dto)
  check((await storage.set("sample", dto)).ok, "合法 JSON 写入失败")
  dto.rows.push(5)

  // Exercise the runtime contract too: callers may be plain JS or read external input.
  for (const value of [new Date(), undefined, { x: undefined }, [undefined], NaN, Infinity, -0,
    1n, Symbol("bad"), cycle, new Map(), new Array(2)]) {
    const result = await storage.set("sample", value as JsonValue)
    check(!result.ok, "不能有损地写入数据")
  }
  const loaded = await storage.get("sample")
  check(loaded.ok && JSON.stringify(loaded.data) === before, "无效写入覆盖了原值或存储保留了入参引用")
  check((await storage.remove("sample")).ok, "删除失败")
  const missing = await storage.get("sample")
  check(missing.ok && missing.data === null, "缺少的键应返回成功及 null")
}

const sessions = new BrowserSessions(backend)
const old = { prompt: "test", expanded: [], pending: null, remaining: [], rounds: 1, active: false,
  history: [{ role: "tool", callId: "old", result: { ok: true, code: 0, msg: "", notifyType: "silent" } }] }
backend.setItem("smith:session:legacy", JSON.stringify(old))
const loaded = await sessions.load("legacy")
const row = loaded.data?.history[0]
check(loaded.ok && row?.role === "tool" && row.result.data === null, "旧会话未恢复")
backend.setItem("smith:session:bad", JSON.stringify({ history: [] }))
check(!(await sessions.load("bad")).ok, "错误结构被读成有效会话")
backend.setItem("broken", "{")
check(!(await web.get("broken")).ok, "格式错误应返回失败")
backend.setItem("overflow", "1e500")
check(!(await web.get("overflow")).ok, "超出有限数范围的 JSON 应被拒绝")
console.log("通过：跨驱动 JSON 往返、非法值写入保护和旧会话恢复。")
