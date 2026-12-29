import { useEffect, useState, type FormEvent } from "react"

type Request = <T>(path: string, options?: RequestInit) => Promise<T>
type Ticket = { id: string; kind: "custom" | "support"; subject: string; message: string; reply: string; status: "open" | "resolved"; created_at: string }
type OwnerInbox = { requests: Ticket[]; limit: number; used: number; custom: boolean }
type AdminInbox = { requests: Ticket[]; more: boolean }
const action = "inline-flex min-h-11 items-center rounded-lg bg-[#622392] px-4 py-2 text-sm font-bold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#622392] disabled:opacity-60"
const field = "min-h-11 w-full rounded-lg border border-[#977fa6] bg-white px-3 py-2 text-sm text-[#2c104f] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#622392]"
const date = (value: string) => new Date(value).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium" })
const errorText = (error: unknown) => error instanceof Error ? error.message : "Unable to update support requests."

export default function BusinessSupport({ businessId, request, admin = false, onStatusChanged }: {
  businessId: number; request: Request; admin?: boolean; onStatusChanged?: (openDelta: number) => void
}) {
  const [ownerInbox, setOwnerInbox] = useState<OwnerInbox | null>(null)
  const [adminInbox, setAdminInbox] = useState<AdminInbox | null>(null)
  const [kind, setKind] = useState("support")
  const [filter, setFilter] = useState<"open" | "resolved">("open")
  const [page, setPage] = useState(0)
  const [refresh, setRefresh] = useState(0)
  const [message, setMessage] = useState("")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const base = admin ? `/admin/businesses/${businessId}/support-requests` : `/business/${businessId}/support-requests`
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    const options = { signal: controller.signal }
    const result = admin
      ? request<AdminInbox>(`${base}?status=${filter}&page=${page}`, options).then((inbox) => {
        if (!controller.signal.aborted) setAdminInbox(inbox)
      })
      : request<OwnerInbox>(base, options).then((inbox) => {
        if (!controller.signal.aborted) {
          setOwnerInbox(inbox)
          setKind((value) => inbox.custom && (inbox.used >= inbox.limit || value === "custom") ? "custom" : "support")
        }
      })
    result.catch((error) => {
      if (!controller.signal.aborted) { setMessage(errorText(error)); setAdminInbox(null); setOwnerInbox(null) }
    }).finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [request, admin, base, filter, page, refresh])

  const submit = async (event: FormEvent<HTMLFormElement>, ticket?: Ticket) => {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    setSaving(true)
    setMessage("")
    try {
      await request(ticket ? `${base}/${ticket.id}` : base, {
        method: ticket ? "PUT" : "POST",
        body: JSON.stringify(ticket
          ? { status: data.get("status"), reply: data.get("reply") }
          : { kind, subject: data.get("subject"), message: data.get("message") }),
      })
      if (!ticket) form.reset()
      else if (data.get("status") !== ticket.status) onStatusChanged?.(data.get("status") === "open" ? 1 : -1)
      setMessage(ticket ? "Request updated." : "Request sent. Replies will appear here.")
      setRefresh((value) => value + 1)
    } catch (error) {
      setMessage(errorText(error))
      if (!ticket) setRefresh((value) => value + 1)
    } finally { setSaving(false) }
  }
  const tickets = admin ? adminInbox?.requests : ownerInbox?.requests
  const remaining = ownerInbox ? Math.max(0, ownerInbox.limit - ownerInbox.used) : 0
  return (
    <section className="mt-4 grid gap-3 rounded-2xl border border-[#dacbe4] bg-[#faf6fc] p-4 text-sm text-[#2c104f]" aria-label={admin ? "Support inbox" : "Business support requests"}>
      <h3 className="text-lg font-extrabold">{admin ? "Support inbox" : "Support requests"}</h3>
      {admin && <div className="flex flex-wrap items-center gap-2">
        {(["open", "resolved"] as const).map((status) => <button key={status} type="button" aria-pressed={filter === status}
          className={filter === status ? action : `${field} w-auto!`}
          onClick={() => { setFilter(status); setPage(0); setAdminInbox(null); setMessage("") }}>{status === "open" ? "Open" : "Resolved"}</button>)}
      </div>}
      {ownerInbox && <p>{ownerInbox.limit > 0 ? `${remaining} of ${ownerInbox.limit} free support requests available this month (India time).` : "No monthly support requests are available with your current access."}</p>}
      {ownerInbox && (remaining > 0 || ownerInbox.custom) && <form className="grid gap-3" onSubmit={submit}>
        <label className="grid gap-1 font-semibold">Request type
          <select className={field} value={kind} onChange={(event) => setKind(event.target.value)}>
            {remaining > 0 && <option value="support">Customer support</option>}
            {ownerInbox.custom && <option value="custom">Free custom feature request</option>}
          </select>
        </label>
        <label className="grid gap-1 font-semibold">Subject<input className={field} name="subject" required maxLength={120} /></label>
        <label className="grid gap-1 font-semibold">Message<textarea className={field} name="message" required maxLength={3000} rows={3} /></label>
        <button type="submit" className={`${action} justify-self-start`} disabled={saving || loading}>{saving ? "Sending…" : "Send request"}</button>
      </form>}
      <div role="status">{loading ? "Loading requests…" : message}</div>
      {!loading && tickets?.length === 0 && <p>No {admin ? `${filter} ` : ""}requests yet.</p>}
      {tickets?.map((ticket) => <div key={`${ticket.id}-${ticket.status}-${ticket.reply}`} className="grid gap-2 rounded-xl border border-[#dacbe4] bg-white p-3">
        <strong className="break-words">{ticket.subject}</strong>
        <span>{ticket.kind === "custom" ? "Custom feature" : "Customer support"} · {ticket.status === "open" ? "Open" : "Resolved"} · {date(ticket.created_at)}</span>
        <p className="whitespace-pre-wrap break-words">{ticket.message}</p>
        {admin ? <form className="grid gap-2" onSubmit={(event) => void submit(event, ticket)}>
          <label className="grid gap-1 font-semibold">Reply<textarea className={field} name="reply" defaultValue={ticket.reply} rows={2} maxLength={3000} /></label>
          <label className="grid gap-1 font-semibold">Status<select className={field} name="status" defaultValue={ticket.status}>
            <option value="open">Open</option><option value="resolved">Resolved</option>
          </select></label>
          <button className={`${action} justify-self-start`} disabled={saving || loading} type="submit">Save response</button>
        </form> : ticket.reply && <p className="whitespace-pre-wrap break-words"><b>Perklyn:</b> {ticket.reply}</p>}
      </div>)}
      {admin && (page > 0 || adminInbox?.more) && <div className="flex flex-wrap items-center gap-2">
        <button className={action} type="button" disabled={loading || page < 1} onClick={() => setPage(page - 1)}>Previous</button>
        <span>Page {page + 1}</span>
        <button className={action} type="button" disabled={loading || !adminInbox?.more} onClick={() => setPage(page + 1)}>Next</button>
      </div>}
      {!loading && <button type="button" className={`${action} justify-self-start`} onClick={() => setRefresh((value) => value + 1)}>Refresh requests</button>}
    </section>
  )
}
