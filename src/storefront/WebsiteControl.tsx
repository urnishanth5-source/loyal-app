import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react"
import { apiRequest } from "../supabase"
import { accents, maxImageBytes, maxProducts, money, normalizeSlug, parseStore, publicStore, slugSyntax, templates, type OwnerStore, type Photo, type Product, type StoreDocument } from "../../supabase/functions/server/storefront_model"
import { fieldClass, StoreDialog, StorePhoto, StoreRenderer } from "./Storefront"

const button = "inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-400 bg-white px-4 py-2 text-sm font-bold text-slate-900 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-800 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-600"
const primary = "inline-flex min-h-11 items-center justify-center rounded-xl bg-emerald-900 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-800 disabled:cursor-not-allowed disabled:bg-slate-700"
const card = "rounded-3xl border border-slate-300 bg-white p-4 sm:p-6"
const panels = ["Site details", "Products", "Templates", "Preview"] as const
type Panel = typeof panels[number]
type SiteResult = { site: OwnerStore }
const getError = (error: unknown) => error instanceof Error ? error.message : "Something went wrong. Try again."
const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) })

function Field({ label, detail, children }: { label: string; detail?: string; children: ReactNode }) {
  return <label className="grid min-w-0 gap-1.5 text-sm font-semibold text-slate-900">
    <span>{label}</span>{children}{detail && <span className="font-normal text-slate-600">{detail}</span>}
  </label>
}

async function imageBase64(file: File) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 20_000_000) throw new Error("Choose a JPEG, PNG or WebP photo under 20 MB.")
  const bitmap = await createImageBitmap(file)
  const canvas = document.createElement("canvas")
  try {
    const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("Unable to prepare this photo.")
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    for (const quality of [0.86, 0.72, 0.56, 0.4]) {
      const data = canvas.toDataURL("image/webp", quality).split(",")[1]
      if (data && data.length <= Math.floor(maxImageBytes / 3) * 4) return data
    }
    throw new Error("This photo is too large after compression. Choose a smaller photo.")
  } finally { bitmap.close() }
}

type Upload = (file: File) => Promise<Photo>
function PhotoEditor({ label, photos, max, onChange, upload, media, onUploading }: {
  label: string; photos: Photo[]; max: number; onChange: (photos: Photo[]) => void; upload: Upload;
  media: OwnerStore["media"]; onUploading: (busy: boolean) => void;
}) {
  const id = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const latest = useRef(photos)
  latest.current = photos
  return <div className="min-w-0 space-y-2 rounded-xl border border-slate-300 p-3">
    <p className="text-sm font-bold">{label}</p>
    {photos.map((photo, i) => <div key={photo.id} className="flex flex-wrap items-end gap-2">
      <div className="size-16 shrink-0 overflow-hidden rounded-lg"><StorePhoto photo={photo} media={media} /></div>
      <div className="min-w-36 flex-1"><Field label={`Photo ${i + 1} description`}><input className={fieldClass} maxLength={150} value={photo.alt} onChange={(e) => onChange(photos.map((entry) => entry.id === photo.id ? { ...entry, alt: e.target.value } : entry))} /></Field></div>
      <button type="button" className={button} aria-label={`Remove ${label.toLowerCase()} photo ${i + 1}`} onClick={() => onChange(photos.filter((entry) => entry.id !== photo.id))} disabled={busy}>Remove</button>
    </div>)}
    {photos.length < max && <div className="flex flex-wrap items-center gap-2">
      <label htmlFor={id} className={`${button} cursor-pointer has-[:focus-visible]:outline-2`}><span>{busy ? "Uploading…" : "Upload photo"}</span>
        <input id={id} className="sr-only" type="file" aria-label={`Upload ${label.toLowerCase()}`} accept="image/jpeg,image/png,image/webp" disabled={busy} onChange={async (e) => {
          const file = e.target.files?.[0]
          e.target.value = ""
          if (!file) return
          setError(""); setBusy(true); onUploading(true)
          try { const photo = await upload(file); onChange([...latest.current, photo]) }
          catch (error) { setError(getError(error)) }
          finally { setBusy(false); onUploading(false) }
        }} />
      </label>
      <span className="text-sm text-slate-600">{busy ? "Preparing and uploading your image." : "JPEG, PNG or WebP"}</span>
    </div>}
    {error && <p role="alert" className="text-sm font-semibold text-red-800">{error}</p>}
  </div>
}

