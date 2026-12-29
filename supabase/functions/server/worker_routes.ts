import { AsyncLocalStorage } from "node:async_hooks"

type Capability = "billing" | "loyalty" | "rfid" | "nfc" | "points"
type Session = {
  id: string; business_id: number; owner_id: string; revision: string
  username: string; display_name: string; expires_at: string
}
type Rule = { method: string; path: RegExp; capability: Capability; action: string; read?: boolean }
const rule = (method: string, path: RegExp, capability: Capability, action: string, read = false): Rule =>
  ({ method, path, capability, action, read })
const rules = [
  rule("GET", /^\/billing\/settings$/, "billing", "billing.settings"),
  rule("GET", /^\/billing\/catalog$/, "billing", "billing.catalog"),
  rule("PUT", /^\/billing\/catalog\/[^/]+$/, "billing", "billing.catalog.edit"),
  rule("DELETE", /^\/billing\/catalog$/, "billing", "billing.catalog.delete"),
  rule("GET", /^\/billing\/customers$/, "billing", "customer.lookup", true),
  rule("POST", /^\/billing\/customers$/, "billing", "customer.add"),
  rule("POST", /^\/billing\/quote$/, "billing", "billing.quote"),
  rule("POST", /^\/billing\/verify-claim$/, "billing", "reward.verify"),
  rule("GET", /^\/billing\/invoices$/, "billing", "billing.list"),
  rule("GET", /^\/billing\/invoices\/[^/]+$/, "billing", "invoice.open", true),
  rule("POST", /^\/billing\/invoices$/, "billing", "invoice.create"),
  rule("PUT", /^\/billing\/invoices\/[^/]+$/, "billing", "invoice.edit"),
  rule("DELETE", /^\/billing\/invoices\/[^/]+$/, "billing", "invoice.delete"),
  rule("POST", /^\/billing\/invoices\/[^/]+\/credit-notes$/, "billing", "invoice.return"),
  rule("GET", /^\/worker\/customers$/, "loyalty", "customer.lookup", true),
  rule("POST", /^\/business\/customers$/, "loyalty", "customer.add"),
  rule("POST", /^\/adjust-points$/, "points", "loyalty.points.add"),
  rule("GET", /^\/business\/\d+\/reward-deliveries$/, "loyalty", "delivery.list"),
  rule("POST", /^\/business\/\d+\/reward-deliveries\/viewed$/, "loyalty", "delivery.view"),
  rule("POST", /^\/business\/\d+\/reward-deliveries\/[^/]+\/resolve$/, "loyalty", "delivery.send"),
  rule("POST", /^\/rfid\/cards\/scan$/, "rfid", "rfid.scan"),
  rule("POST", /^\/rfid\/transactions\/add$/, "rfid", "rfid.add"),
  rule("POST", /^\/rfid\/transactions\/redeem$/, "rfid", "rfid.redeem"),
  rule("GET", /^\/nfc\/card$/, "nfc", "nfc.card"),
  rule("GET", /^\/nfc\/issues\/current$/, "nfc", "nfc.current"),
  rule("POST", /^\/nfc\/issues$/, "nfc", "nfc.issue"),
  rule("POST", /^\/nfc\/issues\/[^/]+\/cancel$/, "nfc", "nfc.cancel"),
  rule("POST", /^\/worker\/billing-event$/, "billing", "billing.event"),
] as const

