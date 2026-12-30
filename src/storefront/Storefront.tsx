import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { projectId, publicAnonKey } from "../../utils/supabase/info"
import { accents, money, whatsappLink, type Photo, type Product, type StoreView } from "../../supabase/functions/server/storefront_model"

const control = "inline-flex min-h-11 items-center justify-center rounded-xl px-4 py-2 text-sm font-bold focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-current"
export const fieldClass = "min-h-11 w-full rounded-xl border border-slate-400 bg-white px-3 py-2 text-sm text-slate-950 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-800"

export function StorePhoto({ photo, media, className = "" }: { photo?: Photo | null; media: StoreView["media"]; className?: string }) {
  const source = photo && media[photo.id]
  const [failed, setFailed] = useState<string | null>(null)
  if (source && source !== failed) return <img src={source} alt={photo.alt} loading="lazy" onError={() => setFailed(source)} className={`block h-full w-full object-cover ${className}`} />
  return <span className={`relative grid h-full w-full place-items-center overflow-hidden bg-[var(--store-soft,#e7f2eb)] text-[var(--store-accent,#175548)] ${className}`} role="img" aria-label={photo?.alt || "Store photo unavailable"}>
    <svg aria-hidden="true" viewBox="0 0 120 80" className="h-3/5 max-h-28 w-3/5 max-w-40" fill="none">
      <path d="M11 65 42 28l20 23 14-15 33 29H11Z" fill="currentColor" opacity=".19" />
      <path d="M11 65 42 28l20 23 14-15 33 29H11Z" stroke="currentColor" strokeWidth="1.5" />
      <circle cx="83" cy="22" r="8" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  </span>
}

