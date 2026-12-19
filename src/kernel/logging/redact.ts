import type { JsonValue } from "../../interfaces/storage.js"

const hidden = "[REDACTED]"
const privateFields = new Set(["authorization", "proxyauthorization", "apikey", "xapikey", "accesstoken",
  "refreshtoken", "idtoken", "token", "password", "passwd", "secret", "clientsecret", "privatekey", "cookie", "setcookie"])
const fieldValue = /(\b(?:authorization|proxy-authorization|(?:set[-_]?)?cookie|x-api-key|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|token|password|passwd|secret|client[-_]?secret|private[-_]?key)\b["']?\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}"']+)/gi

export function redactText(text: string): string {
  // Header values can contain multiple cookies or a non-Bearer authorization scheme.
  const sanitized = text.replace(/(\b(?:(?:proxy-)?authorization|(?:set-)?cookie)[ \t]*:[ \t]*)[^\r\n]*/gi, "$1" + hidden)
    .replace(/\b(Bearer|Basic)\s+[a-z0-9_.~+\/=-]+/gi, "$1 " + hidden)
    .replace(fieldValue, (_match, prefix: string, value: string) =>
      prefix + (value[0] === '"' || value[0] === "'" ? value[0] + hidden + value[0] : hidden))
    .replace(/\bsk-[a-zA-Z0-9_-]{12,}\b/g, hidden)
  // A raw header inside a JSON string ends at an escaped newline, not the end of the record.
  if (sanitized !== text && /^\s*[\[{]/.test(text)) {
    try { return JSON.stringify(redactData(JSON.parse(text))) }
    catch { /* Non-JSON log lines can also start with a bracket. */ }
  }
  return sanitized
}

export function redactData(value: JsonValue): JsonValue {
  if (typeof value === "string") return redactText(value)
  if (value === null || typeof value !== "object") return value
  if (Array.isArray(value)) return value.map(redactData)
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, privateFields.has(key.toLowerCase().replace(/[-_\s]/g, "")) ? hidden : redactData(item)]))
}
