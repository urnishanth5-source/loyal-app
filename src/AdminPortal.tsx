import { FormEvent, useEffect, useMemo, useRef, useState } from "react"
import { projectId, publicAnonKey } from "../utils/supabase/info"
import { countryCallingCodes } from "./countryCallingCodes"
import { InlineLoading, useForegroundOperation, useLoading, useScreenLoading } from "./loading/PerklynLoading"
import { SIGN_IN_MINIMUM_MS } from "./loading/progress"
import { planFeatures, type PlanFeature, type PlanSettings } from "../supabase/functions/server/subscription_catalog"
import BusinessSupport from "./BusinessSupport"

type AdminBusiness = {
  id: number
  name: string
  category: string
  ownerName: string
  ownerPhone: string
  paused: boolean
  billingEnabled: boolean
  accountsEnabled: boolean
  pausedAt?: string | null
  openSupportRequests?: number | null
  subscription: {
    required: boolean
    effectiveAccess: boolean
    exempt: boolean
    signupMethod: string
    status: string
    tierName?: string
    interval?: string | null
    currentPeriodEnd?: string | null
    graceEndsAt?: string | null
    accessOverride?: string
    entitlements?: string[]
    monthlySupportLimit?: number
  }
}

type AdminCustomer = {
  id: string
  name: string
  phone: string
  email: string
  createdAt?: string | null
  lastLoginAt?: string | null
  authDeletedAt?: string | null
  inactiveDays: number
}

type DodoDiagnostic = {
  connected: boolean
  mode?: "test" | "live"
  webhookConfigured?: boolean
  checkoutEnabled?: boolean
  mappedCount?: number
  unmappedCount?: number
  failedEvents?: { event_id: string; event_type: string; received_at: string }[]
  unfinished?: { id: string; provider_subscription_id: string; checked_at: string }[]
  unresolved?: { id: string; created_at: string }[]
  error?: string
}

const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-3a123995`
const sessionKey = "perklyn-admin-session"

const adminRequest = async <T,>(
  path: string,
  options: RequestInit = {},
): Promise<T> => {
  const token = sessionStorage.getItem(sessionKey)
  const response = await fetch(`${apiBase}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${publicAnonKey}`,
      ...(token ? { "X-Admin-Token": token } : {}),
      ...(options.headers ?? {}),
    },
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    const missingRoute = response.status === 404 && /\/(support-requests|features)(?:[/?]|$)/.test(path)
    throw Object.assign(new Error(body.error ?? (missingRoute
      ? "This endpoint is not available. Deploy the latest Supabase Edge Function and retry."
      : "The admin request failed.")), { status: response.status })
  }
  return body as T
}

const fetchAdminData = async (signal?: AbortSignal) => {
  const timeout = AbortSignal.timeout(20_000)
  const options = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout }
  return Promise.all([
    adminRequest<{ businesses: AdminBusiness[] }>("/admin/businesses", options),
    adminRequest<{ customers: AdminCustomer[] }>("/admin/customers", options),
  ])
}

const panelButton = "min-h-11 rounded-lg bg-[#622392] px-4 py-2 text-sm font-bold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#622392] disabled:opacity-60"
const panelField = "min-h-11 min-w-0 w-full rounded-lg border border-[#977fa6] bg-white px-3 text-sm text-[#2c104f] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#622392]"
const featureEntries = Object.entries(planFeatures) as [PlanFeature, string][]
type BusinessFeatureChange = { feature: PlanFeature; enabled: boolean } | { monthlySupportLimit: number }

function BusinessFeatureMatrix({ business, busy, onSave }: {
  business: AdminBusiness
  busy: boolean
  onSave: (change: BusinessFeatureChange) => void
}) {
  const { subscription } = business
  const manual = !subscription.required
  const allowance = subscription.monthlySupportLimit
  return (
    <section className="mt-5 grid gap-3 rounded-2xl border border-[#dacbe4] bg-[#faf6fc] p-4 text-sm text-[#2c104f]" aria-labelledby="business-features-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="business-features-title" className="text-lg font-extrabold">Feature access</h3>
        <span className="rounded-full bg-[#eee2f5] px-3 py-1 font-semibold">
          {manual ? "Manual settings" : subscription.tierName ? `Automatic · ${subscription.tierName}` : "Awaiting paid plan"}
        </span>
      </div>
      <p>{manual
        ? "Choose Yes or No to save access for this business. Code accounts keep these settings unless converted to a paid plan."
        : subscription.tierName
          ? "This business follows its subscription plan. To change the plan’s features for all subscribers, go to Admin → Payments."
          : "The selected plan applies when Cashfree confirms payment. The settings shown are the business’s current allowances."}
      </p>
      {(business.paused || !subscription.effectiveAccess) && <p className="font-semibold">Business access is restricted. The settings below do not override that restriction.</p>}
      <table className="w-full table-fixed text-left">
        <thead className="border-b border-[#dacbe4]">
          <tr><th scope="col" className="py-2 pr-2">Feature</th><th scope="col" className="w-28 py-2 text-center">Enabled</th></tr>
        </thead>
        <tbody>
          {featureEntries.map(([feature, label]) => {
            const enabled = subscription.entitlements?.includes(feature) ?? (feature === "billing" ? business.billingEnabled : feature === "accounts" ? business.accountsEnabled : undefined)
            return <tr className="border-b border-[#dacbe4]" key={feature}>
              <th scope="row" id={`business-feature-${feature}`} className="break-words py-2 pr-2 font-semibold">{label}</th>
              <td className="py-1 text-center">
                {manual ? <div className="inline-flex rounded-lg border border-[#ad91be] bg-white p-0.5" role="group" aria-labelledby={`business-feature-${feature}`}>
                  {([true, false] as const).map((value) => <button key={String(value)} type="button"
                    aria-pressed={enabled === value} aria-disabled={busy || enabled === undefined}
                    onClick={() => { if (!busy && enabled !== undefined && enabled !== value) onSave({ feature, enabled: value }) }}
                    className={`min-h-11 min-w-11 rounded-md px-1 text-sm font-bold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#622392] ${busy ? "cursor-wait" : ""} ${enabled === value ? "bg-[#622392] text-white" : "text-[#522070] hover:bg-[#eee2f5]"}`}>
                    {value ? "Yes" : "No"}
                  </button>)}
                </div> : <span className="inline-flex rounded-md bg-[#eee2f5] px-3 py-1.5 font-bold">{enabled === undefined ? "—" : enabled ? "Yes" : "No"}</span>}
              </td>
            </tr>
          })}
        </tbody>
      </table>
      {manual ? <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
        event.preventDefault()
        const next = Number(new FormData(event.currentTarget).get("allowance"))
        if (next !== allowance) onSave({ monthlySupportLimit: next })
      }}>
        <label className="grid flex-1 gap-1 font-semibold">Free support requests per month
          <input key={allowance} name="allowance" className={panelField} type="number" min="0" max="100" step="1" defaultValue={allowance ?? 0} required />
        </label>
        <button className={panelButton} type="submit" disabled={busy}>Save allowance</button>
      </form> : <p><b>Free support requests per month:</b> {allowance ?? "—"}</p>}
    </section>
  )
}

