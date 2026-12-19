export const SIGN_IN_MINIMUM_MS = 5000

export const estimatedProgress = (elapsed: number) =>
  Math.min(95, Math.max(0, Math.round(68 * (1 - Math.exp(-elapsed / 380)) + 27 * (1 - Math.exp(-elapsed / 2300)))))

export async function afterMinimum<T>(work: Promise<T>, minimum: number, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signal.reason
  const settled = work.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }))
  let timer: ReturnType<typeof setTimeout>
  let abort: () => void
  try {
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener("abort", abort, { once: true })
    })
    const delay = new Promise<void>((resolve) => { timer = setTimeout(resolve, minimum) })
    const [result] = await Promise.race([Promise.all([settled, delay]), cancelled])
    if (!result.ok) throw result.error
    return result.value
  } finally {
    clearTimeout(timer!)
    signal.removeEventListener("abort", abort!)
  }
}
