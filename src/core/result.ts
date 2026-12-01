export type NotifyType = "toast" | "alert" | "silent"

export type Result<T> =
  | { ok: true; code: 0; data: T; msg: string; notifyType: "silent" }
  | { ok: false; code: number; data: null; msg: string; notifyType: "toast" | "alert" }

export const success = <T>(data: T): Result<T> =>
  ({ ok: true, code: 0, data, msg: "", notifyType: "silent" })
/** Soft failure shown as toast by default. Pass `"alert"` for blocking / high-risk errors. */
export const failure = (msg: string, code = 1, notifyType: Exclude<NotifyType, "silent"> = "toast"): Result<never> =>
  ({ ok: false, code: Number.isFinite(code) && code !== 0 ? code : 1, data: null, msg, notifyType })
export const alertFailure = (msg: string, code = 1): Result<never> => failure(msg, code, "alert")
export const describe = (error: unknown) => error instanceof Error ? error.message : String(error)
