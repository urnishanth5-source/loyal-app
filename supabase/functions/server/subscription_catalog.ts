export const billingIntervals = ["monthly", "annual"] as const
export type BillingInterval = typeof billingIntervals[number]
export const freeSignupPlan = "free"

export const subscriptionCatalog = [
  {
    slug: "starter",
    name: "Starter",
    description: "Start a loyalty program and make every visit count.",
    monthly: 2000,
    annual: 20000,
    entitlements: ["loyalty"],
    features: ["Loyalty points and rewards", "Customer and membership tracking"],
  },
  {
    slug: "pro",
    name: "Pro",
    description: "Run checkout and loyalty together from one place.",
    monthly: 4000,
    annual: 40000,
    entitlements: ["loyalty", "billing"],
    features: ["Everything in Starter", "GST billing and POS", "Product catalog and stock tracking"],
  },
  {
    slug: "max",
    name: "Max",
    description: "Manage more of your business and stay connected to customers.",
    monthly: 7000,
    annual: 70000,
    entitlements: ["loyalty", "billing", "accounts", "nfc", "rfid", "broadcast"],
    features: ["Everything in Pro", "Accounts workspace", "NFC and RFID loyalty cards", "Customer broadcasts"],
  },
] as const

export const catalogPlan = (slug: unknown) => subscriptionCatalog.find((plan) => plan.slug === slug)
export const catalogInterval = (interval: unknown): interval is BillingInterval =>
  interval === "monthly" || interval === "annual"

export const matchesCatalogPrice = (slug: unknown, interval: unknown, currency: unknown, cents: unknown) => {
  const plan = catalogPlan(slug)
  return Boolean(plan && catalogInterval(interval) && currency === "USD" && plan[interval] === Number(cents))
}
