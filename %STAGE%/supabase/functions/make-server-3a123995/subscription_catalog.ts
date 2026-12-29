export const billingIntervals = ["monthly", "annual"] as const
export type BillingInterval = typeof billingIntervals[number]

export const planFeatures = {
  points: "Issue points manually",
  rfid: "RFID cards",
  nfc: "NFC cards",
  rewards: "Manage rewards",
  card: "Edit loyalty card",
  connect: "Connect+",
  broadcast: "Send notifications",
  billing: "Billing & POS",
  website: "Website Control",
  beacon: "Bluetooth beacon",
  accounts: "Accounting",
  custom: "Request free custom features",
} as const
export type PlanFeature = keyof typeof planFeatures
const essentials = ["points", "rfid", "nfc", "rewards", "card", "connect"] as const
const proFeatures = [...essentials, "broadcast", "billing", "website", "accounts"] as const
export type PlanSettings = {
  slug: string
  name: string
  description: string
  monthly: number
  annual: number
  supportLimit: number
  entitlements: readonly PlanFeature[]
  available?: BillingInterval[]
}
export const subscriptionCatalog = [
  {
    slug: "starter",
    name: "Base",
    description: "Start a loyalty program and make every visit count.",
    monthly: 29900,
    annual: 269900,
    supportLimit: 2,
    entitlements: essentials,
  },
  {
    slug: "pro",
    name: "Pro",
    description: "Run checkout and loyalty together from one place.",
    monthly: 60000,
    annual: 549900,
    supportLimit: 5,
    entitlements: proFeatures,
  },
  {
    slug: "max",
    name: "Max",
    description: "Manage more of your business and stay connected to customers.",
    monthly: 89900,
    annual: 849900,
    supportLimit: 7,
    entitlements: [...proFeatures, "beacon", "custom"],
  },
] as const

export const catalogPlan = (slug: unknown) => subscriptionCatalog.find((plan) => plan.slug === slug)
export const catalogInterval = (interval: unknown): interval is BillingInterval =>
  interval === "monthly" || interval === "annual"

export const matchesCatalogPrice = (plan: PlanSettings, interval: unknown, currency: unknown, amount: unknown) =>
  catalogInterval(interval) && currency === "INR" && plan[interval] === Number(amount)

export const readPlanSettings = (row: any): PlanSettings | null => {
  const plan = catalogPlan(row?.slug)
  if (!plan || !Number.isInteger(row.monthly_support_limit)) return null
  return {
    ...plan, name: row.name, description: row.description,
    monthly: Number(row.draft_monthly_paise), annual: Number(row.draft_annual_paise),
    supportLimit: row.monthly_support_limit,
    entitlements: (Object.keys(planFeatures) as PlanFeature[]).filter((key) => row.entitlements?.includes(key)),
  }
}
