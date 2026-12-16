import { FormEvent, useEffect, useMemo, useState } from "react"
import { projectId, publicAnonKey } from "../utils/supabase/info"
import { countryCallingCodes } from "./countryCallingCodes"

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
  }
}

type AdminTier = {
  id: string
  name: string
  slug: string
  description: string
  entitlements: string[]
  published: boolean
  archivedAt?: string | null
  draftMonthlyPaise?: number | null
  draftAnnualPaise?: number | null
  listMonthlyPaise?: number | null
  discountPercent?: number
  annualBillingMonths?: number
  prices: {
    id: string
    interval: "monthly" | "annual"
    amountPaise: number
    currency: string
    dodoProductId?: string
  }[]
}

const formatTierPrice = (minorUnits: number, currency = "USD") =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(minorUnits / 100)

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
  if (!response.ok) throw new Error(body.error ?? "The admin request failed.")
  return body as T
}

export default function AdminPortal() {
  const [phoneCountry, setPhoneCountry] = useState("India")
  const [phone, setPhone] = useState("")
  const [password, setPassword] = useState("")
  const [businesses, setBusinesses] = useState<AdminBusiness[]>([])
  const [customers, setCustomers] = useState<AdminCustomer[]>([])
  const [tiers, setTiers] = useState<AdminTier[]>([])
  const [view, setView] = useState<"businesses" | "customers" | "tiers">(
    "businesses",
  )
  const [query, setQuery] = useState("")
  const [message, setMessage] = useState("")
  const [dodoDiagnostic, setDodoDiagnostic] = useState<DodoDiagnostic | null>(null)
  const [testingDodo, setTestingDodo] = useState(false)
  const [productDrafts, setProductDrafts] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(
    Boolean(sessionStorage.getItem(sessionKey)),
  )
  const [authenticated, setAuthenticated] = useState(
    Boolean(sessionStorage.getItem(sessionKey)),
  )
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
  const [tierDraft, setTierDraft] = useState({
    id: "",
    name: "",
    description: "",
    entitlements: ["loyalty"] as string[],
    monthly: "",
    annual: "",
  })

  const loadAdminData = async () => {
    setLoading(true)
    try {
      const [businessResult, customerResult, tierResult] = await Promise.all([
        adminRequest<{ businesses: AdminBusiness[] }>("/admin/businesses"),
        adminRequest<{ customers: AdminCustomer[] }>("/admin/customers"),
        adminRequest<{ tiers: AdminTier[] }>("/admin/subscription-tiers"),
      ])
      setBusinesses(businessResult.businesses)
      setCustomers(customerResult.customers)
      setTiers(tierResult.tiers)
      setAuthenticated(true)
      setMessage("")
    } catch (error) {
      sessionStorage.removeItem(sessionKey)
      setAuthenticated(false)
      setMessage(
        error instanceof Error ? error.message : "Unable to load businesses.",
      )
    } finally {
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

  useEffect(() => {
    if (authenticated) loadAdminData()
  }, [])

  const login = async (event: FormEvent) => {
    event.preventDefault()
    setLoading(true)
    setMessage("")
    try {
      const country =
        countryCallingCodes.find(
          (option) => option.country === phoneCountry,
        ) ?? countryCallingCodes[0]
      const result = await adminRequest<{ token: string }>("/admin/login", {
        method: "POST",
        body: JSON.stringify({
          phone: `${country.dial} ${phone}`.trim(),
          password,
        }),
      })
      sessionStorage.setItem(sessionKey, result.token)
      setPassword("")
      setAuthenticated(true)
      await loadAdminData()
    } catch (error) {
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

  const updateBillingAccess = async (business: AdminBusiness) => {
    const billingEnabled = !business.billingEnabled
    if (
      !window.confirm(
        `${billingEnabled ? "Enable" : "Disable"} billing access for business ID ${business.id} (${business.name})?`,
      )
    )
      return
    setUpdatingId(business.id)
    setMessage("")
    try {
      await adminRequest(
        `/admin/businesses/${business.id}/billing-access`,
        {
          method: "PUT",
          body: JSON.stringify({ billingEnabled }),
        },
      )
      setBusinesses((items) =>
        items.map((item) =>
          item.id === business.id ? { ...item, billingEnabled } : item,
        ),
      )
      setMessage(
        `Billing access for business ID ${business.id} is now ${
          billingEnabled ? "enabled" : "disabled"
        }.`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to change billing access.",
      )
    } finally {
      setUpdatingId(null)
    }
  }

  const updateAccountsAccess = async (business: AdminBusiness) => {
    const accountsEnabled = !business.accountsEnabled
    if (
      !window.confirm(
        `${accountsEnabled ? "Enable" : "Disable"} Accounts access for business ID ${business.id} (${business.name})?`,
      )
    )
      return
    setUpdatingId(business.id)
    setMessage("")
    try {
      await adminRequest(
        `/admin/businesses/${business.id}/accounts-access`,
        {
          method: "PUT",
          body: JSON.stringify({ accountsEnabled }),
        },
      )
      setBusinesses((items) =>
        items.map((item) =>
          item.id === business.id ? { ...item, accountsEnabled } : item,
        ),
      )
      setMessage(
        `Accounts access for business ID ${business.id} is now ${
          accountsEnabled ? "enabled" : "disabled"
        }.`,
      )
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to change Accounts access.",
      )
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

  const resetTierDraft = () =>
    setTierDraft({
      id: "",
      name: "",
      description: "",
      entitlements: ["loyalty"],
      monthly: "",
      annual: "",
    })

  const saveTier = async (event: FormEvent) => {
    event.preventDefault()
    setLoading(true)
    try {
      const path = tierDraft.id
        ? `/admin/subscription-tiers/${tierDraft.id}`
        : "/admin/subscription-tiers"
      await adminRequest(path, {
        method: tierDraft.id ? "PUT" : "POST",
        body: JSON.stringify({
          name: tierDraft.name,
          description: tierDraft.description,
          entitlements: tierDraft.entitlements,
          monthlyPaise: tierDraft.monthly
            ? Math.round(Number(tierDraft.monthly) * 100)
            : null,
          annualPaise: tierDraft.annual
            ? Math.round(Number(tierDraft.annual) * 100)
            : null,
        }),
      })
      resetTierDraft()
      await loadAdminData()
      setMessage("Subscription tier saved as a draft.")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to save tier.",
      )
    } finally {
      setLoading(false)
    }
  }

  const productFor = (tier: AdminTier, interval: "monthly" | "annual") =>
    productDrafts[`${tier.id}:${interval}`] ?? tier.prices.find((price) => price.interval === interval)?.dodoProductId ?? ""

  const publishTier = async (tier: AdminTier) => {
    if (
      !window.confirm(
        `Publish ${tier.name} with the matching Dodo products for this environment?`,
      )
    )
      return
    setLoading(true)
    try {
      await adminRequest(`/admin/subscription-tiers/${tier.id}/publish`, {
        method: "POST",
        body: JSON.stringify({
          monthlyProductId: productFor(tier, "monthly"),
          annualProductId: productFor(tier, "annual"),
        }),
      })
      await loadAdminData()
      setMessage(`${tier.name} is now available during business signup.`)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to publish tier.",
      )
    } finally {
      setLoading(false)
    }
  }

  const editTier = (tier: AdminTier) =>
    setTierDraft({
      id: tier.id,
      name: tier.name,
      description: tier.description,
      entitlements: tier.entitlements,
      monthly: tier.draftMonthlyPaise
        ? String(tier.draftMonthlyPaise / 100)
        : "",
      annual: tier.draftAnnualPaise
        ? String(tier.draftAnnualPaise / 100)
        : "",
    })

  const archiveTier = async (tier: AdminTier) => {
    if (!window.confirm(`Archive ${tier.name} for future signups?`)) return
    setLoading(true)
    try {
      await adminRequest(`/admin/subscription-tiers/${tier.id}/archive`, {
        method: "POST",
      })
      await loadAdminData()
      setMessage(`${tier.name} was archived. Existing subscribers are unchanged.`)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to archive tier.",
      )
    } finally {
      setLoading(false)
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
    if (!search) return businesses
    return businesses.filter((business) =>
      `${business.id} ${business.name} ${business.category} ${business.ownerName} ${business.ownerPhone}`
        .toLowerCase()
        .includes(search),
    )
  }, [businesses, query])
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
            {loading ? "Refreshing…" : "Refresh"}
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
            className={view === "tiers" ? "active" : ""}
            onClick={() => {
              setView("tiers")
              setQuery("")
            }}
          >
            Pricing tiers
          </button>
        </nav>
        <div className="admin-title-row">
          <div>
            <div className="admin-kicker">
              {view === "businesses"
                ? "Business access control"
                : view === "customers"
                  ? "Customer activity"
                  : "Dodo Payments subscriptions"}
            </div>
            <h1>
              {view === "businesses"
                ? "Monthly subscriptions"
                : view === "customers"
                  ? "Customer accounts"
                  : "Pricing tiers"}
            </h1>
            <p>
              {view === "businesses"
                ? "Pause accounts, convert code businesses to paid mode, and manage overrides."
                : view === "customers"
                  ? "Review account age and the number of days since each customer last logged in."
                  : "Connect monthly and annual USD plans to matching Dodo products."}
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
                  <b>{tiers.length}</b>
                  Total tiers
                </span>
                <span>
                  <b>{tiers.filter((tier) => tier.published).length}</b>
                  Published
                </span>
              </>
            )}
          </div>
        </div>
        {view !== "tiers" && <div className="admin-toolbar">
          <input
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={
              view === "businesses"
                ? "Search by ID, business, owner, or phone"
                : "Search customers by name, phone, or email"
            }
          />
          <span>
            {view === "businesses"
              ? filteredBusinesses.length
              : filteredCustomers.length}{" "}
            results
          </span>
        </div>}
        {message && <div className="admin-message">{message}</div>}
        {view === "tiers" ? (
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
                <span>Dodo Payments connection</span>
                <b>
                  {dodoDiagnostic
                    ? dodoDiagnostic.connected
                      ? "Authentication successful"
                      : "Authentication needs attention"
                    : "Test the credentials loaded by the Edge Function"}
                </b>
                {dodoDiagnostic && (
                  <div role="status" className="grid gap-2">
                    <small>{dodoDiagnostic.mode?.toUpperCase() ?? "Unknown mode"} · Checkout {dodoDiagnostic.checkoutEnabled ? "enabled" : "disabled"} · Webhook secret {dodoDiagnostic.webhookConfigured ? "configured" : "missing"}</small>
                    <small>{dodoDiagnostic.error || `${dodoDiagnostic.mappedCount ?? 0} mapped products · ${dodoDiagnostic.unmappedCount ?? 0} published prices missing a mapping`}</small>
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
              <button
                type="button"
                disabled={testingDodo}
                onClick={testDodoConnection}
              >
                {testingDodo ? "Testing…" : "Test connection"}
              </button>
            </section>
            <div className="admin-tier-layout">
            <form className="admin-tier-editor" onSubmit={saveTier}>
              <div>
                <span>{tierDraft.id ? "Edit pricing tier" : "New pricing tier"}</span>
                <b>Plan configuration</b>
              </div>
              <label>
                Tier name
                <input
                  required
                  value={tierDraft.name}
                  onChange={(event) =>
                    setTierDraft({ ...tierDraft, name: event.target.value })
                  }
                  placeholder="e.g. Growth"
                />
              </label>
              <label>
                Description
                <textarea
                  value={tierDraft.description}
                  onChange={(event) =>
                    setTierDraft({
                      ...tierDraft,
                      description: event.target.value,
                    })
                  }
                  placeholder="Who this tier is for"
                />
              </label>
              <fieldset>
                <legend>Included features</legend>
                {[
                  ["loyalty", "Loyalty and customers"],
                  ["billing", "Billing / POS"],
                  ["accounts", "Accounts"],
                  ["nfc", "NFC points"],
                  ["rfid", "RFID cards"],
                  ["broadcast", "Customer broadcasts"],
                ].map(([value, label]) => (
                  <label key={value}>
                    <input
                      type="checkbox"
                      checked={tierDraft.entitlements.includes(value)}
                      onChange={(event) =>
                        setTierDraft({
                          ...tierDraft,
                          entitlements: event.target.checked
                            ? [...tierDraft.entitlements, value]
                            : tierDraft.entitlements.filter(
                                (item) => item !== value,
                              ),
                        })
                      }
                    />
                    {label}
                  </label>
                ))}
              </fieldset>
              <div className="admin-tier-prices">
                <label>
                  Monthly plan price $
                  <input
                    type="number"
                    min=".01"
                    step=".01"
                    value={tierDraft.monthly}
                    onChange={(event) =>
                      setTierDraft({
                        ...tierDraft,
                        monthly: event.target.value,
                      })
                    }
                  />
                </label>
                <label>
                  Annual plan price $
                  <input
                    type="number"
                    min=".01"
                    step=".01"
                    value={tierDraft.annual}
                    onChange={(event) =>
                      setTierDraft({
                        ...tierDraft,
                        annual: event.target.value,
                      })
                    }
                  />
                </label>
              </div>
              <small>
                Use matching recurring USD products from the Dodo Dashboard.
                Dodo shows any applicable tax at checkout. Use a new Dodo product
                for a new price; existing subscribers keep their old price.
              </small>
              <div className="admin-tier-actions">
                <button disabled={loading} type="submit">
                  {tierDraft.id ? "Save new version" : "Save draft"}
                </button>
                {tierDraft.id && (
                  <button type="button" onClick={resetTierDraft}>
                    Cancel edit
                  </button>
                )}
              </div>
            </form>
            <div className="admin-tier-list">
              {tiers.map((tier) => (
                <article key={tier.id}>
                  <div>
                    <span>{tier.published ? "Published" : "Draft"}</span>
                    <b>{tier.name}</b>
                    <small>{tier.description || "No description"}</small>
                  </div>
                  <p>{tier.entitlements.join(" · ")}</p>
                  {Boolean(tier.discountPercent) && (
                    <p className="admin-tier-offer">
                      <strong>{tier.discountPercent}% off</strong>
                      {tier.listMonthlyPaise
                        ? ` ${formatTierPrice(tier.listMonthlyPaise)} monthly list price`
                        : ""}
                      {tier.annualBillingMonths === 10
                        ? " · Annual billing charges 10 months and includes 2 months free"
                        : ""}
                    </p>
                  )}
                  <div className="admin-tier-price-list">
                    {tier.prices.length > 0
                      ? tier.prices.map((price) => (
                          <span key={price.id}>
                            {formatTierPrice(
                              price.amountPaise,
                              price.currency,
                            )}{" "}
                            / {price.interval}
                          </span>
                        ))
                      : "No published prices"}
                  </div>
                  <div className="grid gap-3">
                    {(["monthly", "annual"] as const).map((interval) => (
                      (interval === "monthly" ? tier.draftMonthlyPaise : tier.draftAnnualPaise) ? (
                        <label key={interval} className="grid gap-1 text-sm">
                          {interval === "monthly" ? "Monthly" : "Annual"} Dodo product ID
                          <input className="field min-h-11" value={productFor(tier, interval)} placeholder="pdt_…"
                            onChange={(event) => setProductDrafts((drafts) => ({ ...drafts, [`${tier.id}:${interval}`]: event.target.value }))}
                          />
                        </label>
                      ) : null
                    ))}
                  </div>
                  <div className="admin-tier-actions">
                    <button type="button" onClick={() => editTier(tier)}>
                      Edit
                    </button>
                    <button
                      type="button"
                      disabled={loading || Boolean(tier.draftMonthlyPaise && !productFor(tier, "monthly").trim()) ||
                        Boolean(tier.draftAnnualPaise && !productFor(tier, "annual").trim())}
                      onClick={() => publishTier(tier)}
                    >
                      {tier.published ? "Publish new prices" : "Publish"}
                    </button>
                    {!tier.archivedAt && (
                      <button
                        type="button"
                        disabled={loading}
                        onClick={() => archiveTier(tier)}
                      >
                        Archive
                      </button>
                    )}
                  </div>
                </article>
              ))}
              {tiers.length === 0 && (
                <div className="admin-empty">
                  Create a draft tier to enable paid business signup.
                </div>
              )}
            </div>
          </div>
          </>
        ) : view === "businesses" ? (
          <div className="admin-business-list">
            {filteredBusinesses.map((business) => (
              <article
                className={business.paused ? "is-paused" : ""}
                key={business.id}
              >
                <div className="admin-business-id">
                  <span>Business ID</span>
                  <strong>{business.id}</strong>
                </div>
                <div className="admin-business-details">
                  <b>{business.name}</b>
                  <span>{business.category || "No category"}</span>
                  <small>
                    {[business.ownerName, business.ownerPhone]
                      .filter(Boolean)
                      .join(" · ") || "Owner details unavailable"}
                  </small>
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
                  <button
                    type="button"
                    disabled={updatingId === business.id}
                    onClick={() => updateSubscriptionRequirement(business)}
                  >
                    {business.subscription.required
                      ? "Make payment exempt"
                      : "Require subscription"}
                  </button>
                  {business.subscription.required && (
                    <select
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
                </div>
                <button
                  className={
                    business.billingEnabled ? "billing-on" : "billing-off"
                  }
                  disabled={
                    updatingId === business.id ||
                    business.subscription.required
                  }
                  onClick={() => updateBillingAccess(business)}
                >
                  {business.subscription.required
                    ? "Billing: managed by plan"
                    : updatingId === business.id
                    ? "Updating…"
                    : business.billingEnabled
                      ? "Disable billing"
                      : "Enable billing"}
                </button>
                <button
                  className={
                    business.accountsEnabled ? "billing-on" : "billing-off"
                  }
                  disabled={
                    updatingId === business.id ||
                    business.subscription.required
                  }
                  onClick={() => updateAccountsAccess(business)}
                >
                  {business.subscription.required
                    ? "Accounts: managed by plan"
                    : updatingId === business.id
                      ? "Updating…"
                      : business.accountsEnabled
                        ? "Disable Accounts"
                        : "Enable Accounts"}
                </button>
                <button
                  className={business.paused ? "resume" : "pause"}
                  disabled={updatingId === business.id}
                  onClick={() => updateBusinessStatus(business)}
                >
                  {updatingId === business.id
                    ? "Updating…"
                    : business.paused
                      ? "Resume"
                      : "Pause"}
                </button>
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
                      {changingPassword ? "Changing…" : "Save new password"}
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
