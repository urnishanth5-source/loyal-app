import { describe, expect, it } from "vitest"
import { payLaterUpdateMessage, verifyPayLaterQuote } from "./payLaterCheckout"

describe("Pay Later checkout readiness", () => {
  it("stops before invoice submission when the server returns a quote without Pay Later support", () => {
    expect(() => verifyPayLaterQuote({ quote: { totalPaise: 51340 } }, 51340)).toThrow(payLaterUpdateMessage)
  })

  it("does not submit against a different server total", () => {
    expect(() => verifyPayLaterQuote({ splitPayLaterReady: true, quote: { totalPaise: 51340 } }, 50000)).toThrow(/server calculated/)
  })

  it("accepts a confirmed matching total", () => {
    expect(() => verifyPayLaterQuote({ splitPayLaterReady: true, quote: { totalPaise: 51340 } }, 51340)).not.toThrow()
  })
})
