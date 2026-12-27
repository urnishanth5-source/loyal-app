import type { Context, Hono } from "npm:hono@4.13.14"
import {
  emptyStore, imageType, maxImageBytes, mediaIds, normalizeSlug, parseStore,
  publicStore, slugSyntax, validSlug, type OwnerStore, type StoreDocument, type StoreView,
} from "./storefront_model.ts"

type Dependencies = {
  adminClient: () => any
  authenticatedUser: (c: Context) => Promise<{ id: string } | null>
  ownedBusiness: (id: number, owner: string) => Promise<unknown>
  activeBusiness: (id: number) => Promise<unknown>
  checkRateLimit: (bucket: string, key: string, limit: number, duration: number) => Promise<boolean>
}
const columns = "business_id,slug,draft,published,revision,draft_updated_at,published_at"
const ttl = 300
const bucket = "storefront-media"
const conflict = (c: Context) => c.json({ error: "This website changed in another window. Reload the saved version before trying again.", code: "WEBSITE_CONFLICT" }, 409)
const missing = (c: Context) => c.json({ error: "This website is unavailable.", code: "WEBSITE_UNAVAILABLE" }, 404)
const taken = (c: Context) => c.json({ error: "This website name is unavailable. Choose another.", code: "SLUG_UNAVAILABLE" }, 409)
const path = (site: number, id: string) => `${site}/${id}`
const optionalBody = (c: Context) => c.req.json().catch(() => null)

