import { useEffect, useRef, useState, type FormEvent } from "react"
import { apiRequest, rememberBusinessSignIn } from "./supabase"

export const staffButton = "inline-flex min-h-11 items-center justify-center rounded-xl border border-current px-4 py-2 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-offset-4 disabled:pointer-events-none disabled:opacity-60"
export const staffPrimary = `${staffButton} border-transparent bg-[#512779] text-white`
export const staffInput = "min-h-11 w-full rounded-xl border border-[#957da6] bg-white px-3 py-2 text-base text-[#261934] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]"
export const staffLabel = "grid gap-1.5 text-sm font-semibold"
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "Please try again."

export type WorkerLoginDetails = { businessId: string; username: string; password: string; displayName: string }
export type WorkerSession = {
  business: { id: number; name: string }
  capabilities: ("billing" | "loyalty" | "rfid" | "nfc" | "points")[]
  displayName: string
  username: string
  expiresAt: string
  unreadDeliveries: number
}

export function WorkerLoginForm({ businessId, onBack, onSubmit }: {
  businessId: string; onBack: () => void; onSubmit: (details: WorkerLoginDetails) => Promise<void>
}) {
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [displayName, setDisplayName] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError("")
    try { await onSubmit({ businessId, username, password, displayName }) }
    catch (error) { setError(errorMessage(error)) }
    finally { setPassword(""); setBusy(false) }
  }
  return <form onSubmit={submit} className="grid gap-4">
    <button type="button" className={`${staffButton} w-fit`} disabled={busy} onClick={onBack}>Back to roles</button>
    <h1 className="text-3xl font-extrabold tracking-tight">Worker sign-in</h1>
    <p className="text-sm">Use the Business ID and worker credentials provided privately by your owner.</p>
    <p className="text-sm font-semibold">Business ID: {businessId}</p>
    <label className={staffLabel}>Worker username<input className={staffInput} autoCapitalize="none" autoComplete="username" required maxLength={40} value={username} onChange={(e) => setUsername(e.target.value)} /></label>
    <label className={staffLabel}>Worker password<input className={staffInput} type="password" autoComplete="current-password" required maxLength={128} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
    <label className={staffLabel}>Shift / display name<input className={staffInput} autoComplete="off" required minLength={2} maxLength={60} value={displayName} onChange={(e) => setDisplayName(e.target.value)} /></label>
    <p className="text-sm">This self-reported name appears in the owner’s Worker History.</p>
    {error && <p role="alert" className="text-sm font-semibold text-[#86203b]">{error}</p>}
    <button disabled={busy} className={staffPrimary}>{busy ? "Signing in…" : "Start shift"}</button>
  </form>
}

