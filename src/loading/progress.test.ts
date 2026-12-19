import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { afterMinimum, estimatedProgress, SIGN_IN_MINIMUM_MS } from "./progress"

describe("Perklyn loading", () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it("keeps the estimated counter below completion", () => {
    expect(estimatedProgress(0)).toBe(0)
    expect(estimatedProgress(1000)).toBeGreaterThan(60)
    expect(estimatedProgress(4000)).toBeGreaterThan(estimatedProgress(1000))
    expect(estimatedProgress(900_000)).toBe(95)
  })

  it.each(["customer", "business", "admin"])("holds a fast %s sign-in for five seconds on success or failure", async () => {
    const signal = new AbortController().signal
    const success = vi.fn()
    const failure = vi.fn()
    const error = new Error("Invalid credentials")
    const done = afterMinimum(Promise.resolve("dashboard"), SIGN_IN_MINIMUM_MS, signal).then(success)
    const rejected = afterMinimum(Promise.reject(error), SIGN_IN_MINIMUM_MS, signal).catch(failure)
    await vi.advanceTimersByTimeAsync(4999)
    expect(success).not.toHaveBeenCalled()
    expect(failure).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all([done, rejected])
    expect(success).toHaveBeenCalledWith("dashboard")
    expect(failure).toHaveBeenCalledWith(error)
  })

  it("waits beyond five seconds if account hydration hasn't finished", async () => {
    const completed = vi.fn()
    let hydrate!: () => void
    const result = afterMinimum(new Promise<void>((resolve) => { hydrate = resolve }), SIGN_IN_MINIMUM_MS, new AbortController().signal)
      .then(completed)
    await vi.advanceTimersByTimeAsync(5000)
    expect(completed).not.toHaveBeenCalled()
    hydrate()
    await result
    expect(completed).toHaveBeenCalledOnce()
  })

  it("does not add a five-second minimum to other foreground loads", async () => {
    const result = afterMinimum(Promise.resolve("ready"), 0, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(0)
    await expect(result).resolves.toBe("ready")
  })

  it("cancels the wait and removes the timer on navigation", async () => {
    const controller = new AbortController()
    const done = afterMinimum(Promise.resolve("dashboard"), SIGN_IN_MINIMUM_MS, controller.signal).catch((error) => error)
    controller.abort()
    expect(await done).toBe(controller.signal.reason)
    expect(vi.getTimerCount()).toBe(0)
  })
})
