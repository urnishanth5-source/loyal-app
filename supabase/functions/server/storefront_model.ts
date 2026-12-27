export const reservedSlugs = ["admin", "api", "assets", "icons", "pricing", "download", "dowload", "organization", "delete-account", "delete-account-request", "privacy-policy"] as const
export const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const normalizeSlug = (name: string) => name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")
export const slugSyntax = (slug: string) => slug.length >= 3 && slug.length <= 40 && slugPattern.test(slug)
export const validSlug = (slug: string) => slugSyntax(slug) && !reservedSlugs.some((name) => name === slug)
export const storefrontPath = (pathname: string) => {
  const path = pathname.replace(/\/+$/, "")
  return path.startsWith("/") && validSlug(path.slice(1)) ? path.slice(1) : null
}
export const templates = [
  { id: "classic", name: "Classic Grid", description: "An inviting hero and a clean grid of product cards." },
  { id: "boutique", name: "Boutique", description: "Big photography and an editorial product layout." },
  { id: "compact", name: "Compact Catalog", description: "A short header and a scannable list of prices." },
] as const
export const accents = [
  { id: "forest", name: "Forest", color: "#175548", soft: "#e7f2eb" },
  { id: "plum", name: "Plum", color: "#67285b", soft: "#f5eaf1" },
  { id: "ocean", name: "Ocean", color: "#184c7c", soft: "#e7f1fa" },
  { id: "clay", name: "Clay", color: "#8c3623", soft: "#fbede5" },
] as const
export const maxProducts = 250
export const maxMedia = maxProducts * 6 + 62 // Draft + published copies, plus in-progress uploads.
export const maxImageBytes = 700_000
export const money = (paise: number) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", minimumFractionDigits: 2 }).format(paise / 100)
export const phonePattern = /^\+[1-9]\d{7,14}$/
export type Photo = { id: string; alt: string }
export type Product = { id: string; name: string; description: string; category: string; price: number; salePrice: number | null; photos: Photo[]; visible: boolean; available: boolean }
export type StoreDocument = {
  name: string; headline: string; description: string; phone: string; whatsapp: string;
  address: string; hours: string; template: typeof templates[number]["id"]; accent: typeof accents[number]["id"];
  logo: Photo | null; hero: Photo | null; products: Product[];
}
export type StoreView = { document: StoreDocument; media: Record<string, string>; mediaExpiresAt: number }
export type OwnerStore = StoreView & { slug: string; revision: number; publishedAt: string | null; draftUpdatedAt: string }
export const emptyStore = (name = ""): StoreDocument => ({ name, headline: "", description: "", phone: "", whatsapp: "", address: "", hours: "", template: "classic", accent: "forest", logo: null, hero: null, products: [] })
export const mediaIds = (doc: StoreDocument) => [...new Set([doc.logo?.id, doc.hero?.id, ...doc.products.flatMap((p) => p.photos.map((photo) => photo.id))].filter((id): id is string => !!id))]
export const whatsappLink = (phone: string, name?: string) => `https://wa.me/${phone.slice(1)}?text=${encodeURIComponent(name ? `Hello, I’d like to ask about ${name}.` : "Hello, I’d like to ask about your store.")}`

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid website details.")
  return value as Record<string, unknown>
}
const text = (value: unknown, max: number, label: string, required = false) => {
  const cleaned = typeof value === "string" ? value.trim() : ""
  if (typeof value !== "string" || cleaned.length > max || (required && !cleaned))
    throw new Error(`${label} ${required ? "is required and " : ""}must be at most ${max} characters.`)
  return cleaned
}
const id = (value: unknown) => {
  if (typeof value !== "string" || !uuid.test(value)) throw new Error("Invalid product or photo reference.")
  return value
}
const photo = (value: unknown): Photo => {
  const entry = record(value)
  return { id: id(entry.id), alt: text(entry.alt, 150, "Photo description") }
}
const price = (value: unknown) => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 999_999_999) throw new Error("Enter a valid INR price up to ₹99,99,999.99.")
  return value
}
export function parseStore(value: unknown, publish = false): StoreDocument {
  const raw = record(value)
  const template = templates.find((option) => option.id === raw.template)
  const accent = accents.find((option) => option.id === raw.accent)
  if (!template || !accent) throw new Error("Select a valid template and accent.")
  const phone = text(raw.phone, 16, "Phone")
  const whatsapp = text(raw.whatsapp, 16, "WhatsApp")
  if ([phone, whatsapp].some((number) => number && !phonePattern.test(number)))
    throw new Error("Enter contact numbers with country code, such as +919876543210.")
  if (publish && !phone && !whatsapp) throw new Error("Add a public phone or WhatsApp number before publishing.")
  if (!Array.isArray(raw.products) || raw.products.length > maxProducts) throw new Error(`Add at most ${maxProducts} products.`)
  const seen = new Set<string>()
  const products = raw.products.map((value): Product => {
    const entry = record(value)
    const key = id(entry.id)
    if (seen.has(key)) throw new Error("Duplicate product.")
    seen.add(key)
    if (!Array.isArray(entry.photos) || entry.photos.length > 3 || typeof entry.visible !== "boolean" || typeof entry.available !== "boolean")
      throw new Error("Check product visibility, availability, and photos (maximum 3).")
    const regular = price(entry.price)
    const salePrice = entry.salePrice === null ? null : price(entry.salePrice)
    if (salePrice !== null && (salePrice >= regular || salePrice === 0)) throw new Error("Sale price must be greater than zero and lower than the regular price.")
    return { id: key, name: text(entry.name, 100, "Product name", true), description: text(entry.description, 1000, "Product description"), category: text(entry.category, 60, "Category"), price: regular, salePrice, photos: entry.photos.map(photo), visible: entry.visible, available: entry.available }
  })
  return {
    name: text(raw.name, 80, "Display name", publish), headline: text(raw.headline, 120, "Headline"), description: text(raw.description, 1000, "Store description"),
    phone, whatsapp, address: text(raw.address, 300, "Address"), hours: text(raw.hours, 250, "Opening hours"), template: template.id, accent: accent.id,
    logo: raw.logo === null ? null : photo(raw.logo), hero: raw.hero === null ? null : photo(raw.hero), products,
  }
}
export const publicStore = (draft: unknown): StoreDocument => {
  const clean = parseStore(draft, true)
  return { ...clean, products: clean.products.filter((product) => product.visible) }
}
export const imageType = (b: Uint8Array) => {
  const match = (offset: number, text: string) => [...text].every((ch, i) => b[offset + i] === ch.charCodeAt(0))
  if (b[0] === 255 && b[1] === 216 && b[2] === 255) return "image/jpeg"
  if (b[0] === 137 && match(1, "PNG\r\n") && b[6] === 26 && b[7] === 10) return "image/png"
  if (match(0, "RIFF") && match(8, "WEBPVP8")) return "image/webp"
  return null
}
