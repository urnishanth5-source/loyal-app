import { Hono } from "npm:hono@4.13.14"
import { emptyStore } from "./storefront_model.ts"
import { registerStorefrontRoutes } from "./storefront_routes.ts"

const assert = (test: unknown, message: string) => { if (!test) throw new Error(message) }
function fixture() {
  let active = true
  const rows: Record<string, any>[] = []
  const client = {
    from: () => {
      const filters: Array<(row: any) => boolean> = []
      let mode = "select", patch: Record<string, unknown> = {}
      const query = {
        select: (_columns: string) => query,
        eq: (key: string, value: unknown) => { filters.push((row) => row[key] === value); return query },
        not: (key: string) => { filters.push((row) => row[key] !== null); return query },
        insert: (value: Record<string, unknown>) => { mode = "insert"; patch = value; return query },
        update: (value: Record<string, unknown>) => { mode = "update"; patch = value; return query },
        single: async () => {
          if (rows.some((row) => row.slug === patch.slug || row.business_id === patch.business_id)) return { error: { code: "23505" } }
          const row = { ...patch, revision: 1, published: null, published_at: null, draft_updated_at: new Date().toISOString() }
          rows.push(row)
          return { data: structuredClone(row) }
        },
        maybeSingle: async () => {
          const row = rows.find((row) => filters.every((test) => test(row)))
          if (row && mode === "update") Object.assign(row, structuredClone(patch))
          return { data: row ? structuredClone(row) : null }
        },
      }
      return query
    },
    storage: { from: () => ({}) },
  }
  const app = new Hono()
  registerStorefrontRoutes(app, "/test", {
    adminClient: () => client,
    authenticatedUser: async (c) => c.req.header("Authorization") === "Bearer owner" ? { id: "owner" } : null,
    ownedBusiness: async (id, user) => user === "owner" && [7, 8].includes(id),
    activeBusiness: async () => active,
    checkRateLimit: async () => true,
  })
  const owner = (suffix = "", method = "GET", body?: unknown, id = 7, auth = "Bearer owner") => app.request(`/test/business/${id}/website${suffix}`, {
    method, headers: { Authorization: auth, "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { owner, publicSite: () => app.request("/test/storefront/willow-market"), pause: () => { active = false } }
}

Deno.test("site ownership, publication, stale revisions and unpublishing", async () => {
  const { owner, publicSite, pause } = fixture()
  assert((await owner("", "GET", undefined, 9)).status === 404, "Cross-business owner escaped scope")
  assert((await owner("", "GET", undefined, 7, "Worker session")).status === 401, "Worker could access owner data")
  assert((await owner("", "POST", { name: "Willow Market" })).status === 201, "Create failed")
  assert((await owner("", "POST", { name: "WILLOW-MARKET" }, 8)).status === 409, "Duplicate name claimed")
  assert((await publicSite()).status === 404, "Draft leaked publicly")
  const document = { ...emptyStore("Public Market"), phone: "+919876543210" }
  assert((await owner("/draft", "PUT", { revision: 1, document })).status === 200, "Draft save failed")
  assert((await owner("/publish", "POST", { revision: 1 })).status === 409, "Stale publish not rejected")
  assert((await owner("/publish", "POST", { revision: 2 })).status === 200, "Publish failed")
  assert((await owner("/draft", "PUT", { revision: 3, document: { ...document, name: "Private name", template: "compact" } })).status === 200, "Draft edit failed")
  const published = await publicSite()
  const snapshot = await published.json()
  assert(published.headers.get("Cache-Control") === "no-store", "Public snapshot should not be cached")
  assert(snapshot.document?.name === "Public Market" && snapshot.document?.template === "classic" && !("owner_id" in snapshot), "Public storefront leaked draft/owner data")
  assert((await owner("/publish", "POST", { revision: 4 })).status === 200, "Second publication failed")
  assert((await (await publicSite()).json()).document.template === "compact", "Changing templates should use the same public URL")
  assert((await owner("/unpublish", "POST", { revision: 5 })).status === 200, "Unpublish failed")
  assert((await publicSite()).status === 404, "Unpublished site is still public")
  assert((await owner("/publish", "POST", { revision: 6 })).status === 200, "Republish failed")
  pause()
  assert((await publicSite()).status === 404, "Inactive business still publicly visible")
})
