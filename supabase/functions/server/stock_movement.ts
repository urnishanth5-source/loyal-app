import { stockBusinessDate } from "./stock_movement_rules.ts"
import type { StockMovementBucket, StockMovementRules } from "./stock_movement_rules.ts"

export type StockMovementEvent = {
  id: string | number
  transaction_id: string
  occurred_at: string
  kind: "balance" | "close" | "purchase" | "return" | "credit"
  quantity: number
  receipt_date: string | null
  source: "manual" | "excel" | null
  invoice_id: string | null
  line_id: string | null
}

type Batch = {
  id: string
  date: string | null
  source: StockMovementEvent["source"]
  starting: number
  remaining: number
}
type Allocation = { batch?: Batch; units: number; returned: number; date: string; line: string | null; order: number }
type Restoration = { allocation?: Allocation; units: number; restored?: Batch }
export type StockMovementBatch = {
  id: string
  date: string
  source: "manual" | "excel" | null
  starting: number
  remaining: number
  sold: number
  fastSold: number
  age: number
  bucket: StockMovementBucket
}

const millis = (quantity: number) => Math.round(quantity * 1000)
const daysBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86400000
const percentDifference = (sold: number, starting: number, percent: number) =>
  BigInt(sold) * 10_000n - BigInt(starting) * BigInt(Math.round(percent * 100))