type Access = { username: string; enabled: boolean; updated_at: string }
export function WorkerAccessSettings({ businessId }: { businessId: number }) {
  const [access, setAccess] = useState<Access | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [message, setMessage] = useState("")
  const path = `/business/${businessId}/worker-access`
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setLoaded(false)
    setError("")
    apiRequest<{ access: Access | null }>(path, { signal: controller.signal }).then(({ access }) => {
      if (controller.signal.aborted) return
      if (access?.enabled) rememberBusinessSignIn(businessId)
      setAccess(access); setUsername(access?.username ?? ""); setLoaded(true)
    }).catch((e) => { if (!controller.signal.aborted) setError(errorMessage(e)) })
    return () => controller.abort()
  }, [path, attempt])
  const update = async (action: "save" | "disable" | "revoke") => {
    if (action !== "save" && !window.confirm(action === "disable" ? "Disable worker sign-in and end all shifts?" : "End all active worker sessions? Workers can sign in again.")) return
    setBusy(true); setMessage(""); setError("")
    try {
      await apiRequest(path, { method: "PUT", body: JSON.stringify(action === "save" ? { username, password } : { action }) })
      if (action === "save") rememberBusinessSignIn(businessId)
      setPassword(""); setShow(false); setAttempt((n) => n + 1)
      setMessage(action === "save" ? "Worker credentials saved. Any previous sessions have ended." : action === "disable" ? "Worker access disabled." : "Active worker sessions revoked.")
    } catch (e) { setError(errorMessage(e)) }
    finally { setBusy(false) }
  }
  return <section className="billing-panel mb-4 grid gap-3" aria-labelledby="worker-access-title">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 id="worker-access-title" className="text-lg font-extrabold">Worker access</h2>
      <strong className="text-sm">Business ID: {businessId}</strong>
    </div>
    <p className="text-sm">Share these credentials privately. Saving new credentials ends existing worker sessions. Saved passwords can’t be viewed.</p>
    {loaded ? <>
      <p className="text-sm font-semibold">{access?.enabled ? `Enabled · ${access.username}` : "Disabled"}</p>
      {access?.enabled && <button type="button" className={`${staffButton} w-fit`} onClick={async () => {
        setError("")
        try {
          await navigator.clipboard.writeText(new URL(`/?businessId=${businessId}`, window.location.origin).href)
          setMessage("Business sign-in link copied. Share credentials separately and privately.")
        } catch { setError("Couldn’t copy the link. Share the Business ID instead.") }
      }}>Copy worker sign-in link</button>}
      <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void update("save") }}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={staffLabel}>Worker username<input className={staffInput} required minLength={3} maxLength={40} pattern="[a-zA-Z0-9][a-zA-Z0-9._\\-]{2,39}" value={username} onChange={(e) => setUsername(e.target.value)} /></label>
          <label className={staffLabel}>New worker password<input className={staffInput} required minLength={12} maxLength={128} autoComplete="new-password" type={show ? "text" : "password"} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={staffButton} aria-pressed={show} onClick={() => setShow(!show)}>{show ? "Hide typed password" : "Show typed password"}</button>
          <button disabled={busy} className={staffPrimary}>{access?.enabled ? "Save and rotate credentials" : "Enable worker access"}</button>
          {access?.enabled && <>
            <button disabled={busy} type="button" className={staffButton} onClick={() => void update("revoke")}>Revoke sessions</button>
            <button disabled={busy} type="button" className={staffButton} onClick={() => void update("disable")}>Disable access</button>
          </>}
        </div>
      </form>
    </> : error ? <button className={`${staffButton} w-fit`} onClick={() => setAttempt((n) => n + 1)}>Retry</button> : <p role="status" className="text-sm">Loading worker access…</p>}
    {error && <p role="alert" className="text-sm font-semibold text-[#86203b]">{error}</p>}
    {message && <p role="status" className="text-sm font-semibold">{message}</p>}
  </section>
}