const context = new AsyncLocalStorage<{ session: Session; action: string; operation: string; capability: Capability }>()
export const currentWorker = () => context.getStore()?.session
export const currentWorkerCapability = () => context.getStore()?.capability
export const workerDbHeaders = () => {
  const actor = context.getStore()
  return actor ? {
    "x-perklyn-worker-session": actor.session.id,
    "x-perklyn-worker-action": actor.action,
    "x-perklyn-worker-operation": actor.operation,
  } : {}
}
const outsideWorker = <T>(run: () => T) => context.exit(run)
const usernameOf = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : ""
const passwordOf = (value: unknown) => typeof value === "string" && value.length <= 128 ? value : ""
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,39}$/
const uuidPattern = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i
const passwordEncoder = new TextEncoder()
const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const digestPassword = async (password: string, salt: string) => {
  const key = await crypto.subtle.importKey("raw", passwordEncoder.encode(password), "PBKDF2", false, ["deriveBits"])
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2", hash: "SHA-256", iterations: 600_000, salt: Uint8Array.from(atob(salt), (char) => char.charCodeAt(0)),
  }, key, 256)
  return encode(new Uint8Array(bits))
}
const constantEqual = (left: string, right: string) => {
  let difference = left.length ^ right.length
  for (let i = 0; i < left.length; i++) difference |= left.charCodeAt(i) ^ (right.charCodeAt(i) || 0)
  return difference === 0
}
const businessNumber = (value: unknown) => {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : 0
}
const authHeader = (c: any) => c.req.header("Authorization") || ""

