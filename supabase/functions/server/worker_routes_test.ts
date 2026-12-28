import { Hono } from "npm:hono@4.13.14"
import { currentWorker, registerWorkerRoutes, workerDbHeaders } from "./worker_routes.ts"

const expect = (condition: unknown, message: string) => { if (!condition) throw new Error(message) }
const prefix = "/edge"
const owner = crypto.randomUUID()
const other = crypto.randomUUID()
const fakeToken = "t".repeat(43)
const ownerRecord = (id: number) => ({ id, _ownerId: id === 10 ? owner : other, name: `Shop ${id}` })
type Row = Record<string, any>

function fixture() {
  const tables: Record<string, Row[]> = {}
  const records = (name: string) => tables[name] ??= []
  const state = { paused: false, rfid: true, loginAllowed: true }
  const from = (name: string) => {
    const filters: ((row: Row) => boolean)[] = []
    const matches = () => records(name).filter((row) => filters.every((match) => match(row)))
    let patch: Row | undefined
    const select = {
      eq: (key: string, value: unknown) => { filters.push((row) => row[key] === value); return select },
      is: (key: string, value: unknown) => { filters.push((row) => (row[key] ?? null) === value); return select },
      gt: (key: string, value: string) => { filters.push((row) => row[key] > value); return select },
      select: () => select,
      maybeSingle: () => Promise.resolve({ data: matches()[0], error: null }),
      then: (result: (value: unknown) => void) => {
        if (patch) matches().forEach((row) => Object.assign(row, patch))
        result({ error: null, count: matches().length, data: matches() })
      },
      insert: async (row: Row) => {
        if (name === "business_worker_operations" && records(name).some((old) => old.session_id === row.session_id && old.operation_id === row.operation_id))
          return { error: { code: "23505" } }
        records(name).push({ id: crypto.randomUUID(), ...row })
        return { error: null }
      },
      upsert: async (row: Row) => {
        const index = records(name).findIndex((old) => old.business_id === row.business_id)
        if (index >= 0) records(name)[index] = row
        else records(name).push(row)
        return { error: null }
      },
      update: (row: Row) => { patch = row; return select },
    }
    return select
  }
  const app = new Hono()
  const hashText = async (text: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))).join(".")
  registerWorkerRoutes(app, prefix, {
    adminClient: () => ({ from, rpc: () => ({ data: state.loginAllowed }) }),
    authenticatedUser: async (c) => c.req.header("Authorization") === "Bearer owner" ? { id: owner }
      : c.req.header("Authorization") === "Bearer other" ? { id: other } : null,
    ownedBusiness: async (id, user, service) => [10, 11].includes(id) && !state.paused && ownerRecord(id)._ownerId === user
      && (service !== "rfid" || state.rfid) ? ownerRecord(id) : null,
    kv: { get: async (key) => key === "nfc-issue:other-session" ? { businessId: 10, workerSessionId: other }
      : key.startsWith("business:") ? ownerRecord(Number(key.split(":")[1])) : null },
    requestIdentifier: () => "test-ip",
    hashText, randomToken: () => fakeToken, cleanText: (value, max) => String(value ?? "").trim().slice(0, max),
    normalizePhone: (value) => value.replace(/\D/g, ""),
  })
  app.get(`${prefix}/state`, (c) => c.json({ worker: currentWorker() }))
  app.get(`${prefix}/billing/invoices`, (c) => c.json({ actor: currentWorker()?.id }))
  app.get(`${prefix}/billing/invoices/:id`, (c) => c.json({ actor: currentWorker()?.id }))
  app.post(`${prefix}/rfid/cards/scan`, async (c) => c.json({ headers: workerDbHeaders(), body: await c.req.json() }))
  app.post(`${prefix}/business/:id/reward-deliveries/:requestId/resolve`, (c) => c.json({ worker: currentWorker()?.id }))
  const call = (path: string, method = "GET", authorization = `Worker ${fakeToken}`, body?: unknown, operation = crypto.randomUUID(), workerHeader?: string) =>
    app.request(`${prefix}${path}`, { method, headers: { Authorization: authorization, "Content-Type": "application/json", "X-Worker-Operation": operation, ...(workerHeader === undefined ? {} : { "X-Worker-Session": workerHeader }) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const createSession = async () => {
    const revision = crypto.randomUUID()
    records("business_worker_access").push({ business_id: 10, owner_id: owner, enabled: true, revision })
    const session = { id: crypto.randomUUID(), business_id: 10, owner_id: owner, token_hash: await hashText(fakeToken), username: "shift",
      display_name: "First shift", revision, expires_at: new Date(Date.now() + 3600_000).toISOString() }
    records("business_worker_sessions").push(session)
    return session
  }
  return { call, state, records, createSession }
}

Deno.test("worker middleware denies unsafe routes, rejects other business IDs, and isolates the operation context", async () => {
  const { call, state, createSession, records } = fixture()
  const session = await createSession()
  for (const route of ["/state", "/me", "/billing/accounts?businessId=10", "/billing/reports/sold?businessId=10", "/business/10/worker-history", "/business/10/worker-access", "/rfid/cards?businessId=10"])
    expect((await call(route)).status === 403, `${route} must be owner-only`)
  for (const route of ["/billing/catalog", "/billing/catalog/bulk", "/billing/catalog/bulk-edit"])
    expect((await call(route, "POST", undefined, { businessId: 10 })).status === 403, `${route} must not allow worker catalog creation or imports`)
  expect((await call("/billing/settings", "PUT", undefined, { businessId: 10 })).status === 403, "Workers cannot change billing settings")
  expect((await call("/billing/invoices/example?businessId=11")).status === 403, "Cross-business invoice read")
  expect((await call("/billing/invoices/example?businessId=10")).status === 200, "Scoped invoice read")
  expect((await call("/billing/invoices?businessId=10&payLater=outstanding")).ok, "Workers can view outstanding balances for their business")
  expect((await call("/billing/invoices/example/settle-pay-later", "POST", "Bearer owner", { businessId: 10, mode: "cash" }, undefined, fakeToken)).status === 403, "Worker sessions cannot settle invoices, even with owner transport credentials")
  expect((await call("/worker/billing-event", "POST", undefined, { businessId: 10, action: "estimate.print" })).ok, "Estimate print does not require an invoice ID")
  expect(records("business_worker_activity").some((row) => row.action === "estimate.print" && row.outcome === "requested" && Object.keys(row.details).length === 0), "Estimate print history records the request without customer or payment details")
  expect((await call("/adjust-points", "POST", undefined, { businessId: 10, delta: -3 })).status === 403, "Negative point adjustment")
  expect((await call("/business/10/reward-deliveries/request/resolve", "POST", undefined, { action: "refund" })).status === 403, "Delivery refunds")
  expect((await call("/business/10/reward-deliveries/request/resolve", "POST", undefined, { action: "send" })).status === 200, "Delivery dispatch")
  expect((await call("/nfc/issues/other-session/cancel", "POST", undefined, {})).status === 403, "Another shift's NFC issue")
  const operation = crypto.randomUUID()
  const scan = await call("/rfid/cards/scan", "POST", undefined, { businessId: 10, cardIdentifier: "fixture" }, operation)
  const result = await scan.json()
  expect(scan.ok && result.headers["x-perklyn-worker-session"] === session.id && result.body.cardIdentifier === "fixture", "Actor and request body reached the scoped handler")
  expect((await call("/rfid/cards/scan", "POST", undefined, { businessId: 10 }, operation)).status === 409, "Retry cannot run mutation again")
  expect(!("worker" in await (await call("/state", "GET", "Bearer owner")).json()), "Worker context must not leak to an owner request")
  state.rfid = false
  expect((await call("/rfid/cards/scan", "POST", undefined, { businessId: 10 })).status === 403, "Changed entitlements must apply immediately")
  state.paused = true
  expect((await call("/worker/session")).status === 403, "Paused business cannot bootstrap")
  state.paused = false
  records("business_worker_access")[0].revision = crypto.randomUUID()
  expect((await call("/worker/session")).status === 401, "Rotation invalidates session")
  records("business_worker_access")[0].revision = session.revision
  session.expires_at = new Date(0).toISOString()
  expect((await call("/worker/session")).status === 401, "Expired session")
})

Deno.test("a gateway-compatible worker header loads the dashboard without granting owner access", async () => {
  const { call, createSession } = fixture()
  const session = await createSession()
  const workerRequest = (path: string, token = fakeToken, authorization = "Bearer public") =>
    call(path, "GET", authorization, undefined, undefined, token)
  const bootstrap = await workerRequest("/worker/session")
  expect(bootstrap.ok && (await bootstrap.json()).business.id === 10, "Worker session reaches dashboard through the gateway transport")
  expect((await workerRequest("/state", fakeToken, "Bearer owner")).status === 403, "Worker header cannot gain owner permissions")
  expect((await workerRequest("/state", "", "Bearer owner")).status === 401, "An invalid worker header never falls through to owner auth")
  expect((await workerRequest("/worker/session", fakeToken, `Worker ${fakeToken}`)).status === 401, "Ambiguous worker credentials are rejected")
  session.expires_at = new Date(0).toISOString()
  const expired = await workerRequest("/worker/session")
  expect(expired.status === 401 && (await expired.json()).code === "WORKER_SESSION_ENDED", "Expired sessions receive a distinct error")
})

Deno.test("login has no defaults, is business-scoped, and honors disable, throttle and logout", async () => {
  const { call, state } = fixture()
  const configure = (id: number, authorization: string, password: string) =>
    call(`/business/${id}/worker-access`, "PUT", authorization, { username: "SHIFT", password })
  const login = (id: number, password: string) =>
    call("/worker/login", "POST", "Bearer public", { businessId: id, username: "shift", displayName: "Morning", password })
  const availability = async (id: number) =>
    (await call(`/worker/availability?businessId=${id}`, "GET", "Bearer public")).json()
  expect((await availability(10)).enabled === false, "Worker sign-in is hidden before setup")
  expect((await availability(99)).enabled === false, "Unknown business has no worker sign-in")
  expect((await login(10, "perklyn")).status === 401, "No default credentials")
  expect((await configure(10, "Bearer other", "distinct-passphrase-10")).status === 403, "Only owner can manage credentials")
  expect((await configure(10, "Bearer owner", "distinct-passphrase-10")).ok, "Owner configures own business")
  const available = await availability(10)
  expect(available.enabled === true && Object.keys(available).length === 1, "Public check only exposes availability")
  expect((await availability(11)).enabled === false, "Enabling one business does not enable another")
  state.paused = true
  expect((await availability(10)).enabled === false, "Paused business has no worker sign-in")
  state.paused = false
  expect((await configure(11, "Bearer other", "distinct-passphrase-11")).ok, "Same username is allowed in another business")
  expect((await login(11, "distinct-passphrase-10")).status === 401, "Credentials cannot cross businesses")
  const response = await login(10, "distinct-passphrase-10")
  expect(response.ok && (await response.json()).token === fakeToken, "Configured credentials issue opaque token")
  const boot = await (await call("/worker/session")).json()
  expect(boot.business.id === 10 && boot.displayName === "Morning" && !boot.ownerId, "Bootstrap discloses no owner account data")
  expect((await call("/worker/session", "DELETE")).ok, "Logout revokes session")
  expect((await call("/worker/session")).status === 401, "Revoked token rejected")
  expect((await call("/business/10/worker-access", "PUT", "Bearer owner", { action: "disable" })).ok, "Owner disables sign-in")
  expect((await availability(10)).enabled === false, "Disabling worker access hides the option again")
  expect((await login(10, "distinct-passphrase-10")).status === 401, "Disabled worker credentials are rejected")
  state.loginAllowed = false
  expect((await login(11, "distinct-passphrase-11")).status === 429, "Login throttled before password validation")
})