function ProductEditor({ product, media, upload, onSave, onClose }: {
  product: Product; media: OwnerStore["media"]; upload: Upload; onSave: (value: Product) => void; onClose: () => void;
}) {
  const [entry, setEntry] = useState(product)
  const [regular, setRegular] = useState(product.name ? (product.price / 100).toFixed(2) : "")
  const [sale, setSale] = useState(product.salePrice === null ? "" : (product.salePrice / 100).toFixed(2))
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState("")
  const update = (patch: Partial<Product>) => setEntry((prev) => ({ ...prev, ...patch }))
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const pattern = /^\d{1,7}(?:\.\d{1,2})?$/
    const price = Math.round(Number(regular) * 100)
    const salePrice = sale === "" ? null : Math.round(Number(sale) * 100)
    if (!entry.name.trim() || !pattern.test(regular)) return setError("Enter a product name and a valid INR price.")
    if (salePrice !== null && (!pattern.test(sale) || salePrice <= 0 || salePrice >= price)) return setError("Enter a sale price greater than zero and below the regular price.")
    onSave({ ...entry, name: entry.name.trim(), price, salePrice })
  }
  return <StoreDialog title={product.name ? "Edit product" : "Add product"} onClose={() => { if (!uploading) onClose() }}>
    <form className="grid gap-4" onSubmit={submit}>
      <Field label="Product name"><input className={fieldClass} required maxLength={100} value={entry.name} onChange={(e) => update({ name: e.target.value })} /></Field>
      <Field label="Category"><input className={fieldClass} maxLength={60} value={entry.category} onChange={(e) => update({ category: e.target.value })} /></Field>
      <Field label="Description"><textarea className={fieldClass} rows={3} maxLength={1000} value={entry.description} onChange={(e) => update({ description: e.target.value })} /></Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Regular price (₹)"><input className={fieldClass} required inputMode="decimal" maxLength={10} value={regular} onChange={(e) => setRegular(e.target.value)} /></Field>
        <Field label="Sale price (₹, optional)"><input className={fieldClass} inputMode="decimal" maxLength={10} value={sale} onChange={(e) => setSale(e.target.value)} /></Field>
      </div>
      <PhotoEditor label="Product photos" max={3} photos={entry.photos} onChange={(photos) => update({ photos })} upload={upload} media={media} onUploading={setUploading} />
      <div className="flex flex-wrap gap-x-4">
        <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-5 accent-emerald-900 focus-visible:outline-2" checked={entry.visible} onChange={(e) => update({ visible: e.target.checked })} /> Show on storefront</label>
        <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-5 accent-emerald-900 focus-visible:outline-2" checked={entry.available} onChange={(e) => update({ available: e.target.checked })} /> In stock</label>
      </div>
      {error && <p role="alert" className="font-semibold text-red-800">{error}</p>}
      <button className={`${primary} justify-self-end`} disabled={uploading} type="submit">Apply to draft</button>
    </form>
  </StoreDialog>
}