export function StoreDialog({ title, children, onClose, actions }: { title: string; children: ReactNode; onClose: () => void; actions?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const labelId = useId()
  useEffect(() => {
    const dialog = ref.current
    const trigger = window.document.activeElement instanceof HTMLElement ? window.document.activeElement : null
    dialog?.showModal()
    return () => { dialog?.close(); trigger?.focus() }
  }, [])
  return <dialog ref={ref} aria-labelledby={labelId} onCancel={(event) => { event.preventDefault(); onClose() }} className="fixed inset-0 z-50 m-auto max-h-[90dvh] w-[min(92vw,42rem)] overflow-y-auto rounded-3xl border border-slate-200 bg-white p-0 text-slate-950 shadow-2xl backdrop:bg-slate-950/60">
    <div className="sticky top-0 z-10 flex items-center justify-between gap-4 border-b border-slate-200 bg-white p-4 sm:px-6">
      <h2 id={labelId} className="break-words text-lg font-bold">{title}</h2>
      <button autoFocus className={`${control} border border-slate-400`} type="button" onClick={onClose}>Close</button>
    </div>
    <div className="space-y-4 p-4 sm:p-6">{children}</div>
    {actions && <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200 p-4 sm:px-6">{actions}</div>}
  </dialog>
}

function Contact({ phone, whatsapp, product }: { phone: string; whatsapp: string; product?: string }) {
  return <div className="flex flex-wrap gap-2">
    {whatsapp && <a href={whatsappLink(whatsapp, product)} target="_blank" rel="noopener noreferrer" className={`${control} bg-[var(--store-accent,#175548)] text-white hover:brightness-90`}>WhatsApp</a>}
    {phone && <a href={`tel:${phone}`} className={`${control} border border-[var(--store-accent,#175548)] bg-white text-[var(--store-accent,#175548)] hover:bg-slate-50`}>Call store</a>}
  </div>
}

function Price({ product }: { product: Product }) {
  return <span className="flex flex-wrap items-baseline gap-x-2 tabular-nums">
    <strong className="text-base text-[var(--store-accent,#175548)]">{money(product.salePrice ?? product.price)}</strong>
    {product.salePrice !== null && <del className="text-sm text-slate-600"><span className="sr-only">Regular price </span>{money(product.price)}</del>}
  </span>
}

export function StoreRenderer({ view }: { view: StoreView }) {
  const { document: store, media } = view
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState("")
  const [selected, setSelected] = useState<string | null>(null)
  const colors = accents.find((item) => item.id === store.accent) ?? accents[0]
  const style = { "--store-accent": colors.color, "--store-soft": colors.soft } as CSSProperties
  const compact = store.template === "compact"
  const boutique = store.template === "boutique"
  const products = store.products.filter((item) => item.visible)
  const categories = [...new Set(products.map((item) => item.category).filter(Boolean))].sort((a, b) => a.localeCompare(b))
  const filter = categories.includes(category) ? category : ""
  const listing = products.filter((item) => (!filter || item.category === filter) && `${item.name} ${item.category} ${item.description}`.toLowerCase().includes(query.trim().toLowerCase()))
  const product = products.find((item) => item.id === selected)
  return <div style={style} className={`min-w-0 bg-white text-slate-950 ${boutique ? "bg-[#fffaf2]" : ""}`}>
    <header className="border-b border-slate-200">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-8">
        <div className="flex min-w-0 items-center gap-3">
          {store.logo && <div className="size-11 shrink-0 overflow-hidden rounded-xl"><StorePhoto photo={store.logo} media={media} /></div>}
          <strong className="break-words text-lg">{store.name || "Your store"}</strong>
        </div>
        <Contact phone={store.phone} whatsapp={store.whatsapp} />
      </div>
    </header>
    <div className="mx-auto max-w-7xl px-4 py-6 sm:px-8 sm:py-8">
      <section className={`grid items-stretch overflow-hidden ${compact ? "border-b border-slate-300 pb-6" : "rounded-3xl bg-[var(--store-soft)]"} ${!compact && (boutique || store.hero) ? "md:grid-cols-[1fr_1fr]" : ""}`}>
        <div className={`min-w-0 ${compact ? "" : "p-6 sm:p-10 lg:p-14"}`}>
          <p className="mb-3 text-sm font-bold uppercase tracking-[.16em] text-[var(--store-accent)]">{compact ? "Price list" : boutique ? "The collection" : "Welcome to our store"}</p>
          <h1 className={`break-words font-bold leading-tight ${compact ? "text-3xl" : boutique ? "font-serif text-4xl sm:text-6xl" : "text-4xl sm:text-5xl"}`}>{store.headline || store.name || "Your store"}</h1>
          {store.headline && <p className="mt-2 break-words text-sm font-semibold text-[var(--store-accent)]">{store.name}</p>}
          {store.description && <p className="mt-3 max-w-xl whitespace-pre-line break-words text-base text-slate-700">{store.description}</p>}
        </div>
        {(store.hero || (boutique && !compact)) && <div className={`min-w-0 overflow-hidden ${compact ? "mt-4 h-32 rounded-xl" : "h-56 md:h-full md:min-h-64"}`}><StorePhoto photo={store.hero} media={media} /></div>}
      </section>
      <section className="mt-7 sm:mt-10" aria-label="Products">
        <div className="mb-4 flex flex-wrap items-end justify-between gap-4">
          <div><h2 className={`text-2xl font-bold ${boutique ? "font-serif sm:text-3xl" : ""}`}>{boutique ? "Shop the collection" : "Products"}</h2><p className="mt-1 text-sm text-slate-600" aria-live="polite">{listing.length} {listing.length === 1 ? "product" : "products"}</p></div>
          {products.length > 0 && <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            <input className={`${fieldClass} sm:w-52`} type="search" aria-label="Search products" placeholder="Search products" value={query} onChange={(e) => setQuery(e.target.value)} />
            {categories.length > 0 && <select className={`${fieldClass} sm:w-44`} aria-label="Filter by category" value={filter} onChange={(e) => setCategory(e.target.value)}>
              <option value="">All categories</option>{categories.map((item) => <option key={item}>{item}</option>)}
            </select>}
          </div>}
        </div>
        {listing.length === 0 ? <div className="rounded-2xl border border-dashed border-slate-400 px-4 py-10 text-center text-slate-700">{products.length ? "No products match your search." : "Products coming soon."}</div>
          : <ul className={`grid gap-3 ${compact ? "" : boutique ? "sm:grid-cols-2" : "sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"}`}>
            {listing.map((item) => <li key={item.id} className="min-w-0">
              <button type="button" onClick={() => setSelected(item.id)} aria-label={`View ${item.name}`} className={`group h-full w-full overflow-hidden rounded-2xl border border-slate-300 bg-white text-left hover:border-[var(--store-accent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--store-accent)] ${compact ? "flex items-center gap-3 p-3" : "flex flex-col"}`}>
                <span className={`block shrink-0 overflow-hidden ${compact ? "size-16 rounded-lg sm:size-20" : boutique ? "aspect-[16/10] w-full" : "aspect-[4/3] w-full"}`}><StorePhoto photo={item.photos[0]} media={media} /></span>
                <span className={`flex min-w-0 flex-1 flex-col gap-1 ${compact ? "pr-1" : "p-4"}`}>
                  {item.category && <span className="break-words text-sm text-slate-600">{item.category}</span>}
                  <span className={`break-words font-bold ${boutique ? "font-serif text-xl" : "text-base"}`}>{item.name}</span>
                  <Price product={item} />
                  {!item.available && <span className="text-sm font-semibold text-slate-700">Sold out</span>}
                </span>
              </button>
            </li>)}
          </ul>}
      </section>
      <footer className="mt-10 flex flex-wrap justify-between gap-4 border-t border-slate-200 py-6 text-sm text-slate-700">
        <div className="min-w-0 space-y-1">
          <strong className="break-words text-slate-950">{store.name}</strong>
          {store.address && <p className="whitespace-pre-line break-words">{store.address}</p>}
          {store.hours && <p className="whitespace-pre-line break-words">{store.hours}</p>}
        </div>
        <Contact phone={store.phone} whatsapp={store.whatsapp} />
      </footer>
    </div>
    {product && <StoreDialog title={product.name} onClose={() => setSelected(null)}>
      <div style={style} className="space-y-4">
        {product.photos.length > 0 && <div className={`grid gap-2 ${product.photos.length > 1 ? "sm:grid-cols-2" : ""}`}>
          {product.photos.map((photo) => <div className="aspect-[4/3] overflow-hidden rounded-xl" key={photo.id}><StorePhoto photo={photo} media={media} /></div>)}
        </div>}
        <Price product={product} />
        {!product.available && <p className="font-semibold text-slate-700">Sold out</p>}
        {product.description && <p className="whitespace-pre-line break-words text-slate-700">{product.description}</p>}
        <Contact phone={store.phone} whatsapp={store.whatsapp} product={product.name} />
      </div>
    </StoreDialog>}
  </div>
}

export default function Storefront({ slug }: { slug: string }) {
  const [view, setView] = useState<StoreView | null>(null)
  const [state, setState] = useState<"loading" | "available" | "unavailable" | "error">("loading")
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const abort = new AbortController()
    let timer: number | undefined
    const load = async () => {
      try {
        const res = await fetch(`https://${projectId}.supabase.co/functions/v1/make-server-3a123995/storefront/${encodeURIComponent(slug)}`, {
          headers: { Authorization: `Bearer ${publicAnonKey}` }, cache: "no-store", signal: abort.signal,
        })
        if (abort.signal.aborted) return
        if (res.status === 404) { setView(null); setState("unavailable"); return }
        if (!res.ok) throw new Error("Unavailable")
        const loaded = await res.json() as StoreView
        if (abort.signal.aborted) return
        setView(loaded)
        setState("available")
        timer = window.setTimeout(load, Math.max(30_000, loaded.mediaExpiresAt - Date.now() - 60_000))
      } catch {
        if (!abort.signal.aborted) { setView(null); setState("error") }
      }
    }
    void load()
    return () => { abort.abort(); window.clearTimeout(timer) }
  }, [slug, attempt])
  useEffect(() => {
    if (view) {
      document.title = `${view.document.name} | Perklyn`
      document.querySelector('meta[name="description"]')?.setAttribute("content", view.document.description || `Browse products from ${view.document.name}.`)
    } else if (state !== "loading") document.title = "Store unavailable | Perklyn"
  }, [view, state])
  return <main className="min-h-dvh bg-white text-slate-950">
    {view ? <StoreRenderer view={view} /> : <div className="mx-auto grid min-h-[65dvh] max-w-xl content-center gap-4 px-6 text-center" role="status">
      <p className="text-sm font-bold uppercase tracking-widest text-emerald-800">Perklyn Storefronts</p>
      <h1 className="text-3xl font-bold">{state === "loading" ? "Opening store…" : "Store unavailable"}</h1>
      {state === "unavailable" && <p>This store isn’t available right now.</p>}
      {state === "error" && <button className={`${control} justify-self-center bg-emerald-900 text-white`} onClick={() => { setState("loading"); retry((n) => n + 1) }}>Try again</button>}
    </div>}
  </main>
}
