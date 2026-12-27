import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import { apiRequest } from "./supabase"
import { InlineLoading } from "./loading/PerklynLoading"

type DeliveryStatus = "pending" | "sent" | "cancelled"
type DeliveryOutcome = { id: string; status: DeliveryStatus; resolved_at: string | null }
export type DeliverySummary = DeliveryOutcome & { reward_title: string; points: number; created_at: string }
export const deliveryStatusLabel = (status: DeliveryStatus) =>
  status === "sent" ? "Sent" : status === "cancelled" ? "Cancelled · Points returned" : "Pending"
export type DeliveryReceipt = { id: string; title: string; balance: number | null; points: number; createdAt: string }
type DeliveryRequest = DeliverySummary & {
  recipient_name: string
  phone: string
  address: string
  notes: string
  viewed_at: string | null
}

const primary = "inline-flex min-h-11 items-center justify-center rounded-xl bg-[#512779] px-4 py-2 text-sm font-bold text-white hover:bg-[#3e1b62] disabled:cursor-not-allowed disabled:bg-[#655b6d] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]"
const secondary = "inline-flex min-h-11 items-center justify-center rounded-xl border border-[#cfbbdf] px-4 py-2 text-sm font-bold text-[#512779] hover:bg-[#f1e7f8] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]"
const input = "w-full rounded-xl border border-[#a990bb] bg-white px-3 py-2 text-base font-normal text-[#301947] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]"
const time = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
type DeliveryAction = "refund" | "send"

function DeliveryRequestCard({ businessId, request, onResolved, requestApi, worker }: {
  businessId: number; request: DeliveryRequest; onResolved: (outcome: DeliveryOutcome) => void
  requestApi: typeof apiRequest; worker: boolean
}) {
  const [action, setAction] = useState<DeliveryAction | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [feedback, setFeedback] = useState("")
  const pending = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const keepOrder = useRef<HTMLButtonElement>(null)
  const points = request.points.toLocaleString()
  const status = request.status ?? "pending"
  useEffect(() => {
    if (action) keepOrder.current?.focus()
  }, [action])

  const resolve = async () => {
    if (!action || pending.current || status !== "pending") return
    pending.current = true
    setBusy(true)
    setError("")
    try {
      const result = await requestApi<{ request: DeliveryOutcome }>(`/business/${businessId}/reward-deliveries/${request.id}/resolve`, {
        method: "POST", body: JSON.stringify({ action }), signal: AbortSignal.timeout(20_000),
      })
      onResolved(result.request)
      setAction(null)
      setFeedback(result.request.status === "sent" ? "Order marked as sent. Customer notified." : `Reward cancelled. ${points} points returned and customer notified.`)
      heading.current?.focus()
    } catch (err) {
      const state = (err as { body?: { request?: DeliveryOutcome } })?.body?.request
      if (state?.id === request.id && (state.status === "sent" || state.status === "cancelled")) {
        onResolved(state)
        setAction(null)
        heading.current?.focus()
      }
      setError(err instanceof Error ? err.message : "We couldn’t confirm this action. Retry the same action to check the result.")
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  return (
    <article className="rounded-2xl border border-[#e5d6ee] bg-white p-4 [overflow-wrap:anywhere]">
      <h3 ref={heading} tabIndex={-1} className="rounded font-extrabold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]">{request.reward_title}</h3>
      <p className="mt-1 text-sm text-[#594369]">{points} points · {time.format(new Date(request.created_at))}</p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <span className={`rounded-full px-3 py-1 text-xs font-bold ${status === "sent" ? "bg-[#e1f4e9] text-[#174d35]" : status === "cancelled" ? "bg-[#fce9ee] text-[#81203c]" : "bg-[#f1e7f8] text-[#512779]"}`}>
          {deliveryStatusLabel(status)}
        </span>
        {request.resolved_at && <time className="text-sm text-[#594369]" dateTime={request.resolved_at}>{time.format(new Date(request.resolved_at))}</time>}
      </div>
      <dl className="mt-3 space-y-2 text-sm">
        <div><dt className="font-bold">Recipient</dt><dd>{request.recipient_name}</dd></div>
        <div><dt className="font-bold">Phone</dt><dd>{request.phone}</dd></div>
        <div><dt className="font-bold">Address</dt><dd className="whitespace-pre-line">{request.address}</dd></div>
        {request.notes && <div><dt className="font-bold">Notes</dt><dd className="whitespace-pre-line">{request.notes}</dd></div>}
      </dl>
      {status === "pending" && (action ? (
        <div className="mt-4 rounded-xl border border-[#e5d6ee] bg-[#fcf8ff] p-3" aria-busy={busy}>
          <p className="text-sm font-semibold">{action === "refund"
            ? `Cancel this reward and return ${points} points to ${request.recipient_name}?`
            : "Mark this order as sent? The customer will be notified and you won’t be able to return points from this screen."}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" ref={keepOrder} className={secondary} disabled={busy} onClick={() => { setAction(null); setError(""); heading.current?.focus() }}>
              {action === "refund" ? "Keep order" : "Go back"}
            </button>
            <button type="button" className={primary} disabled={busy} onClick={() => void resolve()}>
              {busy ? <InlineLoading label={action === "refund" ? "Returning points" : "Marking sent"} />
                : action === "refund" ? `Cancel and return ${points} points` : "Confirm order is sent"}
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-4 flex flex-wrap gap-2">
          {!worker && <button type="button" className={secondary} onClick={() => { setError(""); setAction("refund") }}>Add points back to customer</button>}
          <button type="button" className={primary} onClick={() => { setError(""); setAction("send") }}>Order is sent</button>
        </div>
      ))}
      {feedback && <p role="status" className="mt-3 text-sm font-semibold text-[#174d35]">{feedback}</p>}
      {error && <p role="alert" className="mt-3 text-sm text-[#81203c]">{error}</p>}
    </article>
  )
}

function DeliveryIsland({ title, intro, children, onClose, busy = false }: {
  title: string; intro: string; children: ReactNode; onClose: () => void; busy?: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current
    node?.showModal()
    return () => node?.close()
  }, [])
  return (
    <dialog ref={dialog} aria-labelledby="delivery-island-title" aria-describedby="delivery-island-intro"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose() }}
      className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-3xl border border-[#e5d6ee] bg-[#fcf8ff] p-5 text-[#301947] shadow-2xl backdrop:bg-[#210f35]/65 sm:p-6">
      <div className="mx-auto mb-5 h-1.5 w-12 rounded-full bg-[#785494]" aria-hidden="true" />
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id="delivery-island-title" className="text-xl font-extrabold">{title}</h2>
          <p id="delivery-island-intro" className="mt-1 break-words text-sm text-[#594369]">{intro}</p>
        </div>
        <button type="button" aria-label={`Close ${title}`} disabled={busy}
          onClick={onClose} className={`${secondary} shrink-0 !px-3 text-lg`}>×</button>
      </div>
      {children}
    </dialog>
  )
}

