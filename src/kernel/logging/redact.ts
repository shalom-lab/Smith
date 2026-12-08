import type { JsonValue } from "../../interfaces/storage.js"

const hidden = "[REDACTED]"
const privateFields = new Set(["authorization", "proxyauthorization", "apikey", "xapikey", "accesstoken",
  "refreshtoken", "idtoken", "token", "password", "passwd", "secret", "clientsecret", "privatekey", "cookie", "setcookie"])
const fieldValue = /(\b(?:authorization|proxy-authorization|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|password|passwd|secret|client[-_]?secret|private[-_]?key)\b["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}"']+)/gi

export function redactText(text: string): string {
  return text.replace(/\b(Bearer|Basic)\s+[a-z0-9_.~+\/=-]+/gi, "$1 " + hidden)
    .replace(fieldValue, (_match, prefix: string) => prefix + hidden)
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}\b/g, hidden)
}

export function redactData(value: JsonValue): JsonValue {
  if (typeof value === "string") return redactText(value)
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(redactData)
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, privateFields.has(key.toLowerCase().replace(/[-_\s]/g, "")) ? hidden : redactData(item)]))
}