// Events arrive in journal order for one product. Balance changes are authoritative;
// line events explain which part of a transaction was a sale or a return.
export function replayStockMovement(events: StockMovementEvent[], rules: StockMovementRules, today: string) {
  const batches: Batch[] = []
  const purchases = new Map<string, Allocation[]>()
  const returns = new Map<string, Restoration[]>()
  let debt = 0
  let trackingStart = 0
  let serial = 0
  let saleOrder = 0
  const receive = (units: number, id: string, date: string | null = null, source: Batch["source"] = null) => {
    const absorbed = Math.min(debt, units)
    debt -= absorbed
    const batch: Batch = { id, date, source, starting: units, remaining: units - absorbed }
    batches.push(batch)
    return batch
  }
  const take = (units: number, date: string, line: string | null, preferred?: Batch) => {
    const result: Allocation[] = []
    const consume = (batch: Batch) => {
      const amount = Math.min(batch.remaining, units)
      if (!amount) return
      batch.remaining -= amount
      units -= amount
      result.push({ batch, units: amount, returned: 0, date, line, order: ++saleOrder })
    }
    if (preferred) consume(preferred)
    for (let index = trackingStart; index < batches.length && units > 0; index++) consume(batches[index])
    if (units > 0) {
      debt += units
      result.push({ units, returned: 0, date, line, order: ++saleOrder })
    }
    return result
  }
  const restore = (units: number, eligible: Allocation[]) => {
    const restorations: Restoration[] = []
    const addStock = (amount: number, allocation?: Allocation) => {
      const batch = allocation?.batch
      if (batch) {
        const absorbed = Math.min(debt, amount)
        debt -= absorbed
        batch.remaining += amount - absorbed
      }
      restorations.push({
        units: amount,
        allocation,
        restored: batch ?? receive(amount, `undated-${++serial}`),
      })
    }
    for (let index = eligible.length - 1; index >= 0 && units > 0; index--) {
      const allocation = eligible[index]
      const amount = Math.min(units, allocation.units - allocation.returned)
      if (!amount) continue
      allocation.returned += amount
      units -= amount
      addStock(amount, allocation)
    }
    if (units > 0) addStock(units)
    return restorations
  }
  const close = () => {
    for (const batch of batches) batch.remaining = 0
    trackingStart = batches.length
    debt = 0
    purchases.clear()
    returns.clear()
  }

  for (let start = 0; start < events.length;) {
    let end = start + 1
    while (end < events.length && events[end].transaction_id === events[start].transaction_id) end++
    const transaction = events.slice(start, end)
    start = end
    const date = stockBusinessDate(new Date(transaction[0].occurred_at))
    const balances = transaction.filter(({ kind }) => kind === "balance" || kind === "close")
    const lines = transaction.filter(({ kind }) => kind !== "balance" && kind !== "close")
    if (!lines.length) {
      for (const event of balances) {
        const units = millis(event.quantity)
        if (event.kind === "close") close()
        else if (units > 0) receive(units, String(event.id), event.receipt_date, event.source)
        else if (units < 0) take(-units, date, null)
      }
      continue
    }

    let predicted = 0
    const purchaseLines = new Map<string, StockMovementEvent[]>()
    for (const event of lines) {
      if (event.kind === "purchase" && event.invoice_id) {
        const group = purchaseLines.get(event.invoice_id) ?? []
        group.push(event)
        purchaseLines.set(event.invoice_id, group)
      } else if (event.kind === "return" && event.quantity < 0) {
        const key = event.line_id ?? ""
        let units = -millis(event.quantity)
        predicted -= units
        for (const entry of [...(returns.get(key) ?? [])].reverse()) {
          if (!units) break
          const amount = Math.min(units, entry.units)
          take(amount, date, null, entry.restored)
          if (entry.allocation) entry.allocation.returned -= amount
          units -= amount
        }
        returns.delete(key)
        if (units) take(units, date, null)
      }
    }
    for (const [invoice, group] of purchaseLines) {
      const existing = purchases.get(invoice) ?? []
      const removed = group.filter((event) => event.quantity < 0)
      const added = group.filter((event) => event.quantity > 0)
      const oldCount = removed.reduce((sum, event) => sum - millis(event.quantity), 0)
      const newCount = added.reduce((sum, event) => sum + millis(event.quantity), 0)
      predicted += oldCount - newCount
      if (!removed.length) {
        purchases.set(invoice, [...existing, ...added.flatMap((event) => take(millis(event.quantity), date, event.line_id))])
        continue
      }
      // Invoice edits replace all line IDs. Retain the oldest sale allocations for
      // unchanged units, and give only actual increases the edit date.
      const removedIds = new Set(removed.map(({ line_id }) => line_id))
      const retained = existing.filter(({ line }) => removedIds.has(line))
      if (oldCount > newCount) restore(oldCount - newCount, retained)
      const carry = retained.map((allocation) => ({ ...allocation, units: allocation.units - allocation.returned, returned: 0 }))
      let legacy = Math.max(0, Math.min(oldCount, newCount) - carry.reduce((sum, allocation) => sum + allocation.units, 0))
      const next = existing.filter(({ line }) => !removedIds.has(line))
      let cursor = 0
      for (const line of added) {
        let units = millis(line.quantity)
        while (units && cursor < carry.length) {
          const allocation = carry[cursor]
          const amount = Math.min(units, allocation.units)
          if (amount) next.push({ ...allocation, units: amount, line: line.line_id })
          units -= amount
          allocation.units -= amount
          if (!allocation.units) cursor++
        }
        const unchangedLegacy = Math.min(units, legacy)
        legacy -= unchangedLegacy
        units -= unchangedLegacy
        if (units) next.push(...take(units, date, line.line_id))
      }
      purchases.set(invoice, next)
    }
    for (const event of lines) {
      if (event.quantity <= 0 || (event.kind !== "return" && event.kind !== "credit")) continue
      const units = millis(event.quantity)
      predicted += units
      const eligible = event.kind === "credit"
        ? (purchases.get(event.invoice_id ?? "") ?? []).filter(({ line }) => line === event.line_id)
        : [...purchases.entries()]
            .filter(([invoice]) => invoice !== event.invoice_id)
            .flatMap(([, allocations]) => allocations)
            .sort((a, b) => a.order - b.order)
      const restored = restore(units, eligible)
      if (event.kind === "return" && event.line_id) returns.set(event.line_id, restored)
    }
    const actual = balances.reduce((sum, event) => sum + millis(event.quantity), 0)
    if (actual > predicted) receive(actual - predicted, `undated-${++serial}`)
    else if (actual < predicted) take(predicted - actual, date, null)
  }

  const soldByBatch = new Map<Batch, { sold: number; fast: number }>()
  for (const allocation of [...purchases.values()].flat()) {
    if (!allocation.batch?.date) continue
    const tally = soldByBatch.get(allocation.batch) ?? { sold: 0, fast: 0 }
    const net = allocation.units - allocation.returned
    tally.sold += net
    if (daysBetween(allocation.batch.date, allocation.date) <= rules.fastDays) tally.fast += net
    soldByBatch.set(allocation.batch, tally)
  }
  const classified: StockMovementBatch[] = []
  for (const batch of batches) {
    if (!batch.date) continue
    const age = daysBetween(batch.date, today)
    const { sold, fast } = soldByBatch.get(batch) ?? { sold: 0, fast: 0 }
    const bucket = percentDifference(fast, batch.starting, rules.fastMinimumPercent) >= 0n ? "fast"
      : batch.remaining > 0 && age >= rules.deadDays && sold === 0 ? "dead"
      : batch.remaining > 0 && age >= rules.slowDays &&
        percentDifference(sold, batch.starting, rules.slowMinimumPercent) >= 0n &&
        percentDifference(sold, batch.starting, rules.slowMaximumPercent) <= 0n ? "slow"
      : null
    if (bucket) classified.push({
      id: batch.id, date: batch.date, source: batch.source, age, bucket,
      starting: batch.starting / 1000, remaining: batch.remaining / 1000, sold: sold / 1000, fastSold: fast / 1000,
    })
  }
  const balance = batches.reduce((sum, batch) => sum + batch.remaining, -debt) / 1000
  return { batches: classified, balance }
}
