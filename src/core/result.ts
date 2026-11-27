export type Result<T> =
  | { ok: true; code: 0; data: T; msg: string; notifyType: "silent" }
  | { ok: false; code: number; data: null; msg: string; notifyType: "toast" | "alert" }

export const success = <T>(data: T): Result<T> =>
  ({ ok: true, code: 0, data, msg: "", notifyType: "silent" })
export const failure = (msg: string, code = 1): Result<never> =>
  ({ ok: false, code: Number.isFinite(code) && code !== 0 ? code : 1, data: null, msg, notifyType: "toast" })
export const describe = (error: unknown) => error instanceof Error ? error.message : String(error)