type HistoryEntry = {
  id: number; session_id: string; username: string; display_name: string
  action: string; outcome: string; details: Record<string, string | number>; created_at: string
}
const categories = [["billing", "Billing"], ["invoice", "Invoices and returns"], ["customer", "Customers"], ["loyalty", "Loyalty"], ["delivery", "Delivery"], ["rfid", "RFID"], ["nfc", "NFC"], ["session", "Sessions"], ["operation", "Denied actions"], ["catalog", "Catalog"], ["report", "Reports"]]
const blankFilters = { category: "", session: "", from: "", to: "" }
const humanize = (text: string) => text.replace(/[._]/g, " ")
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" })
export function WorkerHistory({ business, onClose }: {
  business: { id: number; name: string }; onClose: () => void
}) {
  const [draft, setDraft] = useState(blankFilters)
  const [filters, setFilters] = useState(blankFilters)
  const [offset, setOffset] = useState(0)
  const [rows, setRows] = useState<HistoryEntry[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [status, setStatus] = useState("Loading activity…")
  const [attempt, setAttempt] = useState(0)
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus() }, [])
  useEffect(() => {
    const controller = new AbortController()
    const params = new URLSearchParams({ offset: String(offset) })
    if (filters.category) params.set("category", filters.category)
    if (filters.session) params.set("session", filters.session)
    if (filters.from) params.set("from", new Date(`${filters.from}T00:00:00`).toISOString())
    if (filters.to) {
      const next = new Date(`${filters.to}T00:00:00`)
      next.setDate(next.getDate() + 1)
      params.set("to", next.toISOString())
    }
    setRows([]); setHasMore(false); setStatus("Loading activity…")
    apiRequest<{ entries: HistoryEntry[]; hasMore: boolean }>(`/business/${business.id}/worker-history?${params}`, { signal: controller.signal })
      .then(({ entries, hasMore }) => {
        if (controller.signal.aborted) return
        setRows(entries); setHasMore(hasMore); setStatus(entries.length ? "" : "No activity matches these filters.")
      })
      .catch((e) => { if (!controller.signal.aborted) setStatus(errorMessage(e)) })
    return () => controller.abort()
  }, [business.id, filters, offset, attempt])
  return <div className="billing-workspace">
    <header className="billing-workspace-header"><button className="billing-back" onClick={onClose}>← Back to business</button>
      <div><h1 ref={heading} tabIndex={-1} className="font-extrabold">Worker History</h1><span>{business.name}</span></div>
    </header>
    <main className="billing-workspace-main mx-auto grid max-w-6xl gap-4">
      <form className="billing-panel grid gap-3" onSubmit={(event) => { event.preventDefault(); setOffset(0); setFilters({ ...draft, session: draft.session.trim() }); }}>
        <p className="text-sm">Shift names are self-reported. Use the worker username and session ID alongside the name when reviewing activity.</p>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className={staffLabel}>From<input type="date" className={staffInput} max={draft.to || undefined} value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} /></label>
          <label className={staffLabel}>Through<input type="date" className={staffInput} min={draft.from || undefined} value={draft.to} onChange={(e) => setDraft({ ...draft, to: e.target.value })} /></label>
          <label className={staffLabel}>Category<select className={staffInput} value={draft.category} onChange={(e) => setDraft({ ...draft, category: e.target.value })}><option value="">All activity</option>{categories.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          <label className={staffLabel}>Session ID<input className={staffInput} pattern="[0-9a-fA-F\\-]{36}" value={draft.session} onChange={(e) => setDraft({ ...draft, session: e.target.value })} placeholder="All sessions" /></label>
        </div>
        <div className="flex flex-wrap gap-2"><button className={staffPrimary}>Apply filters</button><button type="button" className={staffButton} onClick={() => { setDraft(blankFilters); setFilters(blankFilters); setOffset(0); setAttempt((n) => n + 1) }}>Reset and refresh</button></div>
      </form>
      {status && <p role="status" className="billing-panel text-sm">{status}</p>}
      <div className="grid gap-2">{rows.map((row) => <details className="billing-panel min-w-0" key={row.id}>
        <summary className="flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-2 rounded px-1 text-sm focus-visible:outline-2 focus-visible:outline-offset-2">
          <span><strong className="capitalize">{humanize(row.action)}</strong> · {row.outcome}<br />{row.display_name} · @{row.username}</span>
          <time dateTime={row.created_at}>{dateFormat.format(new Date(row.created_at))}</time>
        </summary>
        <dl className="mt-2 grid gap-2 border-t border-current/15 p-2 text-sm sm:grid-cols-2">
          <div className="min-w-0"><dt className="font-semibold">Session</dt><dd className="break-all">{row.session_id}</dd></div>
          {Object.entries(row.details).map(([key, value]) => <div className="min-w-0" key={key}><dt className="font-semibold capitalize">{humanize(key)}</dt><dd className="break-words">{String(value)}</dd></div>)}
        </dl>
        <button className={staffButton} onClick={() => { const next = { ...filters, session: row.session_id }; setDraft(next); setFilters(next); setOffset(0) }}>Filter to this session</button>
      </details>)}</div>
      {(offset > 0 || hasMore) && <nav aria-label="Worker history pages" className="flex flex-wrap items-center justify-between gap-2">
        <button className={staffButton} disabled={!offset} onClick={() => setOffset((n) => Math.max(0, n - 25))}>Previous</button>
        <span className="text-sm">Page {offset / 25 + 1}</span>
        <button className={staffButton} disabled={!hasMore} onClick={() => setOffset((n) => n + 25)}>Next</button>
      </nav>}
    </main>
  </div>
}

