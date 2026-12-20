import { z } from "zod"

const jsonObject = z.record(z.string(), z.unknown())

// Zod's JSON Schema importer ignores some assertion keywords. Reject those contracts
// before a tool is registered or a structured request is sent.
const annotations = ["$schema", "$id", "description", "title", "default", "examples", "$comment"]
const supported: Record<string, string[]> = {
  object: ["properties", "required", "additionalProperties"], array: ["items", "minItems", "maxItems"],
  string: ["minLength", "maxLength", "pattern"], number: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"],
  integer: ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"], boolean: [], null: []
}
function checkSchema(value: unknown, strict: boolean) {
  if (typeof value === "boolean" && !strict) return
  const schema = jsonObject.parse(value)
  const type = schema.type
  const keys = Object.keys(schema).filter(key => !annotations.includes(key))
  if (type !== undefined && (typeof type !== "string" || !Object.hasOwn(supported, type))) {
    throw new Error("此 schema 需要宿主提供校验器")
  }
  if (strict) {
    // Zod would insert a default into missing required fields, concealing incomplete model replies.
    if ("default" in schema) throw new Error("严格输出不接受默认值")
    for (const key of ["minItems", "maxItems", "minLength", "maxLength"]) {
      const n = schema[key]
      if (n !== undefined && (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0))
        throw new Error("长度约束无效")
    }
    for (const key of ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]) {
      if (key in schema && !Number.isFinite(schema[key])) throw new Error("数值约束无效")
    }
    if (typeof schema.multipleOf === "number" && schema.multipleOf <= 0) throw new Error("倍数约束无效")
    if ("pattern" in schema && typeof schema.pattern !== "string") throw new Error("正则表达式无效")
  }
  // enum/const short-circuit the Zod importer. Combining them with other
  // assertions needs a full validator. A matching primitive type is redundant.
  if ("enum" in schema || "const" in schema) {
    const values = "enum" in schema ? schema.enum : [schema.const]
    if (!Array.isArray(values) || (strict && (!values.length || new Set(values).size !== values.length)) ||
        keys.some(key => !["type", "enum", "const"].includes(key)) ||
        ("enum" in schema && "const" in schema) || values.some(val =>
          (val !== null && !["boolean", "number", "string"].includes(typeof val)) ||
          (type !== undefined && (type === "integer" ? !Number.isInteger(val) : type !== (val === null ? "null" : typeof val))))) {
      throw new Error("此枚举 schema 需要宿主提供校验器")
    }
    return
  }
  if (strict && !type) throw new Error("缺少结构化字段类型")
  const allowed = typeof type === "string" ? ["type", ...supported[type]] : []
  const unsupported = keys.find(key => !allowed.includes(key))
  if (unsupported) throw new Error("此 schema 关键字需要宿主提供校验器：" + unsupported)
  if (type === "object") {
    const props = schema.properties === undefined ? {} : jsonObject.parse(schema.properties)
    if (strict && (schema.additionalProperties !== false || !Array.isArray(schema.required) ||
        new Set(schema.required).size !== Object.keys(props).length || schema.required.length !== Object.keys(props).length))
      throw new Error("严格输出要求声明全部必填属性并禁止额外属性")
    for (const child of Object.values(props)) checkSchema(child, strict)
    if (schema.required !== undefined && (!Array.isArray(schema.required) ||
        schema.required.some(key => typeof key !== "string" || !Object.hasOwn(props, key)))) {
      throw new Error("此 required 定义需要宿主提供校验器")
    }
    if (schema.additionalProperties !== undefined) checkSchema(schema.additionalProperties, false)
  }
  if (type === "array") {
    if (schema.items !== undefined) checkSchema(schema.items, strict)
    else if (strict || "minItems" in schema || "maxItems" in schema) throw new Error("此数组长度约束需要宿主提供校验器")
  }
}

export function compileJsonSchema(schema: Record<string, unknown>, strict = false) {
  checkSchema(schema, strict)
  return z.fromJSONSchema(schema)
}