function PlanEditor({ plan, onSaved }: { plan: PlanSettings; onSaved: (plan: PlanSettings) => void }) {
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState("")
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    setSaving(true)
    setFeedback("")
    try {
      const monthly = Math.round(Number(fields.get("monthly")) * 100)
      const annual = Math.round(Number(fields.get("annual")) * 100)
      const { plan: saved } = await adminRequest<{ plan: PlanSettings }>(`/admin/plans/${plan.slug}`, {
        method: "PUT", body: JSON.stringify({ monthly, annual,
          supportLimit: Number(fields.get("supportLimit")), entitlements: fields.getAll("entitlements") }),
      })
      onSaved(saved)
      setFeedback(monthly !== plan.monthly || annual !== plan.annual
        ? "Saved. Link matching INR products to enable checkout at the new prices."
        : "Plan settings saved.")
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Unable to save plan settings.")
    } finally { setSaving(false) }
  }
  return (
    <form className="grid content-start gap-3 rounded-xl border border-[#dacbe4] bg-white p-4" onSubmit={save}>
      <h3 className="text-xl font-extrabold">{plan.name}</h3>
      <div className="grid grid-cols-2 gap-3">
        {(["monthly", "annual"] as const).map((interval) => <label key={interval} className="grid gap-1 font-semibold">
          {interval === "monthly" ? "Monthly (₹)" : "Annual (₹)"}
          <input className={panelField} name={interval} type="number" inputMode="decimal" min="1" max="1000000" step="0.01" required defaultValue={plan[interval] / 100} />
        </label>)}
      </div>
      <label className="grid gap-1 font-semibold">Free support requests per month
        <input className={panelField} name="supportLimit" type="number" min="0" max="100" step="1" required defaultValue={plan.supportLimit} />
      </label>
      <fieldset className="grid gap-1">
        <legend className="font-bold">Included features</legend>
        {featureEntries.map(([key, name]) => <label className="flex min-h-11 items-center gap-2 rounded px-1" key={key}>
          <input type="checkbox" className="size-4 accent-[#622392] focus-visible:outline-2 focus-visible:outline-offset-2" name="entitlements" value={key} defaultChecked={plan.entitlements.includes(key)} />
          <span>{name}</span>
        </label>)}
      </fieldset>
      <button className={`${panelButton} justify-self-start`} type="submit" disabled={saving}>{saving ? "Saving…" : `Save ${plan.name}`}</button>
      {feedback && <p role="status">{feedback}</p>}
    </form>
  )
}

function PlanAdministration({ onSaved }: { onSaved: () => void }) {
  const [plans, setPlans] = useState<PlanSettings[]>([])
  const [message, setMessage] = useState("Loading plan settings…")
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    adminRequest<{ plans: PlanSettings[] }>("/admin/plans", { signal: controller.signal }).then(({ plans }) => {
      if (!controller.signal.aborted) { setPlans(plans); setMessage("") }
    }).catch((error) => {
      if (!controller.signal.aborted) setMessage(error instanceof Error ? error.message : "Unable to load plan settings.")
    })
    return () => controller.abort()
  }, [revision])
  return <section className="my-4 grid gap-3 rounded-2xl bg-[#faf6fc] p-4 text-sm text-[#2c104f] sm:p-6" aria-label="Plan pricing and features">
    <h2 className="text-2xl font-extrabold">Plan pricing and features</h2>
    <p>Cashfree uses the existing published INR rates, including tax. Saving a draft price does not publish it for checkout. Coordinate price changes with billing support so existing subscriptions keep their rates.</p>
    {message && <div role="status">{message}</div>}
    {message && plans.length === 0 && message !== "Loading plan settings…" && <button type="button" className={`${panelButton} justify-self-start`}
      onClick={() => { setMessage("Loading plan settings…"); setRevision(revision + 1) }}>Try again</button>}
    <div className="grid gap-4 md:grid-cols-3">{plans.map((plan) => <PlanEditor key={plan.slug} plan={plan}
      onSaved={(saved) => { setPlans((items) => items.map((item) => item.slug === saved.slug ? saved : item)); onSaved() }} />)}</div>
  </section>
}