export function WorkerPoints({ businessId, request, onClose }: { businessId: number; request: typeof apiRequest; onClose: () => void }) {
  type Customer = { id: number; name: string; phone: string; points: number }
  const [query, setQuery] = useState("")
  const [customers, setCustomers] = useState<Customer[]>([])
  const [customer, setCustomer] = useState<Customer | null>(null)
  const [amount, setAmount] = useState("")
  const [name, setName] = useState("")
  const [phone, setPhone] = useState("")
  const [message, setMessage] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const run = async (event: FormEvent, callback: () => Promise<void>) => {
    event.preventDefault(); setBusy(true); setError(""); setMessage("")
    try { await callback() } catch (e) { setError(errorMessage(e)) } finally { setBusy(false) }
  }
  return <main className="mx-auto grid max-w-2xl gap-4 p-4 sm:p-8">
    <button className={`${staffButton} w-fit`} onClick={onClose}>← Back to worker dashboard</button>
    <h1 className="text-2xl font-extrabold">Add customer points</h1>
    <form className="billing-panel grid gap-3" onSubmit={(event) => void run(event, async () => {
      const { customers } = await request<{ customers: Customer[] }>(`/worker/customers?businessId=${businessId}&query=${encodeURIComponent(query)}`, { headers: { "X-Worker-Activity": "explicit" } })
      setCustomers(customers); setCustomer(null); if (!customers.length) setMessage("No matching customer in this business.")
    })}>
      <label className={staffLabel}>Find a customer<input className={staffInput} minLength={2} required value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name or phone" /></label>
      <button className={staffButton} disabled={busy}>Search customers</button>
      {customers.map((item) => <button key={item.id} type="button" className={staffButton} aria-pressed={customer?.id === item.id} onClick={() => setCustomer(item)}>{item.name} · ending {item.phone.slice(-4)} · {item.points} pts</button>)}
    </form>
    {customer && <form className="billing-panel grid gap-3" onSubmit={(event) => void run(event, async () => {
      const result = await request<{ balance: number }>("/adjust-points", { method: "POST", body: JSON.stringify({ businessId, phone: customer.phone, customerId: customer.id, delta: Number(amount) }) })
      const next = { ...customer, points: result.balance }; setCustomer(next); setCustomers((rows) => rows.map((item) => item.id === next.id ? next : item))
      setMessage(`${amount} points added to ${customer.name}.`); setAmount("")
    })}>
      <p className="text-sm"><strong>{customer.name}</strong> · {customer.points} pts</p>
      <label className={staffLabel}>Points to add<input className={staffInput} type="number" required min={1} max={1000000} step={1} value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
      <button className={staffPrimary} disabled={busy}>Add points</button>
    </form>}
    <details className="billing-panel"><summary className="min-h-11 cursor-pointer rounded text-sm font-semibold focus-visible:outline-2">Add a new customer</summary>
      <form className="grid gap-3" onSubmit={(event) => void run(event, async () => {
        const { customer } = await request<{ customer: Customer }>("/business/customers", { method: "POST", body: JSON.stringify({ businessId, name, phone }) })
        setCustomer(customer); setCustomers([customer]); setName(""); setPhone(""); setMessage("Customer added.")
      })}>
        <label className={staffLabel}>Customer name<input className={staffInput} required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className={staffLabel}>Phone with country code<input className={staffInput} type="tel" required maxLength={24} value={phone} onChange={(e) => setPhone(e.target.value)} /></label>
        <button className={staffButton} disabled={busy}>Add customer</button>
      </form>
    </details>
    {message && <p role="status" className="text-sm font-semibold">{message}</p>}
    {error && <p role="alert" className="text-sm font-semibold text-[#86203b]">{error}</p>}
  </main>
}
