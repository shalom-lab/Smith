import { modelErrorKinds, type ModelErrorKind, type Result } from "../../interfaces/result.js"

export function modelFailure(errorKind: ModelErrorKind, msg: string, code = 1): Extract<Result<never>, { ok: false }> {
  return { ok: false, errorKind, code: Number.isFinite(code) && code !== 0 ? code : 1, data: null, msg, notifyType: "toast" }
}

/** For embedding callers whose interface returns vectors and throws on failure. */
export class ModelRequestError extends Error {
  constructor(readonly errorKind: ModelErrorKind, message: string, readonly code: number) { super(message) }
}

export function abortedRequest(signal: AbortSignal, msg?: string) {
  const timeout = signal.reason?.name === "TimeoutError"
  return modelFailure(timeout ? "timeout" : "cancelled", msg ?? (timeout ? "模型请求超时" : "模型请求已取消"))
}

export function httpErrorKind(status: number): ModelErrorKind {
  switch (status) {
    case 401: return "authentication"
    case 403: return "permission"
    case 407: return "proxy"
    case 408: case 504: return "timeout"
    case 429: return "rate_limit"
    case 405: case 406: case 415: case 426: return "protocol"
    case 400: case 413: case 422: return "invalid_request"
    default: return status >= 500 && status < 600 ? "server" : "unknown"
  }
}

const transportCodes = new Map<string, [ModelErrorKind, string]>([
  ["ENOTFOUND", ["network_unreachable", "DNS 找不到主机"]],
  ["EAI_AGAIN", ["network_unreachable", "DNS 暂时无法解析主机"]],
  ["ENETUNREACH", ["network_unreachable", "网络不可达"]],
  ["EHOSTUNREACH", ["network_unreachable", "主机不可达"]],
  ["ECONNREFUSED", ["network_unreachable", "连接被拒绝"]],
  ["ERR_CONNECTION_REFUSED", ["network_unreachable", "连接被拒绝"]],
  ["ERR_NAME_NOT_RESOLVED", ["network_unreachable", "DNS 找不到主机"]],
  ["ERR_ADDRESS_UNREACHABLE", ["network_unreachable", "主机不可达"]],
  ["ERR_INTERNET_DISCONNECTED", ["network_unreachable", "网络已断开"]],
  ["ECONNRESET", ["network", "连接被重置"]],
  ["EPIPE", ["network", "连接中断"]],
  ["UND_ERR_SOCKET", ["network", "网络连接意外关闭"]],
  ["ETIMEDOUT", ["timeout", "网络连接超时"]],
  ["ESOCKETTIMEDOUT", ["timeout", "网络连接超时"]],
  ["ERR_CONNECTION_TIMED_OUT", ["timeout", "网络连接超时"]],
  ["UND_ERR_CONNECT_TIMEOUT", ["timeout", "建立连接超时"]],
  ["UND_ERR_HEADERS_TIMEOUT", ["timeout", "等待响应头超时"]],
  ["UND_ERR_BODY_TIMEOUT", ["timeout", "读取响应超时"]],
  ["EACCES", ["permission", "网络访问被拒绝"]],
  ["EPERM", ["permission", "网络访问被拒绝"]],
  ["CERT_HAS_EXPIRED", ["tls", "TLS 证书已过期"]],
  ["ERR_TLS_CERT_ALTNAME_INVALID", ["tls", "TLS 证书主机名不匹配"]],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", ["tls", "无法验证 TLS 证书链"]],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", ["tls", "缺少受信任的 TLS 签发证书"]],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", ["tls", "TLS 证书为自签名"]],
  ["SELF_SIGNED_CERT_IN_CHAIN", ["tls", "TLS 证书链含自签名证书"]]
])
for (const code of ["ERR_PROXY_CONNECTION_FAILED", "ERR_TUNNEL_CONNECTION_FAILED", "ERR_PROXY_AUTH_REQUESTED",
  "ERR_NO_SUPPORTED_PROXIES", "ERR_PROXY_CERTIFICATE_INVALID", "UND_ERR_PRX_TLS", "EPROXY"])
  transportCodes.set(code, ["proxy", "代理连接失败"])

/** Walk causes and AggregateErrors, never exposing arbitrary exception text, hosts or URLs. */
export function transportError(error: unknown) {
  const pending = [error], seen = new Set<object>(), details = new Set<string>()
  const kinds = new Set<ModelErrorKind>()
  while (pending.length && seen.size < 64) {
    const cause = pending.pop()
    if (!cause || typeof cause !== "object" || seen.has(cause)) continue
    seen.add(cause)
    try {
      // Chromium wrappers sometimes expose the machine code only as a net:: prefix.
      const net = "message" in cause && typeof cause.message === "string" ? /^net::(ERR_[A-Z_]+)\b/.exec(cause.message)?.[1] : undefined
      const code = "code" in cause && typeof cause.code === "string" ? cause.code : net
      const name = "name" in cause ? cause.name : undefined
      const known = code && transportCodes.get(code)
      if (known) {
        kinds.add(known[0])
        details.add(known[1] + " (" + code + ")")
      } else if (name === "TimeoutError") kinds.add("timeout")
      else if (name === "AbortError" || code === "ABORT_ERR" || code === "UND_ERR_ABORTED") kinds.add("cancelled")
      if ("cause" in cause) pending.push(cause.cause)
      if ("errors" in cause && Array.isArray(cause.errors)) pending.push(...cause.errors.slice(0, 64))
    } catch { /* Ignore unreadable exception properties. */ }
  }
  const kind: ModelErrorKind = kinds.has("proxy") ? "proxy" : kinds.size === 1 ? [...kinds][0] : "unknown"
  return { kind, details: [...details].join("；") }
}

/** Also accepts legacy failed Results, which may have only a numeric HTTP status. */
export function classifyModelError(error: unknown): ModelErrorKind {
  if (error && typeof error === "object") {
    try {
      if ("ok" in error && error.ok === true) return "unknown"
      if ("errorKind" in error && modelErrorKinds.includes(error.errorKind as ModelErrorKind))
        return error.errorKind as ModelErrorKind
      if ("ok" in error && error.ok === false && "code" in error && typeof error.code === "number")
        return httpErrorKind(error.code)
    } catch { return "unknown" }
  }
  return transportError(error).kind
}