export function RewardDeliveryForm({ businessId, reward, name, phone, onClose, onComplete }: {
  businessId: number; reward: { id: number; title: string; points: number }; name: string; phone: string
  onClose: () => void; onComplete: (result: DeliveryReceipt) => void
}) {
  const [requestKey] = useState(() => crypto.randomUUID())
  const [details, setDetails] = useState({ name, phone, address: "", notes: "" })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const submitting = useRef(false)
  const update = (field: keyof typeof details, value: string) => setDetails((prev) => ({ ...prev, [field]: value }))
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setError("")
    try {
      const result = await apiRequest<DeliveryReceipt>("/reward-delivery", {
        method: "POST", body: JSON.stringify({ businessId, rewardId: reward.id, expectedPoints: reward.points, requestKey, ...details }),
      })
      onComplete(result)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to confirm delivery. Please try again.")
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }
  return (
    <DeliveryIsland title="Reward Delivery" intro={`${reward.title} · ${reward.points.toLocaleString()} points`} onClose={onClose} busy={busy}>
      <form onSubmit={submit} className="mt-5 space-y-4">
        <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
          <label className="grid gap-1.5 text-sm font-semibold">Recipient name
            <input required maxLength={120} autoComplete="shipping name" className={input} value={details.name} onChange={(e) => update("name", e.target.value)} />
          </label>
          <label className="grid gap-1.5 text-sm font-semibold">Phone number
            <input required type="tel" maxLength={32} autoComplete="shipping tel" className={input} value={details.phone} onChange={(e) => update("phone", e.target.value)} />
          </label>
          <label className="grid gap-1.5 text-sm font-semibold sm:col-span-2">Delivery address
            <textarea required rows={2} maxLength={500} autoComplete="shipping street-address" className={input} value={details.address} onChange={(e) => update("address", e.target.value)} />
          </label>
          <label className="grid gap-1.5 text-sm font-semibold sm:col-span-2">Delivery notes (optional)
            <textarea rows={2} maxLength={500} className={input} placeholder="Landmark or drop-off instructions" value={details.notes} onChange={(e) => update("notes", e.target.value)} />
          </label>
        </fieldset>
        <p className="text-sm text-[#594369]">Your points are deducted when you confirm. Your delivery details are shared with this business so it can fulfill the request.</p>
        {error && <p role="alert" className="rounded-xl bg-[#fce9ee] p-3 text-sm text-[#81203c]">{error}</p>}
        <button type="submit" className={`${primary} w-full`} disabled={busy}>{busy ? <InlineLoading label="Requesting delivery" /> : "Confirm reward delivery"}</button>
      </form>
    </DeliveryIsland>
  )
}