export default function AdminPortal() {
  const [phoneCountry, setPhoneCountry] = useState("India")
  const [phone, setPhone] = useState("")
  const [password, setPassword] = useState("")
  const [businesses, setBusinesses] = useState<AdminBusiness[]>([])
  const [customers, setCustomers] = useState<AdminCustomer[]>([])
  const [view, setView] = useState<"businesses" | "customers" | "payments">(
    "businesses",
  )
  const [query, setQuery] = useState("")
  const [onlyOpenSupport, setOnlyOpenSupport] = useState(false)
  const [selectedBusinessId, setSelectedBusinessId] = useState<number | null>(null)
  const businessDialog = useRef<HTMLDialogElement>(null)
  const businessTrigger = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    const dialog = businessDialog.current
    if (selectedBusinessId !== null && dialog && !dialog.open) dialog.showModal()
  }, [selectedBusinessId])
  const [message, setMessage] = useState("")
  const [dodoDiagnostic, setDodoDiagnostic] = useState<DodoDiagnostic | null>(null)
  const [testingDodo, setTestingDodo] = useState(false)
  const [cashfreeStatus, setCashfreeStatus] = useState<{ checkoutEnabled: boolean; pilot?: boolean; review: { merchant_id: string }[] } | null>(null)
  const [checkingCashfree, setCheckingCashfree] = useState(false)
  const [loading, setLoading] = useState(false)
  const [restoring, setRestoring] = useState(() => Boolean(sessionStorage.getItem(sessionKey)))
  const startLoading = useLoading()
  const foreground = useForegroundOperation()
  const refreshing = useRef(false)
  const [authenticated, setAuthenticated] = useState(
    Boolean(sessionStorage.getItem(sessionKey)),
  )
  useScreenLoading(restoring, "Opening Perklyn Admin", 0, authenticated)
  const [updatingId, setUpdatingId] = useState<number | null>(null)
  const [passwordCustomerId, setPasswordCustomerId] = useState<string | null>(
    null,
  )
  const [newCustomerPassword, setNewCustomerPassword] = useState("")
  const [confirmCustomerPassword, setConfirmCustomerPassword] = useState("")
  const [showCustomerPassword, setShowCustomerPassword] = useState(false)
  const [changingPassword, setChangingPassword] = useState(false)
  const [deletingCustomerId, setDeletingCustomerId] = useState<string | null>(
    null,
  )
  const applyAdminData = ([businessResult, customerResult]: Awaited<ReturnType<typeof fetchAdminData>>) => {
    setBusinesses(businessResult.businesses)
    setCustomers(customerResult.customers)
    setAuthenticated(true)
    setMessage("")
  }
  const loadAdminData = async () => {
    if (refreshing.current) return
    refreshing.current = true
    const token = sessionStorage.getItem(sessionKey)
    const finish = startLoading("sync", "Refreshing admin data")
    setLoading(true)
    try {
      const data = await fetchAdminData()
      if (token !== sessionStorage.getItem(sessionKey)) { finish("cancelled"); return }
      applyAdminData(data)
      finish("success")
    } catch (error) {
      finish("failure")
      if (token !== sessionStorage.getItem(sessionKey)) return
      if ((error as { status?: number })?.status === 401) {
        sessionStorage.removeItem(sessionKey)
        setAuthenticated(false)
      }
      setMessage(
        error instanceof Error ? error.message : "Unable to load businesses.",
      )
    } finally {
      refreshing.current = false
      setLoading(false)
    }
  }

  const testDodoConnection = async () => {
    setTestingDodo(true)
    setDodoDiagnostic(null)
    try {
      setDodoDiagnostic(await adminRequest<DodoDiagnostic>("/admin/dodo-status"))
    } catch (error) {
      setDodoDiagnostic({
        connected: false,
        error:
          error instanceof Error
            ? error.message
            : "Unable to test Dodo connection.",
      })
    } finally {
      setTestingDodo(false)
    }
  }

  const checkCashfree = async () => {
    setCheckingCashfree(true)
    setMessage("")
    try {
      setCashfreeStatus(await adminRequest<NonNullable<typeof cashfreeStatus>>("/admin/cashfree-status"))
    } catch (error) {
      setCashfreeStatus(null)
      setMessage(error instanceof Error ? error.message : "Unable to read Cashfree status.")
    } finally {
      setCheckingCashfree(false)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    if (sessionStorage.getItem(sessionKey)) {
      fetchAdminData(controller.signal).then((data) => {
        if (!controller.signal.aborted) applyAdminData(data)
      }, (error) => {
        if (controller.signal.aborted) return
        sessionStorage.removeItem(sessionKey)
        setAuthenticated(false)
        setMessage(error instanceof Error ? error.message : "Unable to load admin data.")
      }).finally(() => { if (!controller.signal.aborted) setRestoring(false) })
    }
    return () => controller.abort()
  }, [])

  const login = async (event: FormEvent) => {
    event.preventDefault()
    if (loading) return
    setLoading(true)
    setMessage("")
    try {
      await foreground.run("Signing in to Perklyn Admin", SIGN_IN_MINIMUM_MS, async (signal) => {
      const country =
        countryCallingCodes.find(
          (option) => option.country === phoneCountry,
        ) ?? countryCallingCodes[0]
      const result = await adminRequest<{ token: string }>("/admin/login", {
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
        body: JSON.stringify({
          phone: `${country.dial} ${phone}`.trim(),
          password,
        }),
      })
      signal.throwIfAborted()
      sessionStorage.setItem(sessionKey, result.token)
      return fetchAdminData(signal)
      }, (data) => {
        setPassword("")
        applyAdminData(data)
      })
    } catch (error) {
      sessionStorage.removeItem(sessionKey)
      setMessage(error instanceof Error ? error.message : "Unable to sign in.")
      setAuthenticated(false)
    } finally {
      setLoading(false)
    }
  }

  const logout = async () => {
    try {
      await adminRequest("/admin/logout", { method: "POST" })
    } catch {
      // The local session still needs to be cleared if the server is offline.
    }
    sessionStorage.removeItem(sessionKey)
    setAuthenticated(false)
    setBusinesses([])
    setCustomers([])
    setSelectedBusinessId(null)
    setOnlyOpenSupport(false)
    setPasswordCustomerId(null)
    setNewCustomerPassword("")
    setConfirmCustomerPassword("")
    setShowCustomerPassword(false)
    setDeletingCustomerId(null)
    setPhoneCountry("India")
    setPhone("")
    setPassword("")
    setMessage("")
  }

  const updateBusinessStatus = async (business: AdminBusiness) => {
    const nextPaused = !business.paused
    if (
      !window.confirm(
        `${
          nextPaused ? "Pause" : "Resume"
        } business ID ${business.id} (${business.name})?`,
      )
    )
      return
    setUpdatingId(business.id)
    setMessage("")
    try {
      await adminRequest(`/admin/businesses/${business.id}/status`, {
        method: "PUT",
        body: JSON.stringify({ paused: nextPaused }),
      })
      setBusinesses((items) =>
        items.map((item) =>
          item.id === business.id
            ? {
                ...item,
                paused: nextPaused,
                pausedAt: nextPaused ? new Date().toISOString() : null,
              }
            : item,
        ),
      )
      setMessage(
        `Business ID ${business.id} is now ${
          nextPaused ? "paused" : "active"
        }.`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to change business status.",
      )
    } finally {
      setUpdatingId(null)
    }
  }

  const saveBusinessFeature = async (business: AdminBusiness, change: BusinessFeatureChange) => {
    if (updatingId !== null) return
    setUpdatingId(business.id)
    setMessage("")
    try {
      const { subscription } = await adminRequest<{ subscription: AdminBusiness["subscription"] }>(
        `/admin/businesses/${business.id}/features`, { method: "PUT", body: JSON.stringify(change) },
      )
      setBusinesses((items) => items.map((item) => item.id !== business.id ? item : {
        ...item, subscription, billingEnabled: Boolean(subscription.entitlements?.includes("billing")),
        accountsEnabled: Boolean(subscription.entitlements?.includes("accounts")),
      }))
      setMessage("feature" in change
        ? `${planFeatures[change.feature]}: ${change.enabled ? "Yes" : "No"}. Saved.`
        : "Support allowance saved.")
    } catch (error) {
      if ((error as { status?: number }).status === 409) await loadAdminData()
      setMessage(error instanceof Error ? error.message : "Unable to save business features.")
    } finally {
      setUpdatingId(null)
    }
  }

  const updateSubscriptionRequirement = async (business: AdminBusiness) => {
    const required = !business.subscription.required
    if (
      !window.confirm(
        required
          ? `Require a paid subscription for ${business.name}? A three-day grace period starts immediately.`
          : `Make ${business.name} exempt from subscription payment?`,
      )
    )
      return
    setUpdatingId(business.id)
    try {
      const result = await adminRequest<{
        subscription: AdminBusiness["subscription"]
      }>(`/admin/businesses/${business.id}/subscription-requirement`, {
        method: "PUT",
        body: JSON.stringify({ required }),
      })
      setBusinesses((items) =>
        items.map((item) =>
          item.id === business.id
            ? { ...item, subscription: result.subscription }
            : item,
        ),
      )
      setMessage(
        required
          ? `${business.name} now has three days to select and pay for a plan.`
          : `${business.name} is now subscription exempt.`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to change subscription requirement.",
      )
    } finally {
      setUpdatingId(null)
    }
  }

  const updateSubscriptionOverride = async (
    business: AdminBusiness,
    override: string,
  ) => {
    setUpdatingId(business.id)
    try {
      const result = await adminRequest<{
        subscription: AdminBusiness["subscription"]
      }>(`/admin/businesses/${business.id}/subscription-override`, {
        method: "PUT",
        body: JSON.stringify({ override }),
      })
      setBusinesses((items) =>
        items.map((item) =>
          item.id === business.id
            ? { ...item, subscription: result.subscription }
            : item,
        ),
      )
      setMessage(`Subscription override updated for ${business.name}.`)
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to update subscription override.",
      )
    } finally {
      setUpdatingId(null)
    }
  }

  const changeCustomerPassword = async (event: FormEvent) => {
    event.preventDefault()
    if (!passwordCustomerId) return
    if (newCustomerPassword.length < 10) {
      setMessage("The new password must contain at least 10 characters.")
      return
    }
    if (newCustomerPassword !== confirmCustomerPassword) {
      setMessage("The new password and confirmation do not match.")
      return
    }
    setChangingPassword(true)
    setMessage("")
    try {
      await adminRequest(`/admin/customers/${passwordCustomerId}/password`, {
        method: "PUT",
        body: JSON.stringify({ password: newCustomerPassword }),
      })
      setMessage("The customer password was changed successfully.")
      setPasswordCustomerId(null)
      setNewCustomerPassword("")
      setConfirmCustomerPassword("")
      setShowCustomerPassword(false)
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to change the customer password.",
      )
    } finally {
      setChangingPassword(false)
    }
  }

  const toggleCustomerPasswordForm = (customerId: string) => {
    setMessage("")
    setNewCustomerPassword("")
    setConfirmCustomerPassword("")
    setShowCustomerPassword(false)
    setPasswordCustomerId((current) =>
      current === customerId ? null : customerId,
    )
  }

  const removeCustomerSignIn = async (customer: AdminCustomer) => {
    if (
      !window.confirm(
        `Permanently remove sign-in access for ${customer.name}? Their profile, points, memberships, and activity data will remain stored, but they will no longer be able to sign in with this account.`,
      )
    )
      return
    setDeletingCustomerId(customer.id)
    setMessage("")
    try {
      const result = await adminRequest<{ authDeletedAt: string }>(
        `/admin/customers/${customer.id}/sign-in`,
        { method: "DELETE" },
      )
      setCustomers((items) =>
        items.map((item) =>
          item.id === customer.id
            ? { ...item, authDeletedAt: result.authDeletedAt }
            : item,
        ),
      )
      if (passwordCustomerId === customer.id) setPasswordCustomerId(null)
      setMessage(
        `${customer.name}'s Supabase sign-in account was removed. Their customer data remains archived.`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to remove the customer sign-in.",
      )
    } finally {
      setDeletingCustomerId(null)
    }
  }

  const filteredBusinesses = useMemo(() => {
    const search = query.trim().toLowerCase()
    return businesses.filter((business) =>
      (!onlyOpenSupport || business.id === selectedBusinessId || Boolean(business.openSupportRequests)) &&
      `${business.id} ${business.name} ${business.category} ${business.ownerName} ${business.ownerPhone}`
        .toLowerCase()
        .includes(search),
    )
  }, [businesses, query, onlyOpenSupport, selectedBusinessId])
  const filteredCustomers = useMemo(() => {
    const search = query.trim().toLowerCase()
    if (!search) return customers
    return customers.filter((customer) =>
      `${customer.name} ${customer.phone} ${customer.email}`
        .toLowerCase()
        .includes(search),
    )
  }, [customers, query])

  if (!authenticated) {
    return (
      <main className="admin-login-page admin-oddhours">
        <div className="admin-glass-media" aria-hidden="true">
          <video
            src="/assets/perklyn-glass.mp4"
            poster="/assets/perklyn-glass.webp"
            autoPlay
            loop
            muted
            playsInline
            preload="auto"
          />
        </div>
        <header className="admin-login-nav admin-liquid-glass">
          <a href="/" className="admin-brand">
            <span className="admin-brand-mark">
              <img src="/perklyn-logo.svg" alt="" />
            </span>
            <span>PERKLYN ADMIN</span>
          </a>
          <small>Restricted system</small>
        </header>
        <section className="admin-login-story">
          <div className="admin-kicker">Perklyn control</div>
          <h1>Manage every account with clarity.</h1>
          <p>
            A secure command center for business access, customer accounts, and
            platform operations.
          </p>
        </section>
        <section className="admin-login-card">
          <div className="admin-kicker">Restricted access</div>
          <h1>Administrator sign in</h1>
          <p>
            Manage monthly access for registered business IDs. Admin sessions
            expire automatically after eight hours.
          </p>
          <form onSubmit={login}>
            <label>
              Admin phone
              <div className="admin-phone-field">
                <select
                  aria-label="Admin country calling code"
                  value={phoneCountry}
                  onChange={(event) => setPhoneCountry(event.target.value)}
                >
                  {countryCallingCodes.map((option) => (
                    <option
                      key={`${option.country}-${option.dial}`}
                      value={option.country}
                    >
                      {option.country} ({option.dial})
                    </option>
                  ))}
                </select>
                <span>
                  {countryCallingCodes.find(
                    (option) => option.country === phoneCountry,
                  )?.dial ?? "+91"}
                </span>
                <input
                  required
                  type="tel"
                  inputMode="tel"
                  autoComplete="username"
                  value={phone}
                  onChange={(event) =>
                    setPhone(
                      event.target.value
                        .replace(/[^\d\s()-]/g, "")
                        .slice(0, 20),
                    )
                  }
                  placeholder={
                    phoneCountry === "India"
                      ? "10-digit phone number"
                      : "Phone number"
                  }
                />
              </div>
            </label>
            <label>
              Password
              <input
                required
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="Enter admin password"
              />
            </label>
            {message && <div className="admin-alert">{message}</div>}
            <button disabled={loading} type="submit">
              {loading ? "Signing in…" : "Sign in securely"}
            </button>
          </form>
          <small>Only the configured Perklyn administrator can sign in.</small>
        </section>
      </main>
    )
  }

  const pausedCount = businesses.filter((business) => business.paused).length
  const activeTodayCount = customers.filter(
    (customer) => customer.inactiveDays === 0,
  ).length
  return (
    <main className="admin-page admin-oddhours">
      <div className="admin-glass-media" aria-hidden="true">
        <video
          src="/assets/perklyn-glass.mp4"
          poster="/assets/perklyn-glass.webp"
          autoPlay
          loop
          muted
          playsInline
          preload="auto"
        />
      </div>
      <header className="admin-header admin-liquid-glass">
        <a href="/" className="admin-brand">
          <span className="admin-brand-mark">
            <img src="/perklyn-logo.svg" alt="" />
          </span>
          <span>Perklyn Admin</span>
        </a>
        <div>
          <button onClick={loadAdminData} disabled={loading}>
            {loading ? <InlineLoading label="Refreshing" /> : "Refresh"}
          </button>
          <button className="admin-logout" onClick={logout}>
            Sign out
          </button>
        </div>
      </header>
      <section className="admin-content">
        <nav className="admin-view-tabs" aria-label="Admin sections">
          <button
            className={view === "businesses" ? "active" : ""}
            onClick={() => {
              setView("businesses")
              setQuery("")
            }}
          >
            Business accounts
          </button>
          <button
            className={view === "customers" ? "active" : ""}
            onClick={() => {
              setView("customers")
              setQuery("")
            }}
          >
            Customer accounts
          </button>
          <button
            className={view === "payments" ? "active" : ""}
            onClick={() => {
              setView("payments")
              setQuery("")
            }}
          >
            Payments
          </button>
        </nav>
        <div className="admin-title-row">
          <div>
            <div className="admin-kicker">
              {view === "businesses"
                ? "Business access control"
                : view === "customers"
                  ? "Customer activity"
                  : "Cashfree billing"}
            </div>
            <h1>
              {view === "businesses"
                ? "Monthly subscriptions"
                : view === "customers"
                  ? "Customer accounts"
                  : "Payments"}
            </h1>
            <p>
              {view === "businesses"
                ? "Pause accounts, convert code businesses to paid mode, and manage overrides."
                : view === "customers"
                  ? "Review account age and the number of days since each customer last logged in."
                  : "Review Cashfree checkout availability, payment exceptions, and plan access."}
            </p>
          </div>
          <div className="admin-summary">
            {view === "businesses" ? (
              <>
                <span>
                  <b>{businesses.length}</b>
                  Total businesses
                </span>
                <span>
                  <b>{businesses.length - pausedCount}</b>
                  Active
                </span>
                <span className="paused">
                  <b>{pausedCount}</b>
                  Paused
                </span>
              </>
            ) : view === "customers" ? (
              <>
                <span>
                  <b>{customers.length}</b>
                  Total customers
                </span>
                <span>
                  <b>{activeTodayCount}</b>
                  Logged in today
                </span>
                <span>
                  <b>{customers.length - activeTodayCount}</b>
                  Away 1+ days
                </span>
              </>
            ) : (
              <>
                <span>
                  <b>{dodoDiagnostic?.mappedCount ?? "—"}</b>
                  Linked products
                </span>
              </>
            )}
          </div>
        </div>
        {view !== "payments" && <div className="admin-toolbar flex-wrap">
          <input
            aria-label={view === "businesses" ? "Search businesses" : "Search customers"}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={
              view === "businesses"
                ? "Search by ID, business, owner, or phone"
                : "Search customers by name, phone, or email"
            }
          />
          {view === "businesses" && <button id="admin-open-support-filter" type="button" aria-pressed={onlyOpenSupport}
            className={`${panelButton} ${onlyOpenSupport ? "ring-2 ring-offset-2 ring-[#622392]" : ""}`}
            onClick={() => setOnlyOpenSupport(!onlyOpenSupport)}>
            {onlyOpenSupport ? "Showing open support" : "Has open support"} · {businesses.filter((business) => business.openSupportRequests).length}
          </button>}
          <span>
            {view === "businesses"
              ? filteredBusinesses.length
              : filteredCustomers.length}{" "}
            results
          </span>
        </div>}
        {message && <div className="admin-message">{message}</div>}
        {view === "payments" ? (
          <>
            <section
              className={`admin-payment-diagnostic ${
                dodoDiagnostic
                  ? dodoDiagnostic.connected
                    ? "is-connected"
                    : "is-error"
                  : ""
              }`}
            >
              <div>
                <span>Legacy Dodo audit</span>
                <b>
                  {dodoDiagnostic
                    ? dodoDiagnostic.connected
                      ? "Authentication successful"
                      : "Authentication needs attention"
                    : "Test the credentials loaded by the Edge Function"}
                </b>
                {dodoDiagnostic && (
                  <div role="status" className="grid gap-2">
                    <small>{dodoDiagnostic.mode?.toUpperCase() ?? "Unknown mode"} · New checkout retired · Webhook secret {dodoDiagnostic.webhookConfigured ? "configured" : "missing"}</small>
                    <small>{dodoDiagnostic.error || `${dodoDiagnostic.mappedCount ?? 0} linked products · ${dodoDiagnostic.unmappedCount ?? 0} INR prices missing a product`}</small>
                    {dodoDiagnostic.failedEvents?.map((event) => (
                      <small key={event.event_id}>Webhook awaiting review: {event.event_type} · {event.event_id}</small>
                    ))}
                    {dodoDiagnostic.unfinished?.map((item) => (
                      <small key={item.id}>Paid signup not completed: {item.provider_subscription_id} · Attempt {item.id}</small>
                    ))}
                    {dodoDiagnostic.unresolved?.map((item) => (
                      <small key={item.id}>Checkout creation needs review: {item.id}</small>
                    ))}
                  </div>
                )}
              </div>
              <div className="flex! flex-wrap gap-2!">
                <button type="button" disabled={testingDodo} onClick={testDodoConnection}>
                  {testingDodo ? <InlineLoading label="Checking legacy payments" /> : "Check legacy payments"}
                </button>
              </div>
            </section>
            <section className="admin-payment-diagnostic">
              <div>
                <span>Cashfree production</span>
                <b role="status">{cashfreeStatus ? (cashfreeStatus.checkoutEnabled ? "Public checkout enabled" : cashfreeStatus.pilot ? "Restricted owner pilot" : "New checkout disabled") : "Read the checkout gate and payment exceptions"}</b>
                {cashfreeStatus?.review.map(item => <small key={item.merchant_id}>Needs review: {item.merchant_id}</small>)}
              </div>
              <button type="button" disabled={checkingCashfree} onClick={checkCashfree}>{checkingCashfree ? "Checking…" : "Check Cashfree status"}</button>
            </section>
            <PlanAdministration onSaved={() => setDodoDiagnostic(null)} />
            <a href="/pricing" className="inline-flex min-h-11 items-center rounded px-2 text-sm font-bold text-white underline focus-visible:outline-2">View public pricing</a>
          </>
        ) : view === "businesses" ? (
          <div className="admin-business-list">
            {filteredBusinesses.map((business) => (
              <article
                className={`grid-cols-[minmax(0,1fr)_auto]! md:grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,12rem)]! ${business.paused ? "is-paused" : ""}`}
                key={business.id}
              >
                <div className="admin-business-id">
                  <span>Business ID</span>
                  <button type="button" className="min-h-11 rounded px-2 text-left underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2"
                    aria-haspopup="dialog" aria-label={`Manage ${business.name}, business ID ${business.id}`}
                    onClick={(event) => {
                      businessTrigger.current = event.currentTarget
                      setMessage("")
                      setSelectedBusinessId(business.id)
                    }}><strong>{business.id}</strong></button>
                </div>
                <div className="admin-business-details">
                  <b>{business.name}</b>
                  <span>{business.category || "No category"}</span>
                  <small>
                    {[business.ownerName, business.ownerPhone]
                      .filter(Boolean)
                      .join(" · ") || "Owner details unavailable"}
                  </small>
                  {!!business.openSupportRequests && <span className="mt-1 font-semibold">
                    {business.openSupportRequests} open support {business.openSupportRequests === 1 ? "request" : "requests"}
                  </span>}
                </div>
                <span className="admin-status">
                  {business.paused ? "Paused" : "Active"}
                </span>
                <div className="admin-subscription-status">
                  <b>
                    {business.subscription.exempt
                      ? "Payment exempt"
                      : business.subscription.tierName || "Plan required"}
                  </b>
                  <span>
                    {business.subscription.status}
                    {business.subscription.interval
                      ? ` · ${business.subscription.interval}`
                      : ""}
                  </span>
                  {business.subscription.graceEndsAt && (
                    <small>
                      Grace until{" "}
                      {new Date(
                        business.subscription.graceEndsAt,
                      ).toLocaleString("en-IN")}
                    </small>
                  )}
                </div>
                {selectedBusinessId === business.id && <dialog
                  ref={businessDialog}
                  className="m-auto max-h-[calc(100dvh-2rem)] w-[min(42rem,calc(100%-2rem))] max-w-none overflow-y-auto rounded-2xl border border-[#dacbe4] bg-white p-5 text-[#2c104f] shadow-2xl backdrop:bg-[#1a0a31]/70 sm:p-7"
                  aria-labelledby="admin-business-dialog-title"
                  onClose={() => {
                    setSelectedBusinessId(null)
                    requestAnimationFrame(() => {
                      if (businessTrigger.current?.isConnected) businessTrigger.current.focus()
                      else document.getElementById("admin-open-support-filter")?.focus()
                    })
                  }}>
                  <header className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 break-words">
                      <p className="text-sm font-bold">Business ID {business.id}</p>
                      <h2 id="admin-business-dialog-title" className="text-2xl font-extrabold">{business.name}</h2>
                      <p className="mt-1 text-sm">{business.paused ? "Paused" : "Active"} · {business.subscription.exempt ? "Payment exempt" : business.subscription.tierName || "Plan required"}</p>
                    </div>
                    <button type="button" autoFocus className={panelButton} onClick={() => businessDialog.current?.close()}>Close</button>
                  </header>
                  <div role="status" className="mt-3 text-sm">{message}</div>
                  <section aria-label="Business access settings" className="mt-3 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={panelButton}
                    disabled={updatingId === business.id}
                    onClick={() => updateSubscriptionRequirement(business)}
                  >
                    {business.subscription.required
                      ? "Make payment exempt"
                      : "Require subscription"}
                  </button>
                  {business.subscription.required && (
                    <select
                      aria-label="Subscription access override"
                      className={`${panelField} w-auto! max-w-full`}
                      value={business.subscription.accessOverride ?? "none"}
                      disabled={updatingId === business.id}
                      onChange={(event) =>
                        updateSubscriptionOverride(
                          business,
                          event.target.value,
                        )
                      }
                    >
                      <option value="none">Automatic access</option>
                      <option value="force_active">Force active</option>
                      <option value="force_restricted">Force restricted</option>
                    </select>
                  )}
                <button className={panelButton} type="button" disabled={loading || updatingId === business.id} onClick={loadAdminData}>
                  {loading ? "Refreshing…" : "Refresh access"}
                </button>
                <button
                  className={panelButton}
                  disabled={updatingId === business.id}
                  onClick={() => updateBusinessStatus(business)}
                >
                  {updatingId === business.id
                    ? "Updating…"
                    : business.paused
                      ? "Resume"
                      : "Pause"}
                </button>
                  </section>
                  <BusinessFeatureMatrix business={business} busy={updatingId === business.id || loading}
                    onSave={(change) => void saveBusinessFeature(business, change)} />
                  <BusinessSupport businessId={business.id} request={adminRequest} admin onStatusChanged={(delta) =>
                    setBusinesses((items) => items.map((item) => item.id === business.id && item.openSupportRequests != null
                      ? { ...item, openSupportRequests: Math.max(0, item.openSupportRequests + delta) } : item))} />
                </dialog>}
              </article>
            ))}
            {!loading && filteredBusinesses.length === 0 && (
              <div className="admin-empty">No matching business IDs found.</div>
            )}
          </div>
        ) : (
          <div className="admin-customer-list">
            {filteredCustomers.map((customer) => (
              <article
                className={customer.authDeletedAt ? "is-archived" : ""}
                key={customer.id}
              >
                <div className="admin-customer-avatar">
                  {customer.name.charAt(0).toUpperCase() || "C"}
                </div>
                <div className="admin-business-details">
                  <b>{customer.name}</b>
                  <span>
                    {[customer.phone, customer.email]
                      .filter(Boolean)
                      .join(" · ") || "Contact details unavailable"}
                  </span>
                  <small>
                    Created{" "}
                    {customer.createdAt
                      ? new Date(customer.createdAt).toLocaleDateString("en-IN")
                      : "date unavailable"}
                    {" · "}
                    {customer.lastLoginAt
                      ? `Last login ${new Date(customer.lastLoginAt).toLocaleString("en-IN")}`
                      : "No tracked login yet"}
                  </small>
                  <small className="admin-customer-id">
                    Customer ID: {customer.id}
                  </small>
                  <span
                    className={`admin-auth-status ${
                      customer.authDeletedAt ? "is-archived" : ""
                    }`}
                  >
                    {customer.authDeletedAt
                      ? `Sign-in removed ${new Date(customer.authDeletedAt).toLocaleDateString("en-IN")}`
                      : "Supabase sign-in active"}
                  </span>
                </div>
                <div
                  className={`admin-inactive-days ${
                    customer.inactiveDays === 0 ? "is-current" : ""
                  }`}
                >
                  <b>{customer.inactiveDays}</b>
                  <span>
                    {customer.inactiveDays === 1 ? "day" : "days"} since login
                  </span>
                </div>
                <div className="admin-customer-actions">
                  {customer.authDeletedAt ? (
                    <span>Customer data archived</span>
                  ) : (
                    <>
                      <button
                        className="admin-password-button"
                        type="button"
                        onClick={() => toggleCustomerPasswordForm(customer.id)}
                      >
                        {passwordCustomerId === customer.id
                          ? "Cancel"
                          : "Change password"}
                      </button>
                      <button
                        className="admin-remove-signin-button"
                        disabled={deletingCustomerId === customer.id}
                        type="button"
                        onClick={() => removeCustomerSignIn(customer)}
                      >
                        {deletingCustomerId === customer.id
                          ? "Removing…"
                          : "Remove sign-in"}
                      </button>
                    </>
                  )}
                </div>
                {!customer.authDeletedAt &&
                  passwordCustomerId === customer.id && (
                  <form
                    className="admin-password-form"
                    onSubmit={changeCustomerPassword}
                  >
                    <div>
                      <b>Set a new customer password</b>
                      <span>
                        Current passwords are securely hashed and cannot be
                        displayed.
                      </span>
                    </div>
                    <label>
                      New password
                      <input
                        required
                        minLength={10}
                        maxLength={128}
                        type={showCustomerPassword ? "text" : "password"}
                        autoComplete="new-password"
                        value={newCustomerPassword}
                        onChange={(event) =>
                          setNewCustomerPassword(event.target.value)
                        }
                      />
                    </label>
                    <label>
                      Confirm new password
                      <input
                        required
                        minLength={10}
                        maxLength={128}
                        type={showCustomerPassword ? "text" : "password"}
                        autoComplete="new-password"
                        value={confirmCustomerPassword}
                        onChange={(event) =>
                          setConfirmCustomerPassword(event.target.value)
                        }
                      />
                    </label>
                    <label className="admin-show-password">
                      <input
                        type="checkbox"
                        checked={showCustomerPassword}
                        onChange={(event) =>
                          setShowCustomerPassword(event.target.checked)
                        }
                      />
                      Show the new password
                    </label>
                    <button disabled={changingPassword} type="submit">
                      {changingPassword ? <InlineLoading label="Changing password" /> : "Save new password"}
                    </button>
                  </form>
                  )}
              </article>
            ))}
            {!loading && filteredCustomers.length === 0 && (
              <div className="admin-empty">
                No matching customer accounts found.
              </div>
            )}
          </div>
        )}
      </section>
    </main>
  )
}
