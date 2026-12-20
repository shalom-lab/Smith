/** Stable model-request categories. Callers should handle unknown without inferring from msg. */
export const modelErrorKinds = Object.freeze([
  "network_unreachable", "network", "proxy", "tls", "timeout", "cancelled", "authentication", "permission",
  "rate_limit", "quota", "protocol", "invalid_response", "invalid_request", "configuration", "server", "unknown"
] as const)
export type ModelErrorKind = typeof modelErrorKinds[number]

/** 宿主展示结果的方式。toast 是短提示，alert 需要用户留意，silent 表示静默处理。 */
export type NotifyType = "toast" | "alert" | "silent"

/** 调用结束后先看 ok。成功时从 data 取值。失败时从 code 和 msg 了解原因。 */
export type Result<T> =
  | { ok: true; code: 0; data: T; msg: string; notifyType: "silent" }
  | { ok: false; errorKind?: ModelErrorKind; code: number; data: null; msg: string; notifyType: "toast" | "alert" }