export function RewardDeliveryInbox({ businessId, onClose, onViewed, requestApi = apiRequest, worker = false }: {
  businessId: number; onClose: () => void; onViewed: () => void
  requestApi?: typeof apiRequest; worker?: boolean
}) {
  const [requests, setRequests] = useState<DeliveryRequest[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [hasMore, setHasMore] = useState(false)
  const [page, setPage] = useState({ offset: 0, retry: 0 })
  const onResolved = (outcome: DeliveryOutcome) => setRequests((items) =>
    items.map((item) => item.id === outcome.id ? { ...item, status: outcome.status, resolved_at: outcome.resolved_at } : item))
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const path = `/business/${businessId}/reward-deliveries`
    const load = async () => {
      try {
        const { requests: next } = await requestApi<{ requests: DeliveryRequest[] }>(`${path}?offset=${page.offset}`, { signal })
        if (signal.aborted) return
        setRequests((prev) => {
          const updated = next.map((item) => prev.find((old) => old.id === item.id && old.resolved_at && !item.resolved_at) ?? item)
          return page.offset === 0 ? updated : [
            ...prev.map((item) => updated.find((row) => row.id === item.id) ?? item),
            ...updated.filter((item) => !prev.some((old) => old.id === item.id)),
          ]
        })
        setHasMore(next.length === 25)
        const ids = next.filter((item) => !item.viewed_at).map((item) => item.id)
        if (ids.length) {
          await requestApi(`${path}/viewed`, { method: "POST", body: JSON.stringify({ ids }), signal })
          if (!signal.aborted) onViewed()
        }
      } catch (err) {
        if (!signal.aborted) setError(err instanceof Error ? err.message : "Unable to load delivery requests.")
      } finally {
        if (!signal.aborted) setLoading(false)
      }
    }
    void load()
    return () => controller.abort()
  }, [businessId, page, onViewed, requestApi])
  const go = (offset: number) => {
    setLoading(true)
    setError("")
    setPage((prev) => ({ offset, retry: prev.retry + 1 }))
  }
  return (
    <DeliveryIsland title="Time to Delivery" intro="Reward delivery requests for this business." onClose={onClose}>
      <div className="mt-5 space-y-3">
        {requests.map((request) => (
          <DeliveryRequestCard key={request.id} request={request} businessId={businessId} onResolved={onResolved} requestApi={requestApi} worker={worker} />
        ))}
        {loading && <p className="text-sm text-[#594369]"><InlineLoading label="Loading delivery requests" /></p>}
        {error && <div className="space-y-2"><p role="alert" className="text-sm text-[#81203c]">{error}</p><button type="button" className={secondary} onClick={() => go(page.offset)}>Retry</button></div>}
        {!loading && !error && requests.length === 0 && <p className="rounded-xl bg-[#f1e7f8] p-4 text-sm text-[#594369]">No delivery requests yet. New requests will appear here when customers choose Reward Delivery.</p>}
        {!loading && !error && hasMore && <button type="button" className={secondary} onClick={() => go(page.offset + 25)}>Load older requests</button>}
      </div>
    </DeliveryIsland>
  )
}