export default function WebsiteControl({ businessId, onClose }: { businessId: number; onClose: () => void }) {
  const endpoint = `/business/${businessId}/website`
  const [site, setSite] = useState<OwnerStore | null>(null)
  const [draft, setDraft] = useState<StoreDocument | null>(null)
  const [media, setMedia] = useState<OwnerStore["media"]>({})
  const [panel, setPanel] = useState<Panel>("Site details")
  const [name, setName] = useState("")
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(0)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [error, setError] = useState("")
  const [notice, setNotice] = useState("")
  const [editing, setEditing] = useState<Product | null>(null)
  const [confirm, setConfirm] = useState<"unpublish" | "leave" | "reload" | Product | null>(null)
  const back = useRef<HTMLButtonElement>(null)
  const workspace = useRef<HTMLDialogElement>(null)
  const slug = normalizeSlug(name)
  const dirty = Boolean(draft && site && JSON.stringify(draft) !== JSON.stringify(site.document))
  const pendingPublication = Boolean(site && (!site.publishedAt || Date.parse(site.draftUpdatedAt) > Date.parse(site.publishedAt)))
  const blocked = busy || uploading > 0
  const url = `https://perklyn.in/${site?.slug ?? slug}`
  const sync = (loaded: OwnerStore | null) => {
    setSite(loaded); setDraft(loaded?.document ?? null); setMedia(loaded?.media ?? {})
  }
  const load = async (signal?: AbortSignal) => {
    setLoading(true); setError(""); setFailed(false); setConflict(false)
    try {
      const data = await apiRequest<{ site: OwnerStore | null }>(endpoint, { signal, cache: "no-store" })
      if (!signal?.aborted) sync(data.site)
    } catch (error) {
      if (!signal?.aborted) { setFailed(true); setError(getError(error)) }
    } finally { if (!signal?.aborted) setLoading(false) }
  }
  useEffect(() => {
    const abort = new AbortController()
    void load(abort.signal)
    return () => abort.abort()
  }, [endpoint])
  useEffect(() => {
    const dialog = workspace.current
    dialog?.showModal()
    back.current?.focus()
    return () => dialog?.close()
  }, [])
  useEffect(() => {
    if (!site) return
    const abort = new AbortController()
    const timer = window.setInterval(() => {
      void apiRequest<SiteResult>(endpoint, { signal: abort.signal, cache: "no-store" }).then(({ site: current }) => {
        if (current?.revision === site.revision && !abort.signal.aborted) setMedia((previous) => ({ ...previous, ...current.media }))
      }).catch(() => {})
    }, 240_000)
    return () => { abort.abort(); window.clearInterval(timer) }
  }, [endpoint, site])
  useEffect(() => {
    if (!dirty) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault() }
    window.addEventListener("beforeunload", warn)
    return () => window.removeEventListener("beforeunload", warn)
  }, [dirty])
  const run = async (action: () => Promise<void>) => {
    setBusy(true); setError(""); setNotice("")
    try { await action() }
    catch (error) {
      setError(getError(error))
      setConflict((error as { body?: { code?: string } }).body?.code === "WEBSITE_CONFLICT")
    } finally { setBusy(false) }
  }
  const create = (event: FormEvent) => {
    event.preventDefault()
    void run(async () => {
      if (!slugSyntax(slug)) throw new Error("Use a name with 3–40 letters, numbers or hyphen-separated words.")
      const path = `${endpoint}/availability?slug=${encodeURIComponent(slug)}`
      const availability = await apiRequest<{ available: boolean; suggestions: string[] }>(path)
      setSuggestions(availability.suggestions)
      if (!availability.available) throw new Error("This website name is unavailable. Choose another.")
      const { site: loaded } = await apiRequest<SiteResult>(endpoint, json("POST", { name }))
      sync(loaded)
      setNotice("Website name reserved. Add your details before publishing.")
    })
  }
  const update = (patch: Partial<StoreDocument>) => setDraft((current) => current && ({ ...current, ...patch }))
  const save = (action: "draft" | "publish" | "unpublish") => void run(async () => {
    if (!site || !draft) return
    let saved = site
    if (action === "publish") publicStore(draft)
    if (action === "draft" || (action === "publish" && dirty)) {
      const document = parseStore(draft)
      saved = (await apiRequest<SiteResult>(`${endpoint}/draft`, json("PUT", { revision: site.revision, document }))).site
      sync(saved)
      if (action === "publish") setNotice("Draft saved.")
    }
    if (action !== "draft") {
      const { site: loaded } = await apiRequest<SiteResult>(`${endpoint}/${action}`, json("POST", { revision: saved.revision }))
      if (action === "unpublish" && dirty) { setSite(loaded); setMedia((previous) => ({ ...previous, ...loaded.media })) }
      else sync(loaded)
    }
    setConflict(false)
    setNotice(action === "draft" ? "Draft saved. Your public site has not changed." : action === "publish" ? "Your website is live." : "Website unpublished. Your draft and website name are kept.")
  })
  const upload: Upload = async (file) => {
    const base64 = await imageBase64(file)
    const response = await apiRequest<{ id: string; url: string }>(`${endpoint}/media`, json("POST", { base64 }))
    setMedia((previous) => ({ ...previous, [response.id]: response.url }))
    return { id: response.id, alt: "" }
  }
  const trackUpload = (uploading: boolean) => setUploading((count) => count + (uploading ? 1 : -1))
  const move = (i: number, delta: number) => {
    if (!draft) return
    const products = [...draft.products]
    const next = i + delta
    if (next < 0 || next >= products.length) return
    ;[products[i], products[next]] = [products[next], products[i]]
    update({ products })
  }
  const confirmation = typeof confirm === "object" && confirm ? "Remove product?" : confirm === "unpublish" ? "Unpublish website?" : confirm === "reload" ? "Reload saved draft?" : "Leave Website Control?"
  const leave = () => { if (!blocked) { if (dirty) setConfirm("leave"); else onClose() } }
  return <dialog ref={workspace} aria-labelledby="website-control-title" onCancel={(event) => { if (event.target === event.currentTarget) { event.preventDefault(); leave() } }} className="fixed inset-0 m-0 h-dvh max-h-none w-full max-w-none overflow-y-auto border-0 bg-[#f3f7f4] p-0 text-slate-950">
    <header className="border-b border-slate-300 bg-white">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-8">
        <button ref={back} className={button} disabled={blocked} onClick={leave}>← Back to business</button>
        <span className="text-sm font-bold text-emerald-900">Perklyn Storefronts</span>
      </div>
    </header>
    <main className="mx-auto max-w-7xl space-y-5 px-4 py-6 sm:px-8 sm:py-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div><p className="mb-1 text-sm font-bold uppercase tracking-widest text-emerald-800">Business website</p><h1 id="website-control-title" className="text-3xl font-bold sm:text-4xl">Website Control</h1><p className="mt-2 text-sm text-slate-700">Create a storefront, show your prices, and let customers contact you directly.</p></div>
        {site && <p className="rounded-full border border-emerald-800 bg-emerald-50 px-3 py-2 text-sm font-bold text-emerald-950">{site.publishedAt ? "Published" : "Draft"}{dirty && " · Unsaved changes"}</p>}
      </div>
      {error && <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-red-300 bg-red-50 p-3 text-sm font-semibold text-red-900">{error}{conflict && <button className={button} onClick={() => setConfirm("reload")}>Reload saved version</button>}</div>}
      {notice && <p role="status" className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-sm font-semibold text-emerald-950">{notice}</p>}
      {loading ? <p role="status" className={card}>Loading Website Control…</p> : failed ? <button className={primary} onClick={() => void load()}>Try again</button> : !site || !draft ?
        <form className={`${card} grid max-w-2xl gap-4`} onSubmit={create}>
          <h2 className="text-2xl font-bold">Name your website</h2>
          <Field label="Website name"><input className={fieldClass} value={name} required maxLength={80} placeholder="For example, Willow Market" onChange={(e) => { setName(e.target.value); setSuggestions([]); setError("") }} disabled={busy} /></Field>
          <p className="break-all rounded-xl bg-emerald-50 p-3 text-sm font-semibold text-emerald-950">perklyn.in/{slug || "your-store"}</p>
          <p className="text-sm text-slate-600">This link stays the same after creation. You can change the store’s display name later.</p>
          {suggestions.length > 0 && <div className="flex flex-wrap items-center gap-2"><span className="text-sm font-semibold">Try:</span>{suggestions.map((item) => <button type="button" key={item} className={button} disabled={busy} onClick={() => { setName(item); setError(""); setSuggestions([]) }}>{item}</button>)}</div>}
          <button className={`${primary} justify-self-start`} disabled={busy} type="submit">{busy ? "Checking name…" : "Create website"}</button>
        </form> : <>
          <section className={`${card} flex flex-wrap items-center justify-between gap-3`} aria-label="Website status and publishing">
            <div className="min-w-0">
              <p className="text-sm font-bold">Website link</p>
              <p className="mt-1 break-all text-sm text-emerald-900">{url}</p>
              {site.publishedAt && pendingPublication && <p className="mt-1 text-sm text-slate-700">Saved changes aren’t live yet.</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              {site.publishedAt && <a className={button} href={url} target="_blank" rel="noopener noreferrer">Open website</a>}
              <button className={button} onClick={() => void run(async () => { await navigator.clipboard.writeText(url); setNotice("Website link copied.") })} disabled={blocked}>Copy link</button>
              <button className={button} onClick={() => save("draft")} disabled={blocked || !dirty || conflict}>Save draft</button>
              {site.publishedAt && <button className={button} onClick={() => setConfirm("unpublish")} disabled={blocked || conflict}>Unpublish</button>}
              <button className={primary} onClick={() => save("publish")} disabled={blocked || conflict || (!dirty && !pendingPublication)}>{busy ? "Working…" : site.publishedAt ? "Publish changes" : "Publish website"}</button>
            </div>
          </section>
          <nav aria-label="Website sections" className="flex flex-wrap gap-2">
            {panels.map((tab) => <button key={tab} className={panel === tab ? primary : button} aria-pressed={panel === tab} onClick={() => { setPanel(tab); setNotice("") }} disabled={blocked}>{tab}</button>)}
          </nav>
          {panel === "Site details" && <section className={`${card} space-y-4`}>
            <div><h2 className="text-xl font-bold">Site details</h2><p className="mt-1 text-sm text-slate-600">These details are public once you publish. Add at least one contact method.</p></div>
            <div className="grid gap-4 sm:grid-cols-2">
              {([["name", "Display name", 80], ["headline", "Headline", 120], ["phone", "Public phone", 16], ["whatsapp", "Public WhatsApp", 16]] as const).map(([key, label, max]) =>
                <Field key={key} label={label} detail={key === "phone" || key === "whatsapp" ? "Include country code, e.g. +919876543210." : undefined}><input className={fieldClass} maxLength={max} type={key === "phone" || key === "whatsapp" ? "tel" : "text"} value={draft[key]} onChange={(e) => update({ [key]: e.target.value })} /></Field>)}
              {([["description", "Store description", 1000], ["address", "Public address", 300], ["hours", "Opening hours", 250]] as const).map(([key, label, max]) =>
                <Field key={key} label={label}><textarea className={fieldClass} rows={3} maxLength={max} value={draft[key]} onChange={(e) => update({ [key]: e.target.value })} /></Field>)}
              <Field label="Accent color"><select className={fieldClass} value={draft.accent} onChange={(e) => update({ accent: e.target.value as StoreDocument["accent"] })}>{accents.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></Field>
              {(["logo", "hero"] as const).map((key) => <PhotoEditor key={key} label={key === "logo" ? "Store logo" : "Cover photo"} max={1} photos={draft[key] ? [draft[key]] : []} media={media} upload={upload} onUploading={trackUpload} onChange={(photos) => update({ [key]: photos[0] ?? null })} />)}
            </div>
          </section>}
          {panel === "Products" && <section className={`${card} space-y-4`}>
            <div className="flex flex-wrap justify-between gap-3">
              <div><h2 className="text-xl font-bold">Products</h2><p className="mt-1 text-sm text-slate-600">{draft.products.length} of {maxProducts} products · Separate from Billing / POS</p></div>
              <button className={primary} disabled={blocked || draft.products.length >= maxProducts} onClick={() => setEditing({ id: crypto.randomUUID(), name: "", description: "", category: "", price: 0, salePrice: null, photos: [], available: true, visible: true })}>Add product</button>
            </div>
            {draft.products.length === 0 && <p className="rounded-xl border border-dashed border-slate-400 p-4 text-sm text-slate-700">Add your first product to start building your catalog.</p>}
            <ul className="space-y-2">{draft.products.map((product, i) => <li key={product.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-300 p-3">
              <div className="flex min-w-0 items-center gap-3">
                <div className="size-14 shrink-0 overflow-hidden rounded-lg"><StorePhoto photo={product.photos[0]} media={media} /></div>
                <div className="min-w-0"><strong className="break-words">{product.name}</strong><p className="text-sm text-slate-700">{money(product.salePrice ?? product.price)} · {product.visible ? product.available ? "In stock" : "Sold out" : "Hidden"}</p></div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button className={button} disabled={blocked || i === 0} aria-label={`Move ${product.name} up`} onClick={() => move(i, -1)}>↑</button>
                <button className={button} disabled={blocked || i === draft.products.length - 1} aria-label={`Move ${product.name} down`} onClick={() => move(i, 1)}>↓</button>
                <button className={button} disabled={blocked} aria-label={`${product.visible ? "Hide" : "Show"} ${product.name}`} onClick={() => update({ products: draft.products.map((item) => item.id === product.id ? { ...item, visible: !item.visible } : item) })}>{product.visible ? "Hide" : "Show"}</button>
                <button className={button} disabled={blocked} aria-label={`Edit ${product.name}`} onClick={() => setEditing(product)}>Edit</button>
                <button className={button} disabled={blocked} aria-label={`Remove ${product.name}`} onClick={() => setConfirm(product)}>Remove</button>
              </div>
            </li>)}</ul>
          </section>}
          {panel === "Templates" && <section className={`${card} space-y-4`}>
            <div><h2 className="text-xl font-bold">Choose a template</h2><p className="mt-1 text-sm text-slate-600">Switch layouts without losing products, photos, or your website link.</p></div>
            <div className="grid gap-3 md:grid-cols-3">{templates.map((item) => <button type="button" key={item.id} aria-pressed={draft.template === item.id} onClick={() => update({ template: item.id })} className={`rounded-2xl border-2 p-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-800 ${draft.template === item.id ? "border-emerald-900 bg-emerald-50" : "border-slate-300 bg-white hover:border-emerald-800"}`}>
              <div className={`grid h-32 content-center gap-2 rounded-xl p-4 ${item.id === "boutique" ? "bg-rose-100" : "bg-emerald-100"}`} aria-hidden="true">
                <div className={`rounded-md bg-white ${item.id === "compact" ? "h-4 w-2/3" : item.id === "boutique" ? "h-14 w-full" : "h-9 w-full"}`} />
                <div className={`grid gap-2 ${item.id === "classic" ? "grid-cols-3" : item.id === "boutique" ? "grid-cols-2" : ""}`}>
                  {Array.from({ length: item.id === "boutique" ? 2 : 3 }, (_, index) => <div key={index} className={`rounded-md bg-white ${item.id === "compact" ? "h-3" : "h-7"}`} />)}
                </div>
              </div>
              <p className="mt-3 flex flex-wrap items-center justify-between gap-2 font-bold">{item.name}{draft.template === item.id && <span className="text-sm text-emerald-950">Selected</span>}</p>
              <p className="mt-1 text-sm text-slate-700">{item.description}</p>
            </button>)}</div>
          </section>}
          {panel === "Preview" && <section className="overflow-hidden rounded-3xl border border-slate-300 bg-white">
            <p className="border-b border-slate-300 bg-emerald-50 px-4 py-3 text-sm font-bold text-emerald-950">Private preview · Not visible to visitors until published</p>
            <StoreRenderer key={draft.template} view={{ document: draft, media, mediaExpiresAt: site.mediaExpiresAt }} />
          </section>}
        </>}
    </main>
    {editing && draft && <ProductEditor key={editing.id} product={editing} media={media} upload={upload} onClose={() => setEditing(null)} onSave={(entry) => {
      update({ products: draft.products.some((item) => item.id === entry.id) ? draft.products.map((item) => item.id === entry.id ? entry : item) : [...draft.products, entry] })
      setEditing(null)
    }} />}
    {confirm && <StoreDialog title={confirmation} onClose={() => setConfirm(null)} actions={<button className={primary} onClick={() => {
      setConfirm(null)
      if (confirm === "leave") onClose()
      else if (confirm === "reload") void load()
      else if (confirm === "unpublish") save("unpublish")
      else if (draft) update({ products: draft.products.filter((item) => item.id !== confirm.id) })
    }}>Confirm</button>}>
      <p>{confirm === "unpublish" ? "Visitors won’t be able to open your store. You can publish again at the same link." : typeof confirm === "object" ? `“${confirm.name}” will be removed from your draft. Publish changes to remove it from the public site.` : "Unsaved changes will be discarded."}</p>
    </StoreDialog>}
  </dialog>
}
