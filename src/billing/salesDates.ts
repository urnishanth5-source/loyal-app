const dayMs = 86_400_000
const localDay = (date: Date) => {
  const utc = new Date(0)
  return utc.setUTCFullYear(date.getFullYear(), date.getMonth(), date.getDate()) / dayMs
}
const dateLabel = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", year: "numeric" })
const chartLabel = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short" })

export function salesDateWindow(from: string, through: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(through) || from > through) return null
  const start = new Date(`${from}T00:00:00`)
  const last = new Date(`${through}T00:00:00`)
  const matchesInput = (date: Date, value: string) => {
    const [year, month, day] = value.split("-").map(Number)
    return date.getFullYear() === year && date.getMonth() + 1 === month && date.getDate() === day
  }
  if (!matchesInput(start, from) || !matchesInput(last, through)) return null
  const end = new Date(last)
  end.setDate(end.getDate() + 1)
  return { start, end, label: from === through ? dateLabel.format(start) : `${dateLabel.format(start)} – ${dateLabel.format(last)}` }
}

export function createCustomSalesBuckets({ start, end }: NonNullable<ReturnType<typeof salesDateWindow>>) {
  const first = localDay(start)
  const days = localDay(end) - first
  const step = Math.ceil(days / 8)
  return Array.from({ length: Math.ceil(days / step) }, (_, index) => {
    const offset = index * step
    const date = new Date(start)
    date.setDate(date.getDate() + offset)
    return {
      key: String(first + offset),
      label: chartLabel.format(date),
      matches: (candidate: Date) => localDay(candidate) >= first + offset && localDay(candidate) < first + Math.min(days, offset + step),
      totalPaise: 0,
    }
  })
}
