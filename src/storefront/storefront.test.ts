import { describe, expect, it } from "vitest"
import { emptyStore, imageType, normalizeSlug, parseStore, publicStore, storefrontPath, validSlug, whatsappLink } from "../../supabase/functions/server/storefront_model"

const product = { id: "dbe20ae4-aa0b-4c56-9751-2c1218cdfade", name: "Olive oil", price: 23550, salePrice: 19999, description: "", category: "Pantry", photos: [], available: false, visible: true }
const store = { ...emptyStore("Market"), whatsapp: "+919876543210", products: [product] }

describe("storefronts", () => {
  it("normalizes names and leaves application and static routes untouched", () => {
    expect(normalizeSlug("  Willow & Market  ")).toBe("willow-market")
    expect(storefrontPath("/willow-market/")).toBe("willow-market")
    for (const path of ["/admin", "/pricing", "/dowload", "/download", "/organization", "/delete-account-request", "/delete-account", "/privacy-policy", "/assets", "/icons", "/api", "/sw.js", "/assets/some-file.js", "/foo--bar"]) expect(storefrontPath(path)).toBeNull()
    expect(validSlug("market-21")).toBe(true)
    expect(validSlug("a".repeat(41))).toBe(false)
  })
  it("keeps only public fields and visible products, without changing sold-out state or price", () => {
    const document = publicStore({ ...store, internal: "private", products: [{ ...product, privateCost: 123 }, { ...product, id: "b7a775e2-e2ba-4528-8779-80a5afd6932e", visible: false }] })
    expect(document.products).toEqual([product])
    expect(document).not.toHaveProperty("internal")
    expect(document.products[0]).not.toHaveProperty("privateCost")
  })
  it("allows a draft without contact details but validates publication and product prices", () => {
    expect(parseStore(emptyStore()).phone).toBe("")
    expect(() => publicStore(emptyStore("Market"))).toThrow(/phone or WhatsApp/)
    expect(() => parseStore({ ...store, whatsapp: "09876543210" })).toThrow(/country code/)
    expect(() => parseStore({ ...store, products: [{ ...product, salePrice: product.price }] })).toThrow(/Sale price/)
    expect(() => parseStore({ ...store, products: [product, product] })).toThrow(/Duplicate/)
  })
  it("encodes contact links and rejects nonraster bytes", () => {
    const link = new URL(whatsappLink(store.whatsapp, "Pencils & paper"))
    expect(link.pathname).toBe("/919876543210")
    expect(link.searchParams.get("text")).toContain("Pencils & paper")
    expect(imageType(new TextEncoder().encode("<svg>"))).toBe(null)
    expect(imageType(new Uint8Array([255, 216, 255, 4]))).toBe("image/jpeg")
  })
})
