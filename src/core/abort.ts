// Node and browsers both support timers up to a signed 32-bit millisecond delay.
export const maxTimerMs = 2_147_483_647

/** Stop waiting even when an injected host callback ignores its signal. */
export async function waitWithSignal<T>(signal: AbortSignal, start: () => T | PromiseLike<T>): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const cancellation = new Promise<never>((_, reject) => { abort = () => reject(signal.reason) })
  signal.addEventListener("abort", abort, { once: true })
  try {
    const work = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return start()
    })
    return await Promise.race([work, cancellation])
  } finally {
    signal.removeEventListener("abort", abort)
  }
}