type WorkerDependencies = {
  adminClient: () => { from: (table: string) => any; rpc: (name: string, args: Record<string, unknown>) => any }
  authenticatedUser: (c: any) => Promise<{ id: string } | null>
  ownedBusiness: (id: number, ownerId: string, capability?: Capability) => Promise<any>
  kv: { get: (key: string) => Promise<any> }
  requestIdentifier: (c: any) => string
  hashText: (value: string) => Promise<string>
  randomToken: () => string
  cleanText: (value: unknown, max: number) => string
  normalizePhone: (phone: string) => string
}
export function registerWorkerRoutes(app: any, prefix: string, deps: WorkerDependencies) {
  const { adminClient, authenticatedUser, ownedBusiness, kv, requestIdentifier, hashText, randomToken, cleanText, normalizePhone } = deps
  const db = () => outsideWorker(adminClient)
  const actorLog = async (session: Session, action: string, outcome: string, details: object = {}) => {
    const { error } = await db().from("business_worker_activity").insert({
      business_id: session.business_id, owner_id: session.owner_id, session_id: session.id,
      username: session.username, display_name: session.display_name, action, outcome, details,
    })
    if (error) throw new Error("Unable to record worker activity.")
  }
  const authenticate = async (token: string): Promise<Session | null> => {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return null
    const client = db()
    const { data: session, error: sessionError } = await client.from("business_worker_sessions").select("id,business_id,owner_id,revision,username,display_name,expires_at")
      .eq("token_hash", await hashText(token)).is("revoked_at", null).gt("expires_at", new Date().toISOString()).maybeSingle()
    if (sessionError) throw sessionError
    if (!session) return null
    const { data: config, error: accessError } = await client.from("business_worker_access").select("revision")
      .eq("business_id", session.business_id).eq("owner_id", session.owner_id).eq("enabled", true).maybeSingle()
    if (accessError) throw accessError
    return config?.revision === session.revision ? session : null
  }
  const bootstrap = async (c: any, session: Session) => {
    const business = await ownedBusiness(session.business_id, session.owner_id)
    if (!business) return c.json({ code: "WORKER_BUSINESS_UNAVAILABLE", error: "This business is not available for worker sign-in." }, 403)
    const capabilities = (await Promise.all((["billing", "loyalty", "rfid", "nfc", "points"] as const).map(async (key) =>
      await ownedBusiness(session.business_id, session.owner_id, key) ? key : null))).filter(Boolean)
    const { count } = capabilities.includes("loyalty")
      ? await db().from("reward_delivery_requests").select("id", { count: "exact", head: true })
        .eq("owner_id", session.owner_id).eq("business_id", session.business_id).is("viewed_at", null)
      : { count: 0 }
    return c.json({
      business: { id: session.business_id, name: business.name },
      capabilities, username: session.username, displayName: session.display_name, expiresAt: session.expires_at, unreadDeliveries: count ?? 0,
    })
  }

  app.use("*", async (c: any, next: () => Promise<void>) => {
    const authorization = authHeader(c)
    const directWorker = /^Worker\b/i.test(authorization)
    const gatewayWorker = c.req.header("X-Worker-Session")
    if (!directWorker && gatewayWorker === undefined) return next()
    // A gateway credential is only transport. Never allow a worker request to fall through to owner auth.
    const token = directWorker
      ? (gatewayWorker === undefined ? /^Worker ([A-Za-z0-9_-]{43})$/i.exec(authorization)?.[1] : undefined)
      : gatewayWorker
    const path = c.req.path.slice(prefix.length)
    const method = c.req.method
    const session = token ? await authenticate(token) : null
    if (!session) return c.json({ code: "WORKER_SESSION_ENDED", error: "Your worker session ended. Sign in again." }, 401)
    if (path === "/worker/session" && method === "GET") return bootstrap(c, session)
    if (path === "/worker/session" && method === "DELETE") {
      const { error } = await db().from("business_worker_sessions").update({ revoked_at: new Date().toISOString() }).eq("id", session.id)
      if (error) return c.json({ error: "Unable to end this worker session." }, 503)
      return c.json({ ok: true })
    }
    const match = rules.find((item) => path.startsWith("/") && item.method === method && item.path.test(path))
    const deny = async () => {
      if (["PUT", "POST", "DELETE"].includes(method)) await actorLog(session, "operation.denied", "denied", { operation: match?.action ?? "restricted" })
      return c.json({ error: "This action is not available to workers." }, 403)
    }
    if (!match || !(await ownedBusiness(session.business_id, session.owner_id, match.capability))) return deny()
    const body = method === "GET" ? null : await c.req.raw.clone().json().catch(() => null)
    const routeId = /^\/business\/(\d+)\//.exec(path)?.[1]
    const queryId = c.req.query("businessId")
    const isCancel = match.action === "nfc.cancel"
    const scope = routeId ?? queryId ?? body?.businessId
    if ((!isCancel && businessNumber(scope) !== session.business_id) ||
      [routeId, queryId, body?.businessId].some((id) => id != null && businessNumber(id) !== session.business_id)) return deny()
    if (match.action === "loyalty.points.add" && (!Number.isInteger(Number(body?.delta)) || Number(body?.delta) <= 0)) return deny()
    if (match.action === "delivery.send" && body?.action !== "send") return deny()
    if (isCancel) {
      const issue = await kv.get(`nfc-issue:${path.split("/")[3]}`)
      if (Number(issue?.businessId) !== session.business_id || issue?.workerSessionId !== session.id) return deny()
    }
    const suppliedOperation = c.req.header("X-Worker-Operation")
    const operation = suppliedOperation && uuidPattern.test(suppliedOperation) ? suppliedOperation : crypto.randomUUID()
    if (method !== "GET" && match.action !== "billing.quote") {
      if (!suppliedOperation || !uuidPattern.test(suppliedOperation)) return c.json({ error: "Missing worker operation identifier." }, 400)
      const { error } = await db().from("business_worker_operations").insert({ session_id: session.id, operation_id: operation })
      if (error?.code === "23505") return c.json({
        code: "WORKER_OPERATION_SUBMITTED",
        error: "This action was already submitted. Refresh to check the result before trying again.",
      }, 409)
      if (error) return c.json({ error: "Unable to start this worker action." }, 503)
    }
    await context.run({ session, action: match.action, operation, capability: match.capability }, next)
    if (match.read && c.res.ok && c.req.header("X-Worker-Activity") === "explicit")
      await actorLog(session, match.action, "requested", match.action === "invoice.open" ? { reference: path.split("/").at(-1) } : {})
  })

  app.get(`${prefix}/worker/availability`, async (c: any) => {
    const businessId = businessNumber(c.req.query("businessId"))
    if (!businessId) return c.json({ enabled: false })
    const { data: config, error } = await db().from("business_worker_access").select("owner_id")
      .eq("business_id", businessId).eq("enabled", true).maybeSingle()
    if (error) return c.json({ error: "Unable to check sign-in options." }, 503)
    return c.json({ enabled: Boolean(config && await ownedBusiness(businessId, config.owner_id)) })
  })

  app.post(`${prefix}/worker/login`, async (c: any) => {
    const body = await c.req.json().catch(() => null)
    const businessId = businessNumber(body?.businessId)
    const username = usernameOf(body?.username)
    const password = passwordOf(body?.password)
    const displayName = cleanText(body?.displayName, 60)
    if (!businessId || !usernamePattern.test(username) || !password || displayName.length < 2)
      return c.json({ error: "Enter the Business ID, worker credentials, and your shift name." }, 400)
    const client = db()
    const { data: allowed, error: limitError } = await client.rpc("perklyn_worker_login_limit", {
      p_ip: await hashText(requestIdentifier(c)), p_business_login: await hashText(`${businessId}:${username}`),
    })
    if (limitError) return c.json({ error: "Worker sign-in is not available right now." }, 503)
    if (!allowed) return c.json({ error: "Too many attempts. Wait a few minutes and try again." }, 429)
    const { data: config } = await client.from("business_worker_access").select("*").eq("business_id", businessId).maybeSingle()
    const candidate = await digestPassword(password, config?.salt ?? "AAAAAAAAAAAAAAAAAAAAAA==")
    if (!config?.enabled || config.username !== username || !constantEqual(candidate, config.password_hash) ||
        !(await ownedBusiness(businessId, config.owner_id)))
      return c.json({ error: "The business or worker credentials are incorrect, or worker access is disabled." }, 401)
    const token = randomToken()
    const { error } = await client.from("business_worker_sessions").insert({
      token_hash: await hashText(token), business_id: businessId, owner_id: config.owner_id, revision: config.revision,
      username, display_name: displayName, expires_at: new Date(Date.now() + 8 * 3600_000).toISOString(),
    })
    if (error) return c.json({ error: "Unable to start a worker session." }, 503)
    return c.json({ token })
  })

  app.get(`${prefix}/worker/customers`, async (c: any) => {
    const session = currentWorker()
    if (!session) return c.json({ error: "Unauthorized" }, 401)
    const query = cleanText(c.req.query("query"), 120).toLowerCase()
    if (query.length < 2) return c.json({ customers: [] })
    const state = await kv.get(`state:${session.owner_id}`)
    const matches = (state?.customers ?? []).filter((item: any) =>
      `${item.name} ${item.phone} ${item.id}`.toLowerCase().includes(query)).slice(0, 20)
    const result = await Promise.all(matches.map(async (item: any) => {
      const member = await kv.get(`pending:${normalizePhone(String(item.phone ?? ""))}:${session.business_id}`)
      return member?.ownerId === session.owner_id ? { id: item.id, name: item.name, phone: item.phone, points: member.points } : null
    }))
    return c.json({ customers: result.filter(Boolean) })
  })

  app.post(`${prefix}/worker/billing-event`, async (c: any) => {
    const session = currentWorker()
    if (!session) return c.json({ error: "Unauthorized" }, 401)
    const body = await c.req.json()
    const allowed = ["invoice.print", "invoice.pdf", "estimate.print", "catalog.barcode", "billing.sales.open"]
    if (!allowed.includes(body.action)) return c.json({ error: "Unknown billing activity." }, 400)
    const details: Record<string, unknown> = {}
    if (body.action.startsWith("invoice.")) {
      const { data } = await db().from("billing_invoices").select("id,invoice_number")
        .eq("business_id", session.business_id).eq("owner_user_id", session.owner_id).eq("id", String(body.invoiceId ?? "")).maybeSingle()
      if (!data) return c.json({ error: "Invoice not found." }, 404)
      details.invoice = data.invoice_number
      details.reference = data.id
    }
    await actorLog(session, body.action, "requested", details)
    return c.json({ ok: true })
  })

  const owner = async (c: any) => {
    const user = await authenticatedUser(c)
    const id = businessNumber(c.req.param("id"))
    if (!user || !id || (await kv.get(`business:${id}`))?._ownerId !== user.id) return null
    return { user, id }
  }
  app.get(`${prefix}/business/:id/worker-access`, async (c: any) => {
    const authorized = await owner(c)
    if (!authorized) return c.json({ error: "Only the business owner can manage worker access." }, 403)
    const { data, error } = await db().from("business_worker_access").select("username,enabled,updated_at")
      .eq("business_id", authorized.id).eq("owner_id", authorized.user.id).maybeSingle()
    if (error) return c.json({ error: "Unable to load worker access." }, 503)
    return c.json({ access: data })
  })
  app.put(`${prefix}/business/:id/worker-access`, async (c: any) => {
    const authorized = await owner(c)
    if (!authorized) return c.json({ error: "Only the business owner can manage worker access." }, 403)
    const { id, user } = authorized
    const body = await c.req.json().catch(() => null)
    const client = db()
    const { data: existing, error: lookupError } = await client.from("business_worker_access").select("owner_id")
      .eq("business_id", id).maybeSingle()
    if (lookupError) return c.json({ error: "Unable to load worker access." }, 503)
    if (body?.action === "disable" || body?.action === "revoke") {
      if (!existing || existing.owner_id !== user.id) return c.json({ error: "Worker access has not been configured." }, 404)
      const { error } = await client.from("business_worker_access")
        .update({ revision: crypto.randomUUID(), updated_at: new Date().toISOString(), ...(body.action === "disable" ? { enabled: false } : {}) })
        .eq("business_id", id).eq("owner_id", user.id)
      return error ? c.json({ error: "Unable to change worker access." }, 503) : c.json({ ok: true })
    }
    const username = usernameOf(body?.username)
    const password = passwordOf(body?.password)
    if (!usernamePattern.test(username) || password.length < 12 || /^(perklyn|sales|password|123456789012)[0-9!]*$/i.test(password))
      return c.json({ error: "Use a 3–40 character username and a private password of at least 12 characters. Default passwords aren’t accepted." }, 400)
    const salt = encode(crypto.getRandomValues(new Uint8Array(16)))
    const { error } = await client.from("business_worker_access").upsert({
      business_id: id, owner_id: user.id, username, salt, password_hash: await digestPassword(password, salt),
      revision: crypto.randomUUID(), enabled: true, updated_at: new Date().toISOString(),
    })
    return error ? c.json({ error: "Unable to save worker access." }, 503) : c.json({ ok: true })
  })
  app.get(`${prefix}/business/:id/worker-history`, async (c: any) => {
    const authorized = await owner(c)
    if (!authorized) return c.json({ error: "Only the business owner can view worker history." }, 403)
    const offset = Number(c.req.query("offset") ?? 0)
    if (!Number.isSafeInteger(offset) || offset < 0) return c.json({ error: "Invalid history page." }, 400)
    let query = db().from("business_worker_activity").select("id,session_id,username,display_name,action,outcome,details,created_at")
      .eq("business_id", authorized.id).eq("owner_id", authorized.user.id)
    const category = c.req.query("category")
    const session = c.req.query("session")
    const from = c.req.query("from")
    const to = c.req.query("to")
    if (category && /^[a-z]+$/.test(category)) query = query.like("action", `${category}.%`)
    if (session && !uuidPattern.test(session)) return c.json({ error: "Enter a valid session ID." }, 400)
    if (session) query = query.eq("session_id", session)
    if (from && Number.isFinite(Date.parse(from))) query = query.gte("created_at", from)
    if (to && Number.isFinite(Date.parse(to))) query = query.lt("created_at", to)
    const { data, error } = await query.order("created_at", { ascending: false }).order("id", { ascending: false }).range(offset, offset + 25)
    return error ? c.json({ error: "Unable to load worker history." }, 503) : c.json({ entries: data.slice(0, 25), hasMore: data.length > 25 })
  })
}