export function registerStorefrontRoutes(app: Hono, prefix: string, deps: Dependencies) {
  const ownerPath = `${prefix}/business/:id/website`
  const find = async (businessId: number, owner: string) => {
    const { data, error } = await deps.adminClient().from("business_storefronts").select(columns)
      .eq("business_id", businessId).eq("owner_id", owner).maybeSingle()
    if (error) throw error
    return data
  }
  async function view(businessId: number, document: StoreDocument): Promise<StoreView> {
    const ids = mediaIds(document)
    const files = deps.adminClient().storage.from(bucket)
    const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, i) => ids.slice(i * 100, (i + 1) * 100))
    const mediaExpiresAt = Date.now() + ttl * 1000
    const signed = await Promise.all(batches.map(async (batch) => {
      const { data, error } = await files.createSignedUrls(batch.map((id) => path(businessId, id)), ttl)
      if (error) {
        console.error("Storefront media signing failed:", error.message)
        return []
      }
      return batch.flatMap((id, i) => data?.[i]?.signedUrl ? [[id, data[i].signedUrl]] : [])
    }))
    return { document, media: Object.fromEntries(signed.flat()), mediaExpiresAt }
  }
  const ownerView = async (site: any): Promise<OwnerStore> => ({
    ...(await view(site.business_id, parseStore(site.draft))),
    slug: site.slug, revision: site.revision, draftUpdatedAt: site.draft_updated_at, publishedAt: site.published_at,
  })
  const ownerRoute = (handler: (c: Context, id: number, owner: string) => Promise<Response>) => async (c: Context) => {
    c.header("Cache-Control", "no-store")
    const user = await deps.authenticatedUser(c)
    if (!user) return c.json({ error: "Sign in as the business owner." }, 401)
    const id = Number(c.req.param("id"))
    if (!Number.isSafeInteger(id) || id <= 0 || !(await deps.ownedBusiness(id, user.id))) return missing(c)
    return handler(c, id, user.id)
  }
  const cleanup = async (id: number) => {
    const db = deps.adminClient()
    const { data, error } = await db.rpc("clean_storefront_media", { p_business: id })
    if (error) throw error
    if (data?.length) {
      const removed = await db.storage.from(bucket).remove(data.map((key: string) => path(id, key)))
      if (removed.error) console.error("Storefront media cleanup failed:", removed.error.message)
    }
  }
  app.get(ownerPath, ownerRoute(async (c, id, owner) => {
    const row = await find(id, owner)
    return c.json({ site: row ? await ownerView(row) : null })
  }))
  app.get(`${ownerPath}/availability`, ownerRoute(async (c) => {
    const slug = normalizeSlug(c.req.query("slug") ?? "")
    if (!slugSyntax(slug)) return c.json({ error: "Use 3–40 letters, numbers or hyphen-separated words." }, 400)
    const candidates = [...new Set([slug, `${slug.slice(0, 35).replace(/-$/, "")}-shop`, `shop-${slug.slice(0, 35).replace(/-$/, "")}`, `${slug.slice(0, 34).replace(/-$/, "")}-store`])].filter(validSlug)
    const { data, error } = await deps.adminClient().from("business_storefronts").select("slug").in("slug", candidates)
    if (error) throw error
    const free = candidates.filter((name) => !data.some((row: { slug: string }) => row.slug === name))
    return c.json({ available: free.includes(slug), suggestions: free.filter((name) => name !== slug) })
  }))
  app.post(ownerPath, ownerRoute(async (c, id, owner) => {
    const existing = await find(id, owner)
    if (existing) return c.json({ site: await ownerView(existing) })
    const body = await optionalBody(c)
    const name = typeof body?.name === "string" ? body.name.trim() : ""
    if (!name || name.length > 80 || !slugSyntax(normalizeSlug(name))) return c.json({ error: "Choose a name that makes a URL of 3–40 letters, numbers or hyphen-separated words." }, 400)
    const slug = normalizeSlug(name)
    if (!validSlug(slug)) return taken(c)
    const { data, error } = await deps.adminClient().from("business_storefronts").insert({
      business_id: id, owner_id: owner, slug, draft: emptyStore(name),
    }).select(columns).single()
    if (error?.code === "23505") {
      const existing = await find(id, owner)
      return existing ? c.json({ site: await ownerView(existing) }) : taken(c)
    }
    if (error) throw error
    return c.json({ site: await ownerView(data) }, 201)
  }))
  const mutate = (mode: "save" | "publish" | "unpublish") => ownerRoute(async (c, id, owner) => {
    const body = await optionalBody(c)
    if (!Number.isSafeInteger(body?.revision) || body.revision < 1) return c.json({ error: "Reload the website before saving changes." }, 400)
    const row = await find(id, owner)
    if (!row) return missing(c)
    if (row.revision !== body.revision) return conflict(c)
    const change: Record<string, unknown> = { revision: row.revision + 1 }
    try {
      if (mode === "save") {
        change.draft = parseStore(body.document)
        change.draft_updated_at = new Date().toISOString()
      } else {
        change.published = mode === "publish" ? publicStore(row.draft) : null
        change.published_at = mode === "publish" ? new Date().toISOString() : null
      }
    } catch (error) {
      return c.json({ error: (error as Error).message }, 400)
    }
    const { data, error } = await deps.adminClient().from("business_storefronts").update(change)
      .eq("business_id", id).eq("owner_id", owner).eq("revision", body.revision).select(columns).maybeSingle()
    if (error?.code === "23503") return c.json({ error: "A photo is unavailable. Upload it again before saving." }, 400)
    if (error) throw error
    return data ? c.json({ site: await ownerView(data) }) : conflict(c)
  })
  app.put(`${ownerPath}/draft`, mutate("save"))
  app.post(`${ownerPath}/publish`, mutate("publish"))
  app.post(`${ownerPath}/unpublish`, mutate("unpublish"))
  app.post(`${ownerPath}/media`, ownerRoute(async (c, id, owner) => {
    if (!(await find(id, owner))) return missing(c)
    if (!(await deps.checkRateLimit("storefront-upload", String(id), 35, 15 * 60_000)))
      return c.json({ error: "Upload limit reached. Try again in a few minutes." }, 429)
    const input = await optionalBody(c)
    if (typeof input?.base64 !== "string" || input.base64.length > Math.ceil(maxImageBytes / 3) * 4)
      return c.json({ error: "Choose a PNG, JPEG or WebP photo under 700 KB." }, 400)
    let bytes: Uint8Array
    try { bytes = Uint8Array.from(atob(input.base64), (ch) => ch.charCodeAt(0)) }
    catch { return c.json({ error: "This photo could not be read." }, 400) }
    const contentType = imageType(bytes)
    if (!contentType || bytes.length > maxImageBytes) return c.json({ error: "Choose a PNG, JPEG or WebP photo under 700 KB." }, 400)
    await cleanup(id)
    const db = deps.adminClient()
    const key = crypto.randomUUID()
    const { data: full, error: reservationError } = await db.rpc("reserve_storefront_media", { p_business: id, p_id: key })
    if (reservationError) throw reservationError
    if (!full) return c.json({ error: "This website reached its photo limit. Remove unused photos before uploading more." }, 409)
    const files = db.storage.from(bucket)
    const objectKey = path(id, key)
    const { error } = await files.upload(objectKey, bytes, { contentType, upsert: false, cacheControl: "0" })
    if (error) {
      await db.from("business_storefront_media").delete().eq("business_id", id).eq("id", key)
      throw error
    }
    const signed = await files.createSignedUrl(objectKey, ttl)
    if (signed.error) throw signed.error
    return c.json({ id: key, url: signed.data.signedUrl }, 201)
  }))
  app.get(`${prefix}/storefront/:slug`, async (c) => {
    c.header("Cache-Control", "no-store")
    const slug = c.req.param("slug")
    if (!validSlug(slug)) return missing(c)
    const { data, error } = await deps.adminClient().from("business_storefronts")
      .select("business_id,published").eq("slug", slug).not("published", "is", null).maybeSingle()
    if (error) throw error
    if (!data || !(await deps.activeBusiness(data.business_id))) return missing(c)
    return c.json(await view(data.business_id, publicStore(data.published)))
  })
}
