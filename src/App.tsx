import {
  FormEvent,
  ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import QRCode from "qrcode"
import { useAppTheme } from "./AppChrome"
import { apiRequest, checkWorkerAvailability, createWorkerRequest, readBusinessSignInHint, readWorkerToken, rememberBusinessSignIn, setWorkerToken, supabase, workerLogin } from "./supabase"
import { readRewardCoupon, type RewardCoupon } from "../supabase/functions/server/reward_coupon"
import { WorkerAccessSettings, WorkerHistory, WorkerLoginForm, WorkerPoints, staffButton, staffInput, staffLabel, staffPrimary, type WorkerLoginDetails, type WorkerSession } from "./WorkerAccess"
import BillingWorkspace from "./BillingWorkspace"
import WebsiteControl from "./storefront/WebsiteControl"
import ConnectPlus from "./ConnectPlus"
import CustomerInsights from "./CustomerInsights"
import { InlineLoading, useForegroundOperation, useLoading, useScreenLoading } from "./loading/PerklynLoading"
import { SIGN_IN_MINIMUM_MS } from "./loading/progress"
import { deliveryStatusLabel, RewardDeliveryForm, RewardDeliveryInbox, type DeliveryReceipt, type DeliverySummary } from "./RewardDelivery"
import AccountsWorkspace from "./billing/AccountsWorkspace"
import { billingIntervals, catalogInterval, catalogPlan, planFeatures, subscriptionCatalog, type BillingInterval, type PlanSettings } from "../supabase/functions/server/subscription_catalog"
import BusinessSupport from "./BusinessSupport"
import { openCashfree, type CashfreeCheckout, type CashfreeKind } from "./cashfreeCheckout"
import { countryCallingCodes } from "./countryCallingCodes"
import {
  currentDeviceIsSubscribed,
  getNotificationPermission,
  isPushSupported,
  NotificationCampaign,
  NotificationPreferences,
  PerklynNotification,
  subscribeCurrentDevice,
  unsubscribeCurrentDevice,
} from "./notifications"
import {
  captureNfcToken,
  claimNfcPoints,
  clearNfcToken,
  getNfcToken,
  NfcClaimPreview,
  previewNfcClaim,
  supportsNfcWriting,
  writeNfcUrl,
} from "./nfc"

type Portal = "signin" | "business" | "customer"
const ownerApiRequest = apiRequest
type Role = "customer" | "business"
type SubscriptionTier = {
  id: string
  slug: string
  name: string
  description: string
  entitlements: string[]
  annualBillingMonths?: number
  prices: {
    id: string
    interval: "monthly" | "annual"
    amountPaise: number
    currency: string
  }[]
}
const formatSubscriptionPrice = (minorUnits: number, currency = "INR") =>
  new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(minorUnits / 100)
const requestedPlan = () => {
  const params = new URLSearchParams(window.location.search)
  const plan = catalogPlan(params.get("plan"))
  const interval = params.get("interval")
  return plan && catalogInterval(interval) ? { slug: plan.slug, interval } : null
}
const inrTiers = (tiers: SubscriptionTier[]) => tiers
  .map((tier) => ({ ...tier, prices: tier.prices.filter((price) => price.currency === "INR") }))
  .filter((tier) => tier.prices.length > 0)
const paidSignupKey = "perklyn-cashfree-signup-token"
const businessCheckoutKey = (id: number) => `perklyn-cashfree-business-${id}`
const cashfreeReturnFlow = () => new URLSearchParams(window.location.search).get("cashfree_return")
const cashfreeReturnRef = () => new URLSearchParams(window.location.search).get("cashfree_ref") ?? ""
const clearCashfreeReturn = () => {
  const url = new URL(window.location.href)
  url.searchParams.delete("cashfree_return")
  url.searchParams.delete("cashfree_ref")
  for (const key of ["payment_id", "subscription_id", "status", "session_id"]) url.searchParams.delete(key)
  window.history.replaceState(window.history.state, "", url)
}

function CashfreePaymentOption({ interval, kind, change }: { interval?: BillingInterval; kind: CashfreeKind; change: (kind: CashfreeKind) => void }) {
  if (!interval) return null
  return <div className="grid gap-2">
    {interval === "monthly" && <label className="field-label">
      Payment option
      <select className="field min-h-11" value={kind} onChange={event => change(event.target.value === "subscription" ? "subscription" : "order")}>
        <option value="order">One-time payment</option>
        <option value="subscription">Automatic monthly renewal</option>
      </select>
    </label>}
    <p className="subscription-signup-note">
      {interval === "monthly" && kind === "subscription"
        ? "Authorise a refundable ₹1 mandate check. The first plan charge is scheduled about a day after checkout starts, then monthly at the listed price. Access starts only after the plan charge succeeds. Cancel future payments in billing settings."
        : `Pay once for ${interval === "monthly" ? "one month" : "one year"} of access. No automatic renewal.`}
    </p>
  </div>
}

type Profile = {
  name: string
  phone: string
  isNew: boolean
}

type Customer = {
  id: number
  name: string
  phone: string
  points: number
  reward: string
  joined: string
  nfcPoints?: number
}

type BusinessSubscription = {
  required: boolean
  effectiveAccess: boolean
  exempt: boolean
  reason?: string
  signupMethod: string
  status: string
  tierName?: string
  entitlements?: string[]
  interval?: "monthly" | "annual" | null
  currentPeriodEnd?: string | null
  graceEndsAt?: string | null
  cancelAtPeriodEnd?: boolean
  pendingTierPriceId?: string | null
  amountPaise?: number
  currency?: string
  tierPriceId?: string
  accessOverride?: string
  cashfreeBilling?: CashfreeKind | null
  cashfreeRenewing?: boolean
  canStartCheckout?: boolean
}

type Business = {
  id: number
  name: string
  category: string
  points: number
  color: string
  accent: string
  logo: string
  reward: string
  rewards: Reward[]
  progress: number
  transactions?: Activity[]
  rfidCardNumber?: string
  billingEnabled?: boolean
  accountsEnabled?: boolean
  subscription?: BusinessSubscription
  subscriptionRestricted?: boolean
}

type Reward = {
  id: number
  title: string
  points: number
  description: string
  deliveryEnabled?: boolean
  coupon?: RewardCoupon
  // The existing account-state saver already supports image data under `logo`.
  logo?: string
}

type Claim = {
  id: number
  businessId: number
  rewardId: number
  title: string
  points: number
  claimedAt: string
  claimCode?: string
  expiresAt?: string
  coupon?: RewardCoupon | null
}

type Activity = {
  id: number | string
  businessId: number
  customerName: string
  phone: string
  type: "issued" | "claimed" | "adjusted" | "nfc_issued"
  source?: "manual" | "nfc" | "rfid" | "billing"
  points: number
  description: string
  occurredAt: string
}

const formatActivityTime = (value: string) => {
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : new Intl.DateTimeFormat("en-IN", {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(date)
}

const cardColors = [
  { name: "Royal violet", value: "from-[#7c2ae8] to-[#3a0a6a]" },
  { name: "Electric purple", value: "from-[#b62cff] to-[#5b13a5]" },
  { name: "Pink fusion", value: "from-[#ff4fa3] to-[#8e1ac8]" },
  { name: "Midnight violet", value: "from-[#43206f] to-[#190b35]" },
  { name: "Indigo glow", value: "from-[#6152ff] to-[#321279]" },
  { name: "Plum rose", value: "from-[#a52a84] to-[#3e143c]" },
]

const legacyCardColors: Record<string, string> = {
  "from-[#0d4e3a] to-[#073127]": cardColors[0].value,
  "from-[#5a1b8e] to-[#2a0d4f]": cardColors[0].value,
  "from-[#0f6a4f] to-[#073b30]": cardColors[1].value,
  "from-[#9a2bea] to-[#35115f]": cardColors[1].value,
  "from-[#476c3e] to-[#25492e]": cardColors[2].value,
  "from-[#9341c2] to-[#5e2587]": cardColors[2].value,
  "from-[#183d3d] to-[#102526]": cardColors[3].value,
  "from-[#34205f] to-[#25113f]": cardColors[3].value,
  "from-[#254f68] to-[#142d42]": cardColors[4].value,
  "from-[#553084] to-[#2a1453]": cardColors[4].value,
  "from-[#66405d] to-[#35243a]": cardColors[5].value,
}

const normalizeCardColor = (color: string) =>
  legacyCardColors[color] ?? color ?? cardColors[0].value

const maxBusinessLogoLength = 100_000
const maxRewardImageLength = 18_000
const rewardImageBudget = 180_000

const resizeBusinessLogo = (file: File, forReward = false) =>
  new Promise<string>((resolve, reject) => {
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      reject(new Error("Choose a PNG, JPG, or WebP image."))
      return
    }
    if (file.size > 8 * 1024 * 1024) {
      reject(new Error("Choose an image smaller than 8 MB."))
      return
    }

    const objectUrl = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(objectUrl)
      const encode = (maximumSize: number, quality: number) => {
        const scale = Math.min(
          1,
          maximumSize / Math.max(image.naturalWidth, image.naturalHeight),
        )
        const canvas = document.createElement("canvas")
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
        const context = canvas.getContext("2d")
        if (!context) throw new Error("The logo could not be processed.")
        context.drawImage(image, 0, 0, canvas.width, canvas.height)
        return canvas.toDataURL("image/webp", quality)
      }

      try {
        const limit = forReward ? maxRewardImageLength : maxBusinessLogoLength
        const sizes = forReward ? [[480, 0.76], [360, 0.68], [260, 0.6], [160, 0.55]] : [[320, 0.78], [192, 0.65]]
        let logo = ""
        for (const [size, quality] of sizes) {
          logo = encode(size, quality)
          if (logo.length <= limit) break
        }
        if (logo.length > limit)
          throw new Error(
            forReward ? "This image is too detailed. Choose a simpler or smaller image."
              : "This image is too detailed. Choose a simpler or smaller logo.",
          )
        resolve(logo)
      } catch (error) {
        reject(
          error instanceof Error
            ? error
            : new Error("The logo could not be processed."),
        )
      }
    }
    image.onerror = () => {
      URL.revokeObjectURL(objectUrl)
      reject(new Error("The selected image could not be opened."))
    }
    image.src = objectUrl
  })

function RewardThumbnail({ logo, title, expandable = false }: { logo?: string; title: string; expandable?: boolean }) {
  const [failed, setFailed] = useState(false)
  const [previewFailed, setPreviewFailed] = useState(false)
  const [open, setOpen] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    if (!open) return
    const node = dialog.current
    node?.showModal()
    return () => node?.close()
  }, [open])
  if (!logo || failed) return <i aria-hidden="true"><Icon name="gift" size={18} /></i>

  const thumb = <img src={logo} alt="" onError={() => setFailed(true)} className="h-full w-full object-cover" />
  if (!expandable) return <span className="size-11 shrink-0 overflow-hidden rounded-lg bg-[#f1e7f8]">{thumb}</span>

  return (
    <>
      <button type="button" aria-label={`Enlarge image for ${title}`} aria-haspopup="dialog"
        onClick={() => { setPreviewFailed(false); setOpen(true) }}
        className="!size-12 !min-h-12 !w-12 shrink-0 self-center overflow-hidden !rounded-xl !border !border-[#d9c7e7] !bg-[#f1e7f8] !p-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]">
        {thumb}
      </button>
      {open && (
        <dialog ref={dialog} aria-label={`${title} image preview`}
          onCancel={(event) => { event.preventDefault(); setOpen(false) }}
          onClick={(event) => { if (event.target === event.currentTarget) setOpen(false) }}
          className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-auto rounded-3xl border border-[#e5d6ee] bg-white p-4 text-[#301947] shadow-2xl backdrop:bg-[#210f35]/70 sm:p-5">
          <div className="mb-3 flex items-center justify-between gap-3">
            <h2 className="min-w-0 break-words text-lg font-extrabold">{title}</h2>
            <button type="button" onClick={() => setOpen(false)} aria-label="Close image preview"
              className="!size-11 !w-11 shrink-0 !rounded-xl !bg-[#512779] !p-0 !text-xl !text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]">×</button>
          </div>
          {previewFailed
            ? <p role="status" className="rounded-xl bg-[#f1e7f8] p-4 text-sm text-[#512779]">The reward image couldn’t be loaded.</p>
            : <img src={logo} alt={`${title} reward`} onError={() => setPreviewFailed(true)}
                className="mx-auto block max-h-[65dvh] w-full rounded-xl object-contain" />}
        </dialog>
      )}
    </>
  )
}

type ServerMembership = {
  business: Business
  points: number
  reward: string
  transactions?: Activity[]
  rfidCardNumber?: string
}

function mergeMembershipBusinesses(
  current: Business[],
  memberships: ServerMembership[],
) {
  const pendingBusinesses = memberships.map((membership) => ({
    ...membership.business,
    color: normalizeCardColor(membership.business.color),
    points: membership.points,
    reward: membership.reward,
    progress: 0,
    transactions: membership.transactions ?? [],
    rfidCardNumber: membership.rfidCardNumber,
  }))
  const merged = [
    ...current.map(
      (business) =>
        pendingBusinesses.find((pending) => pending.id === business.id) ??
        business,
    ),
    ...pendingBusinesses.filter(
      (pending) => !current.some((business) => business.id === pending.id),
    ),
  ]
  return JSON.stringify(merged) === JSON.stringify(current) ? current : merged
}

function Icon({ name, size = 20 }: { name: string; size?: number }) {
  const paths: Record<string, ReactNode> = {
    arrow: (
      <>
        <path d="M5 12h14" />
        <path d="m13 6 6 6-6 6" />
      </>
    ),
    back: (
      <>
        <path d="m15 18-6-6 6-6" />
      </>
    ),
    bell: (
      <>
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
        <path d="M10 21h4" />
      </>
    ),
    bluetooth: (
      <>
        <path d="m7 7 10 10-5 4V3l5 4L7 17" />
      </>
    ),
    building: (
      <>
        <rect x="4" y="3" width="16" height="18" rx="2" />
        <path d="M8 7h2M14 7h2M8 11h2M14 11h2M9 21v-5h6v5" />
      </>
    ),
    card: (
      <>
        <rect x="3" y="5" width="18" height="14" rx="2" />
        <path d="M3 10h18" />
      </>
    ),
    check: <path d="m5 12 4 4L19 6" />,
    chevron: <path d="m9 18 6-6-6-6" />,
    eye: (
      <>
        <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6S2 12 2 12Z" />
        <circle cx="12" cy="12" r="2.5" />
      </>
    ),
    gift: (
      <>
        <rect x="3" y="8" width="18" height="13" rx="2" />
        <path d="M12 8v13M3 12h18M12 8H7.5a2.5 2.5 0 1 1 2.45-3c.3 1.3 2.05 3 2.05 3ZM12 8h4.5A2.5 2.5 0 1 0 14.05 5C13.75 6.3 12 8 12 8Z" />
      </>
    ),
    grid: (
      <>
        <rect x="3" y="3" width="7" height="7" rx="1" />
        <rect x="14" y="3" width="7" height="7" rx="1" />
        <rect x="3" y="14" width="7" height="7" rx="1" />
        <rect x="14" y="14" width="7" height="7" rx="1" />
      </>
    ),
    logout: (
      <>
        <path d="M10 17l5-5-5-5M15 12H3" />
        <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" />
      </>
    ),
    minus: <path d="M5 12h14" />,
    menu: <path d="M4 7h16M4 12h16M4 17h16" />,
    nfc: (
      <>
        <path d="M7 7a7 7 0 0 1 0 10M11 4a11 11 0 0 1 0 16M3 10a3 3 0 0 1 0 4" />
        <path d="M16 8v8" />
      </>
    ),
    phone: (
      <>
        <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.8 19.8 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.9.33 1.78.62 2.63a2 2 0 0 1-.45 2.11L8 9.73a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.85.3 1.73.5 2.63.62A2 2 0 0 1 22 16.92Z" />
      </>
    ),
    plus: (
      <>
        <path d="M12 5v14M5 12h14" />
      </>
    ),
    search: (
      <>
        <circle cx="11" cy="11" r="8" />
        <path d="m21 21-4.35-4.35" />
      </>
    ),
    settings: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.4 1.1V21h-4v-.09a1.7 1.7 0 0 0-1.1-1.57 1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-.6-1 1.7 1.7 0 0 0-1.1-.4H3v-4h.09A1.7 1.7 0 0 0 4.66 8.5a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-.6 1.7 1.7 0 0 0 .4-1.1V3h4v.09A1.7 1.7 0 0 0 15.5 4.66a1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06A1.7 1.7 0 0 0 19.4 9c.15.37.36.7.65.98.3.27.68.42 1.08.42H21v4h-.09A1.7 1.7 0 0 0 19.4 15Z" />
      </>
    ),
    spark: (
      <path d="m12 3 1.25 4.2L17 9l-3.75 1.8L12 15l-1.25-4.2L7 9l3.75-1.8L12 3Zm6 12 .7 2.3L21 18l-2.3.7L18 21l-.7-2.3L15 18l2.3-.7L18 15Z" />
    ),
    users: (
      <>
        <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
        <circle cx="9" cy="7" r="4" />
        <path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" />
      </>
    ),
    android: (
      <>
        <path d="M7 8.5h10a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7.5a2 2 0 0 1 2-2Z" />
        <path d="M8 8.5a4 4 0 0 1 8 0M8 4 6.5 2M16 4l1.5-2M8.5 12h.01M15.5 12h.01M8 20v2M16 20v2M3 10v7M21 10v7" />
      </>
    ),
    apple: (
      <>
        <path d="M16.8 12.6c0-2.6 2.2-3.9 2.3-4-1.2-1.8-3.2-2-3.9-2-1.7-.2-3.2 1-4.1 1-.9 0-2.2-.9-3.6-.9-1.8 0-3.5 1.1-4.5 2.7-1.9 3.3-.5 8.2 1.4 10.9.9 1.3 2 2.8 3.5 2.7 1.4-.1 1.9-.9 3.7-.9 1.7 0 2.2.9 3.7.9 1.5 0 2.5-1.3 3.4-2.7 1.1-1.5 1.5-3 1.5-3.1-.1 0-3.4-1.3-3.4-4.6Z" />
        <path d="M14.1 4.9c.8-1 1.3-2.3 1.2-3.6-1.2.1-2.6.8-3.4 1.7-.7.8-1.4 2.2-1.2 3.4 1.3.1 2.6-.6 3.4-1.5Z" />
      </>
    ),
    windows: (
      <>
        <path d="m3 5 8-1v7H3V5Zm10-1.2 8-1.1V11h-8V3.8ZM3 13h8v7l-8-1.1V13Zm10 0h8v8.3l-8-1.1V13Z" />
      </>
    ),
  }
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  )
}

function Brand({ light = false }: { light?: boolean }) {
  return (
    <div className="flex items-center gap-3">
      <div className={`logo-mark ${light ? "bg-white/10" : "bg-[#2c104f]"}`}>
        <img src="/perklyn-logo.svg" alt="" />
      </div>
      <div className="text-[1.3rem] font-extrabold tracking-[-0.04em] text-[#ff4fa3]">
        Perklyn
      </div>
    </div>
  )
}

function PricingPage() {
  const [interval, setInterval] = useState<BillingInterval>("monthly")
  const [plans, setPlans] = useState<readonly PlanSettings[]>(subscriptionCatalog)
  const [loadingPlans, setLoadingPlans] = useState(true)
  useEffect(() => {
    const controller = new AbortController()
    apiRequest<{ plans?: PlanSettings[] }>("/subscription/tiers", { signal: controller.signal })
      .then(({ plans }) => { if (plans?.length && !controller.signal.aborted) setPlans(plans) })
      .catch(() => {})
      .finally(() => { if (!controller.signal.aborted) setLoadingPlans(false) })
    return () => controller.abort()
  }, [])
  const focus = "focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#7b23c7]"
  return (
    <div className="min-h-screen bg-[#f8f5fc] text-[#2c104f]">
      <header className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-5 py-5 sm:px-8">
        <a className={`rounded-lg ${focus}`} href="/" aria-label="Perklyn home"><Brand /></a>
        <a className={`inline-flex min-h-11 items-center rounded-xl px-4 text-sm font-bold text-[#5f258d] ${focus}`} href="/">Sign in</a>
      </header>
      <main className="mx-auto max-w-6xl px-5 pb-14 sm:px-8">
        <section className="mx-auto max-w-2xl pt-8 text-center sm:pt-14" aria-labelledby="pricing-title">
          <p className="text-sm font-extrabold uppercase tracking-[.18em] text-[#682594]">Perklyn for businesses</p>
          <h1 id="pricing-title" className="mt-3 text-4xl font-extrabold leading-[1.08] tracking-[-.055em] sm:text-6xl">A plan for every stage</h1>
          <p className="mx-auto mt-4 max-w-lg text-base leading-relaxed text-[#574363]">Start with loyalty rewards, then add billing and business tools as you grow.</p>
          <div className="mt-7 inline-flex max-w-full flex-wrap justify-center gap-1 rounded-2xl border border-[#e6d7ef] bg-white p-1" role="group" aria-label="Billing frequency">
            {billingIntervals.map((option) => (
              <button type="button" key={option} aria-pressed={interval === option} onClick={() => setInterval(option)}
                className={`min-h-11 rounded-xl px-4 text-sm font-bold capitalize ${interval === option ? "bg-[#622392] text-white" : "text-[#574363] hover:bg-[#f3eaf8]"} ${focus}`}>
                {option}
              </button>
            ))}
          </div>
        </section>
        <div className="mt-10 grid grid-cols-1 gap-6 md:grid-cols-3 md:gap-4" aria-label={`${interval} business plans`}>
          {plans.map((plan) => {
            const featured = plan.slug === "pro"
            return (
              <article key={plan.slug} className={`relative flex min-w-0 flex-col rounded-3xl border p-6 sm:p-7 ${featured
                ? "border-[#662392] bg-linear-to-br from-[#58207e] to-[#2c104f] text-white shadow-[0_16px_36px_#54247a38] md:-translate-y-2"
                : "border-[#e6d7ef] bg-white"}`}>
                {featured && <div className="absolute inset-x-5 -top-3.5 flex justify-center">
                  <span className="inline-flex items-center gap-1.5 rounded-full bg-[#f8d8ee] px-3 py-1 text-sm font-extrabold text-[#481452]">
                    <span aria-hidden="true"><Icon name="spark" size={14} /></span>Most popular
                  </span>
                </div>}
                <div className="flex min-h-9 items-center">
                  <h2 className={`${featured ? "text-3xl" : "text-2xl"} font-extrabold tracking-tight`}>{plan.name}</h2>
                </div>
                <p className={`mt-2 text-sm leading-relaxed ${featured ? "text-[#f0e3f7]" : "text-[#574363]"}`}>{plan.description}</p>
                <div className="mt-6 flex flex-wrap items-baseline gap-2">
                  <strong className={`${featured ? "text-5xl md:text-4xl lg:text-5xl" : "text-4xl"} min-w-0 wrap-anywhere font-extrabold tracking-[-.055em]`}>{formatSubscriptionPrice(plan[interval])}</strong>
                  <span className={`text-sm font-semibold ${featured ? "text-[#f0e3f7]" : "text-[#574363]"}`}>INR / {interval === "monthly" ? "month" : "year"}</span>
                </div>
                <ul className={`mt-5 flex-1 space-y-3 border-t pt-5 ${featured ? "border-[#9763b1]" : "border-[#eee5f3]"}`}>
                  {plan.entitlements.map((feature) => <li key={feature} className="flex items-start gap-2 text-sm font-medium">
                    <span aria-hidden="true" className={`mt-0.5 ${featured ? "text-[#ffc0e5]" : "text-[#632891]"}`}><Icon name="check" size={16} /></span>{planFeatures[feature]}
                  </li>)}
                  {plan.supportLimit > 0 && <li className="flex items-start gap-2 text-sm font-medium">
                    <span aria-hidden="true" className={`mt-0.5 ${featured ? "text-[#ffc0e5]" : "text-[#632891]"}`}><Icon name="check" size={16} /></span>
                    {plan.supportLimit} free support {plan.supportLimit === 1 ? "request" : "requests"} per month
                  </li>}
                </ul>
                {plan.available?.includes(interval) ? <a className={`mt-6 flex min-h-11 items-center justify-center rounded-xl px-4 text-center text-sm font-bold ${featured ? "bg-white text-[#481452] hover:bg-[#f8d8ee] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#ffc0e5]" : `border border-[#cdb1de] text-[#582082] hover:bg-[#f3eaf8] ${focus}`}`}
                  href={`/?plan=${plan.slug}&interval=${interval}`}>Choose {plan.name}</a>
                  : <p className={`mt-6 flex min-h-11 items-center justify-center rounded-xl px-4 text-center text-sm font-semibold ${featured ? "bg-[#481961] text-[#f0e3f7]" : "bg-[#f1e5f8] text-[#574363]"}`} role="status">
                    {loadingPlans ? "Checking availability…" : "Online checkout unavailable"}
                  </p>}
              </article>
            )
          })}
        </div>
        <p className="mx-auto mt-6 text-center text-sm leading-relaxed text-[#574363]">Prices are in Indian rupees. Any applicable tax is shown before payment. Subscriptions renew automatically until cancelled.</p>
      </main>
    </div>
  )
}

function Button({
  children,
  variant = "primary",
  className = "",
  type = "button",
  onClick,
  disabled = false,
}: {
  children: ReactNode
  variant?: "primary" | "secondary" | "ghost"
  className?: string
  type?: "button" | "submit"
  onClick?: () => void
  disabled?: boolean
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={`btn btn-${variant} ${className}`}
    >
      {children}
    </button>
  )
}

function DownloadPage() {
  const [menuOpen, setMenuOpen] = useState(false)
  useEffect(() => {
    const previousTitle = document.title
    document.title = "Download Perklyn"
    return () => {
      document.title = previousTitle
    }
  }, [])

  const downloadAndroidApp = () => {
    const download = document.createElement("a")
    download.href = "/Perklyn.apk"
    download.download = "Perklyn.apk"
    document.body.appendChild(download)
    download.click()
    download.remove()
  }

  const platforms = [
    {
      name: "Android",
      eyebrow: "For phones & tablets",
      detail:
        "Download the official Perklyn Android app for quick access, notifications, and a full-screen experience.",
      icon: "android",
      action: downloadAndroidApp,
      label: "Download APK",
      note: "Android APK · 1.3 MB",
      available: true,
    },
    {
      name: "iPhone",
      eyebrow: "For iPhone & iPad",
      detail:
        "The Perklyn app for iPhone and iPad is currently in development.",
      icon: "apple",
      action: () => undefined,
      label: "Coming soon",
      note: "App Store release planned",
      available: false,
    },
    {
      name: "Windows",
      eyebrow: "For laptops & desktops",
      detail:
        "A dedicated Perklyn experience for Windows laptops and desktops is on the way.",
      icon: "windows",
      action: () => undefined,
      label: "Coming soon",
      note: "Windows release planned",
      available: false,
    },
  ]

  return (
    <main className="download-page">
      <nav className="download-nav" aria-label="Primary navigation">
        <Button
          variant="ghost"
          className="download-brand"
          onClick={() => {
            window.location.href = "/"
          }}
        >
          <span className="download-brand-mark">
            <img src="/perklyn-logo.svg" alt="" />
          </span>
          <span>Perklyn</span>
        </Button>
        <button
          type="button"
          className="public-menu-toggle"
          aria-label="Toggle navigation"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <Icon name={menuOpen ? "minus" : "menu"} size={20} />
        </button>
        <div className={`download-nav-actions ${menuOpen ? "open" : ""}`}>
          <Button
            variant="secondary"
            onClick={() => {
              window.location.href = "/"
            }}
          >
            Open web app <Icon name="arrow" size={17} />
          </Button>
        </div>
      </nav>

      <section className="download-hero">
        <div className="download-copy">
          <div className="download-kicker">
            <span>
              <Icon name="spark" size={14} />
            </span>{" "}
            Perks that travel with you
          </div>
          <div className="download-title">
            Your rewards.
            <br />
            <em>Always within reach.</em>
          </div>
          <p>
            Bring every loyalty card, point, and reward together in one
            beautifully simple app. Choose your device to get started.
          </p>
          <div className="download-trust">
            <span>
              <Icon name="check" size={15} /> Free to install
            </span>
            <span>
              <Icon name="check" size={15} /> Secure & private
            </span>
            <span>
              <Icon name="check" size={15} /> Always up to date
            </span>
          </div>
        </div>
        <div className="download-visual" aria-hidden="true">
          <div className="download-orbit orbit-one" />
          <div className="download-orbit orbit-two" />
          <div className="download-phone">
            <div className="download-phone-top">
              <span />
              <i />
            </div>
            <div className="download-phone-screen">
              <div className="download-mini-brand">
                <img src="/perklyn-logo.svg" alt="" />
                <span>Perklyn</span>
              </div>
              <div className="download-mini-copy">Good afternoon</div>
              <strong>Your rewards</strong>
              <div className="download-mini-card">
                <span>PERKLYN MEMBER</span>
                <b>2,450</b>
                <small>AVAILABLE POINTS</small>
                <div>
                  <i />
                  <i />
                  <i />
                  <i />
                  <i />
                </div>
              </div>
              <div className="download-mini-row">
                <span />
                <span />
                <span />
              </div>
            </div>
          </div>
          <div className="download-float-card float-points">
            <span>
              <Icon name="spark" size={17} />
            </span>
            <div>
              <b>+120 points</b>
              <small>Just earned</small>
            </div>
          </div>
          <div className="download-float-card float-reward">
            <span>
              <Icon name="gift" size={18} />
            </span>
            <div>
              <b>Reward ready</b>
              <small>Claim in store</small>
            </div>
          </div>
        </div>
      </section>

      <section
        className="download-options"
        aria-labelledby="download-options-title"
      >
        <div className="download-section-heading">
          <div className="download-kicker">Choose your platform</div>
          <div id="download-options-title" className="download-section-title">
            One Perklyn. Every screen.
          </div>
          <p>Your account and rewards stay in sync, wherever you sign in.</p>
        </div>
        <div className="download-grid">
          {platforms.map((platform) => (
            <article
              className={`download-card ${
                platform.available ? "" : "coming-soon"
              }`}
              key={platform.name}
            >
              <div
                className={`download-platform-icon ${platform.name.toLowerCase()}`}
              >
                <Icon name={platform.icon} size={30} />
              </div>
              <div className="download-card-eyebrow">{platform.eyebrow}</div>
              <div className="download-card-title">{platform.name}</div>
              <p>{platform.detail}</p>
              <Button
                className="download-card-button"
                onClick={platform.action}
                disabled={!platform.available}
              >
                {platform.label}
                <Icon name={platform.available ? "arrow" : "spark"} size={18} />
              </Button>
              <small>
                <Icon name={platform.available ? "check" : "spark"} size={13} />{" "}
                {platform.note}
              </small>
            </article>
          ))}
        </div>
      </section>

      <footer className="download-footer">
        <div>
          <Brand light />
          <p>Every visit should feel rewarding.</p>
        </div>
        <span>© {new Date().getFullYear()} Perklyn. All rights reserved.</span>
      </footer>
    </main>
  )
}

function DeleteAccountRequestPage() {
  const [accountType, setAccountType] = useState<"customer" | "business">(
    "customer",
  )
  const [registeredContact, setRegisteredContact] = useState("")
  const [note, setNote] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [requestMessage, setRequestMessage] = useState("")
  const [requestSent, setRequestSent] = useState(false)

  useEffect(() => {
    const previousTitle = document.title
    document.title = "Request account deletion — Perklyn"
    return () => {
      document.title = previousTitle
    }
  }, [])

  const submitDeletionRequest = async (event: FormEvent) => {
    event.preventDefault()
    setSubmitting(true)
    setRequestMessage("")
    try {
      await apiRequest("/account-deletion-request", {
        method: "POST",
        body: JSON.stringify({
          accountType,
          registeredContact: registeredContact.trim(),
          note: note.trim(),
        }),
      })
      setRequestSent(true)
      setRequestMessage(
        "Your deletion request was sent to Perklyn Support. We will contact you to verify account ownership.",
      )
    } catch (error) {
      setRequestMessage(
        error instanceof Error
          ? error.message
          : "Unable to send the deletion request.",
      )
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className="delete-account-page">
      <header className="delete-account-nav">
        <a href="/" aria-label="Return to Perklyn">
          <Brand />
        </a>
        <a href="/">Back to Perklyn</a>
      </header>
      <section className="delete-account-shell">
        <div className="delete-account-intro">
          <div className="page-kicker">Privacy and account control</div>
          <h1>Request account deletion</h1>
          <p>
            Send a deletion request directly to Perklyn Support. We will verify
            that you own the account before removing it and its associated
            personal data.
          </p>
          <div className="delete-account-steps">
            <span>
              <b>1</b>
              Complete the request details
            </span>
            <span>
              <b>2</b>
              Send the prepared email
            </span>
            <span>
              <b>3</b>
              Complete ownership verification
            </span>
          </div>
        </div>
        <form className="delete-account-card" onSubmit={submitDeletionRequest}>
          <div>
            <span>Deletion request</span>
            <b>Tell us which account to remove</b>
          </div>
          <label>
            Account type
            <select
              value={accountType}
              onChange={(event) =>
                setAccountType(event.target.value as "customer" | "business")
              }
            >
              <option value="customer">Customer account</option>
              <option value="business">Business account</option>
            </select>
          </label>
          <label>
            Registered email or phone
            <input
              required
              value={registeredContact}
              onChange={(event) => setRegisteredContact(event.target.value)}
              placeholder="Used to identify your Perklyn account"
            />
          </label>
          <label>
            Additional details <small>Optional</small>
            <textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder="For example, your business name or business ID"
            />
          </label>
          <div className="delete-account-warning">
            <Icon name="check" size={18} />
            <p>
              Your request is emailed securely to Perklyn Support and is not
              added to the Perklyn account database.
            </p>
          </div>
          <Button type="submit" disabled={submitting || requestSent}>
            {submitting
              ? "Sending request…"
              : requestSent
                ? "Request sent"
                : "Send deletion request"}
            <Icon name="arrow" size={18} />
          </Button>
          {requestMessage && (
            <p
              className={`delete-account-help ${
                requestSent ? "is-success" : "is-error"
              }`}
              role="status"
            >
              {requestMessage}
            </p>
          )}
          <p className="delete-account-help">
            Email not opening? Write directly to{" "}
            <a href="mailto:nishanth@perklyn.in">nishanth@perklyn.in</a> with
            the subject “Perklyn account deletion request.”
          </p>
        </form>
      </section>
    </main>
  )
}

function OrganizationPage() {
  const [menuOpen, setMenuOpen] = useState(false)
  useEffect(() => {
    const previousTitle = document.title
    document.title = "Perklyn — Building rewarding connections"
    return () => {
      document.title = previousTitle
    }
  }, [])

  const openEmail = () => {
    window.location.href =
      "mailto:nishanth@perklyn.in?subject=Hello%20Perklyn"
  }

  const callFounder = () => {
    window.location.href = "tel:+917010113277"
  }

  const capabilities = [
    {
      icon: "card",
      title: "Digital loyalty cards",
      description:
        "A single place for customers to collect points and keep every connected business close.",
    },
    {
      icon: "gift",
      title: "Rewards that feel simple",
      description:
        "Businesses create meaningful rewards while customers can see, unlock, and claim them with ease.",
    },
    {
      icon: "nfc",
      title: "Built for the counter",
      description:
        "NFC and RFID experiences make issuing points and serving loyal customers fast and practical.",
    },
    {
      icon: "bell",
      title: "Real-time connection",
      description:
        "Timely updates help businesses share offers and keep their members informed and engaged.",
    },
  ]

  return (
    <main className="org-page">
      <nav className="org-nav" aria-label="Organization navigation">
        <Button
          variant="ghost"
          className="org-brand-button"
          onClick={() => {
            window.location.href = "/organization"
          }}
        >
          <Brand light />
        </Button>
        <button
          type="button"
          className="public-menu-toggle"
          aria-label="Toggle navigation"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <Icon name={menuOpen ? "minus" : "menu"} size={20} />
        </button>
        <div className={`org-nav-actions ${menuOpen ? "open" : ""}`}>
          <Button
            variant="ghost"
            onClick={() => {
              window.location.href = "/download"
            }}
          >
            Get the app
          </Button>
          <Button onClick={openEmail}>
            Contact us <Icon name="arrow" size={17} />
          </Button>
        </div>
      </nav>

      <section className="org-hero">
        <div className="org-hero-copy">
          <div className="org-eyebrow">
            <span>
              <Icon name="spark" size={14} />
            </span>
            Perklyn organization
          </div>
          <div className="org-hero-title">
            We build technology that makes loyalty feel <em>more human.</em>
          </div>
          <p>
            Perklyn helps local businesses turn everyday visits into lasting
            relationships—with one seamless rewards experience for businesses
            and their customers.
          </p>
          <div className="org-hero-actions">
            <Button
              onClick={() => {
                window.location.href = "/download"
              }}
            >
              Explore the app <Icon name="arrow" size={18} />
            </Button>
            <Button variant="secondary" onClick={openEmail}>
              Start a conversation
            </Button>
          </div>
        </div>

        <div className="org-hero-art" aria-hidden="true">
          <div className="org-art-glow" />
          <div className="org-card-stack org-stack-back">
            <span>CONNECTED BUSINESS</span>
            <b>Better relationships</b>
            <small>Powered by Perklyn</small>
          </div>
          <div className="org-card-stack org-stack-front">
            <div className="org-card-brand">
              <img src="/perklyn-logo.svg" alt="" />
              <span>PERKLYN</span>
            </div>
            <div className="org-card-label">YOUR REWARDS</div>
            <strong>2,450</strong>
            <small>POINTS AVAILABLE</small>
            <div className="org-card-progress">
              <i />
              <i />
              <i />
              <i />
              <i />
            </div>
          </div>
          <div className="org-art-note">
            <span>
              <Icon name="check" size={17} />
            </span>
            <div>
              <b>Reward unlocked</b>
              <small>Ready to claim</small>
            </div>
          </div>
        </div>
      </section>

      <section className="org-purpose">
        <div className="org-section-label">Why we are building Perklyn</div>
        <div className="org-purpose-layout">
          <div className="org-section-title">
            Loyalty should build a relationship, not add more work.
          </div>
          <div>
            <p>
              Great businesses remember their customers. Perklyn gives them a
              modern way to recognize every visit, reward continued support, and
              stay connected beyond the counter.
            </p>
            <p>
              We design for clarity, trust, and real-world use—so the technology
              stays out of the way and the relationship can take center stage.
            </p>
          </div>
        </div>
      </section>

      <section className="org-product">
        <div className="org-section-heading">
          <div>
            <div className="org-section-label">What we built</div>
            <div className="org-section-title">
              One rewards platform.
              <br />
              Two connected experiences.
            </div>
          </div>
          <p>
            Perklyn brings a business portal and customer wallet together in one
            thoughtfully designed platform.
          </p>
        </div>
        <div className="org-capability-grid">
          {capabilities.map((capability, index) => (
            <article className="org-capability" key={capability.title}>
              <div className="org-capability-top">
                <span>
                  <Icon name={capability.icon} size={23} />
                </span>
                <small>0{index + 1}</small>
              </div>
              <div className="org-capability-title">{capability.title}</div>
              <p>{capability.description}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="org-founder">
        <div className="org-founder-card">
          <div className="org-founder-mark">
            <span>U</span>
            <i />
          </div>
          <div className="org-founder-copy">
            <div className="org-section-label">About the founder</div>
            <div className="org-founder-title">
              Built with curiosity, care, and a belief in better local
              experiences.
            </div>
            <p>
              I’m Urnishanth, the founder and builder behind Perklyn. I created
              Perklyn to give businesses a simpler way to reward the people who
              keep coming back—and to give customers one beautiful place for the
              loyalty experiences they value.
            </p>
            <div className="org-founder-signoff">
              <span>Urnishanth</span>
              <small>Founder, Perklyn</small>
            </div>
          </div>
        </div>
      </section>

      <section className="org-contact">
        <div className="org-contact-copy">
          <div className="org-section-label">Let’s connect</div>
          <div className="org-contact-title">
            Have an idea, a question, or want to work with Perklyn?
          </div>
          <p>We would be glad to hear from you.</p>
        </div>
        <div className="org-contact-actions">
          <Button onClick={openEmail}>
            <Icon name="arrow" size={18} />
            <span>
              <small>Email us</small>
              nishanth@perklyn.in
            </span>
          </Button>
          <Button variant="secondary" onClick={callFounder}>
            <Icon name="phone" size={18} />
            <span>
              <small>Call us</small>
              +91 70101 13277
            </span>
          </Button>
        </div>
      </section>

      <footer className="org-footer">
        <div>
          <Brand light />
          <p>Building rewarding connections.</p>
        </div>
        <div className="org-footer-meta">
          <span>Perklyn · India</span>
          <span>© {new Date().getFullYear()} Perklyn</span>
        </div>
      </footer>
    </main>
  )
}

function PhoneField({
  defaultLocal = "",
  onChange,
}: {
  defaultLocal?: string
  onChange?: (value: string) => void
}) {
  const [country, setCountry] = useState("India")
  const [local, setLocal] = useState(defaultLocal)
  const active =
    countryCallingCodes.find((item) => item.country === country) ??
    countryCallingCodes[0]
  const emit = (nextCountry: string, nextLocal: string) => {
    const next =
      countryCallingCodes.find((item) => item.country === nextCountry) ??
      countryCallingCodes[0]
    onChange?.(`${next.dial} ${nextLocal}`.trim())
  }

  return (
    <div className="phone-field">
      <select
        aria-label="Country calling code"
        value={country}
        onChange={(event) => {
          setCountry(event.target.value)
          emit(event.target.value, local)
        }}
      >
        {countryCallingCodes.map((item) => (
          <option key={item.country} value={item.country}>
            {item.country} ({item.dial})
          </option>
        ))}
      </select>
      <span className="dial-code">{active.dial}</span>
      <input
        required
        aria-label="Phone number"
        type="tel"
        inputMode="tel"
        autoComplete="tel-national"
        value={local}
        onChange={(event) => {
          const value = event.target.value.replace(/[^\d\s()-]/g, "")
          setLocal(value)
          emit(country, value)
        }}
        placeholder="Phone number"
      />
    </div>
  )
}

function SignIn({
  onEnter,
  onWorker,
}: {
  onWorker: (details: WorkerLoginDetails) => Promise<void>
  onEnter: (
    role: Role,
    isNew: boolean,
    details: {
      name: string
      businessName: string
      phone: string
      email: string
      password: string
      authorizationCode: string
      emailChallengeId?: string
      emailCode?: string
    },
    afterSignup?: boolean,
  ) => Promise<{ ok: boolean; message?: string }>
}) {
  const [workerBusinessId, setWorkerBusinessId] = useState(() => (new URLSearchParams(location.search).get("businessId") ?? readBusinessSignInHint()).replace(/\D/g, "").slice(0, 16))
  const [role, setRole] = useState<Role | null>(() => cashfreeReturnFlow() === "signup" || requestedPlan() || workerBusinessId ? "business" : null)
  const [businessRole, setBusinessRole] = useState<"owner" | "worker" | null>(() => cashfreeReturnFlow() === "signup" || requestedPlan() ? "owner" : null)
  const [workerAvailability, setWorkerAvailability] = useState<{ id: string; status: "enabled" | "disabled" | "error" } | null>(null)
  const [submittedBusiness, setSubmittedBusiness] = useState<{ id: string } | null>(null)
  const workerStatus = submittedBusiness && workerAvailability?.id === submittedBusiness.id ? workerAvailability.status : null
  const choosingBusinessRole = workerStatus === "enabled" || workerStatus === "disabled"
  const checkingBusinessId = submittedBusiness !== null && !workerStatus
  const businessRoleHeading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (role === "business" && businessRole === null && choosingBusinessRole) businessRoleHeading.current?.focus()
  }, [role, businessRole, choosingBusinessRole])
  useEffect(() => {
    if (role !== "business" || businessRole === "owner" || !submittedBusiness) return
    const { id } = submittedBusiness
    const controller = new AbortController()
    const check = async () => {
      try {
        const { enabled } = await checkWorkerAvailability(id, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
        if (!controller.signal.aborted) {
          setWorkerAvailability({ id, status: enabled ? "enabled" : "disabled" })
          if (!enabled) setBusinessRole((current) => current === "worker" ? null : current)
        }
      } catch {
        if (!controller.signal.aborted) setWorkerAvailability({ id, status: "error" })
      }
    }
    void check()
    return () => controller.abort()
  }, [role, businessRole, submittedBusiness])
  const [showSignup, setShowSignup] = useState(() => cashfreeReturnFlow() === "signup" || Boolean(requestedPlan()))
  const [showRecovery, setShowRecovery] = useState(false)
  const [authorizationCode, setAuthorizationCode] = useState("")
  const [authorizationError, setAuthorizationError] = useState("")
  const [signupMethod, setSignupMethod] = useState<"subscription" | "code">(
    "subscription",
  )
  const [subscriptionTiers, setSubscriptionTiers] = useState<
    SubscriptionTier[]
  >([])
  const [selectedTierPriceId, setSelectedTierPriceId] = useState("")
  const [signupPayment, setSignupPayment] = useState<CashfreeKind>("order")
  const signupInterval = subscriptionTiers.flatMap(tier => tier.prices).find(price => price.id === selectedTierPriceId)?.interval
  const [tiersLoading, setTiersLoading] = useState(false)
  const [paidSignupResumeToken, setPaidSignupResumeToken] = useState("")
  const [accountName, setAccountName] = useState("")
  const [businessName, setBusinessName] = useState("")
  const [phone, setPhone] = useState("+91")
  const [email, setEmail] = useState("")
  const [recoveryEmail, setRecoveryEmail] = useState("")
  const [recoveryMessage, setRecoveryMessage] = useState("")
  const [password, setPassword] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  const [authMessage, setAuthMessage] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [emailChallenge, setEmailChallenge] = useState<{ id: string; scope: string; resendAt: number } | null>(null)
  const [emailCode, setEmailCode] = useState("")
  const [emailCodeSending, setEmailCodeSending] = useState(false)
  const [emailCodeError, setEmailCodeError] = useState("")
  const [codeClock, setCodeClock] = useState(0)
  const codeInput = useRef<HTMLInputElement>(null)
  const needsEmailCode = showSignup && (role === "customer" || (role === "business" &&
    (signupMethod === "code" || Boolean(paidSignupResumeToken))))
  const emailCodeScope = JSON.stringify([role, phone.replace(/\D/g, ""), email.trim().toLowerCase()])
  const activeEmailChallenge = needsEmailCode && emailChallenge?.scope === emailCodeScope ? emailChallenge : null
  const resendSeconds = activeEmailChallenge ? Math.max(0, Math.ceil((activeEmailChallenge.resendAt - codeClock) / 1000)) : 0
  useEffect(() => {
    const resendAt = activeEmailChallenge?.resendAt
    if (!resendAt) return
    const clock = window.setInterval(() => {
      const now = Date.now()
      setCodeClock(now)
      if (now >= resendAt) window.clearInterval(clock)
    }, 1000)
    codeInput.current?.focus()
    return () => window.clearInterval(clock)
  }, [activeEmailChallenge])
  const [mascotBlink, setMascotBlink] = useState(0)
  useEffect(() => {
    if (role !== "business" || !showSignup) return
    setTiersLoading(true)
    apiRequest<{ tiers: SubscriptionTier[] }>("/subscription/tiers")
      .then(({ tiers: responseTiers }) => {
        const tiers = inrTiers(responseTiers)
        setSubscriptionTiers(tiers)
        const requested = requestedPlan()
        const price = requested
          ? tiers.find((tier) => tier.slug === requested.slug)?.prices.find((item) => item.interval === requested.interval)
          : tiers.flatMap((tier) => tier.prices)[0]
        setSelectedTierPriceId(price?.id ?? "")
        setSignupMethod(tiers.length || localStorage.getItem(paidSignupKey) ? "subscription" : "code")
        if (requested && !price) setAuthMessage("The selected plan isn’t available for checkout yet.")
      })
      .catch((error) => {
        if (!localStorage.getItem(paidSignupKey)) setSignupMethod("code")
        setAuthMessage(
          error instanceof Error
            ? error.message
            : "Unable to load subscription plans.",
        )
      })
      .finally(() => setTiersLoading(false))
  }, [role, showSignup])
  const [signupCanResume, setSignupCanResume] = useState(false)
  const [retrySignupSetup, setRetrySignupSetup] = useState(false)
  const [checkingSignupPayment, setCheckingSignupPayment] = useState(false)
  const [hasPendingSignup, setHasPendingSignup] = useState(() => Boolean(localStorage.getItem(paidSignupKey)))
  const refreshSignup = async () => {
    const token = localStorage.getItem(paidSignupKey)
    if (!token) return false
    setCheckingSignupPayment(true)
    try {
      const pending = await apiRequest<CashfreeCheckout & {
        ownerName?: string; businessName?: string; email?: string; phone?: string
      }>("/cashfree/business-signup/status", { method: "POST", body: JSON.stringify({ token }) })
      setRetrySignupSetup(false)
      setSignupCanResume(pending.status === "pending" && pending.canResume === true)
      if (pending.status === "paid") {
        setAccountName(pending.ownerName ?? "")
        setBusinessName(pending.businessName ?? "")
        setEmail(pending.email ?? "")
        setPhone(`+${pending.phone}`)
        setSignupMethod("subscription")
        setPaidSignupResumeToken(token)
        setAuthMessage("Payment confirmed. Set or re-enter your password to finish creating the account.")
      } else if (pending.status === "failed" || pending.status === "consumed") {
        localStorage.removeItem(paidSignupKey)
        setHasPendingSignup(false)
        clearCashfreeReturn()
        setAuthMessage(pending.status === "failed" ? "The checkout is closed. You can start a new one." : "This signup is complete. Sign in to continue.")
      } else {
        setAuthMessage(pending.status === "authorized"
          ? `Mandate authorised. Account setup will continue after the first plan payment. Reference: ${pending.reference}.`
          : pending.status === "review"
            ? `Contact support with ${pending.reference}; do not pay again.`
            : `Cashfree hasn't confirmed payment yet. Check again or resume your existing checkout. Reference: ${pending.reference}.`)
        return pending.status === "pending"
      }
      return false
    } catch (error) {
      if ((error as { status?: number })?.status === 404) {
        setSignupCanResume(false)
        setRetrySignupSetup(true)
        setAuthMessage("No checkout was found on this device. If you have a receipt, contact support. Otherwise, re-enter your details and retry setup.")
        return false
      }
      setAuthMessage(error instanceof Error ? error.message : "Unable to check payment. If you already paid, do not pay again; contact support with your receipt.")
      return false
    } finally { setCheckingSignupPayment(false) }
  }
  const resumeSignup = async () => {
    const token = localStorage.getItem(paidSignupKey)
    if (!token) return
    setCheckingSignupPayment(true)
    try {
      const checkout = await apiRequest<CashfreeCheckout>("/cashfree/business-signup/resume", { method: "POST", body: JSON.stringify({ token }) })
      if (checkout.sessionId) await openCashfree(checkout)
      await refreshSignup()
    } catch (error) {
      setAuthMessage(error instanceof Error ? error.message : "Could not resume checkout. Check status before trying again.")
    } finally { setCheckingSignupPayment(false) }
  }
  useEffect(() => {
    if (cashfreeReturnFlow() === "signup" && !localStorage.getItem(paidSignupKey))
      setAuthMessage(`This device cannot resume your signup. If you paid, contact support with ${/^pkcfl_[a-f0-9]{32}$/.test(cashfreeReturnRef()) ? cashfreeReturnRef() : "your Cashfree receipt"} before paying again.`)
  }, [])
  useEffect(() => {
    if (role !== "business" || !showSignup || !localStorage.getItem(paidSignupKey)) return
    let active = true
    let timer: ReturnType<typeof setTimeout>
    const poll = async (index: number) => {
      if (await refreshSignup() && active && index < 2)
        timer = setTimeout(() => void poll(index + 1), 2500 * (index + 1))
    }
    void poll(0)
    return () => { active = false; clearTimeout(timer) }
  }, [role, showSignup])

  const requestEmailCode = async () => {
    if (!role || !needsEmailCode || emailCodeSending || resendSeconds > 0) return
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || !/^\d{10,15}$/.test(phone.replace(/\D/g, ""))) {
      setEmailCodeError("Enter a valid email address and phone number first.")
      return
    }
    setEmailCodeSending(true)
    setEmailCodeError("")
    setAuthMessage("")
    try {
      const result = await apiRequest<{ challengeId: string; resendAfterSeconds: number }>("/signup/email-code", {
        method: "POST",
        body: JSON.stringify({ role, phone, email: email.trim() }),
      })
      const now = Date.now()
      setCodeClock(now)
      setEmailCode("")
      setEmailChallenge({ id: result.challengeId, scope: emailCodeScope, resendAt: now + result.resendAfterSeconds * 1000 })
    } catch (error) {
      setEmailCodeError(error instanceof Error ? error.message : "Unable to send the email code.")
    } finally {
      setEmailCodeSending(false)
    }
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!role || submitting || (needsEmailCode && emailCodeSending)) return
    setAuthorizationError("")
    setAuthMessage("")
    if (needsEmailCode && (!activeEmailChallenge || !/^\d{6}$/.test(emailCode))) {
      setEmailCodeError("Request and enter the 6-digit code sent to your email.")
      codeInput.current?.focus()
      return
    }
    const emailVerification = activeEmailChallenge ? { emailChallengeId: activeEmailChallenge.id, emailCode } : {}
    setSubmitting(true)
    try {
      if (
        showSignup &&
        role === "business" &&
        signupMethod === "subscription"
      ) {
        if (paidSignupResumeToken) {
          await apiRequest("/cashfree/business-signup/complete", {
            method: "POST",
            body: JSON.stringify({
              token: paidSignupResumeToken,
              password,
              ...emailVerification,
            }),
          })
          localStorage.removeItem(paidSignupKey)
          setHasPendingSignup(false)
          clearCashfreeReturn()
          setPaidSignupResumeToken("")
          const result = await onEnter(role, false, {
            name: accountName.trim(),
            businessName: businessName.trim(),
            phone,
            email: email.trim(),
            password,
            authorizationCode: "",
          }, true)
          if (!result.ok)
            setAuthMessage(
              result.message ?? "Unable to sign in after payment.",
            )
          return
        }
        if (hasPendingSignup && !retrySignupSetup) {
          await refreshSignup()
          return
        }
        if (!selectedTierPriceId)
          throw new Error("Choose a business plan.")
        const token = localStorage.getItem(paidSignupKey) ?? `${crypto.randomUUID()}.${crypto.randomUUID()}`
        localStorage.setItem(paidSignupKey, token)
        setHasPendingSignup(true)
        let checkout: CashfreeCheckout
        try {
          checkout = await apiRequest<CashfreeCheckout>("/cashfree/business-signup/preflight", {
            method: "POST",
            body: JSON.stringify({ name: accountName.trim(), businessName: businessName.trim(), phone, token,
              email: email.trim(), tierPriceId: selectedTierPriceId, kind: signupInterval === "monthly" ? signupPayment : "order" }),
          })
        } catch (error) {
          if ((error as { status?: number })?.status === 400 || (error as { status?: number })?.status === 429) {
            localStorage.removeItem(paidSignupKey)
            setHasPendingSignup(false)
          } else {
            setSignupCanResume(true)
            void refreshSignup()
          }
          throw error
        }
        setSignupCanResume(true)
        await openCashfree(checkout)
        return
      }
      const result = await onEnter(role, showSignup, {
        name: accountName.trim(),
        businessName: businessName.trim(),
        phone,
        email: email.trim(),
        password,
        authorizationCode,
        ...emailVerification,
      })
      if (!result.ok) {
        const message = result.message ?? "Unable to access this account."
        setAuthMessage(message)
        if (message.toLowerCase().includes("authorization code"))
          setAuthorizationError(message)
      }
    } catch (error) {
      setAuthMessage(
        error instanceof Error
          ? error.message
          : "Perklyn could not reach the server. Check your connection and try again.",
      )
    } finally {
      setSubmitting(false)
    }
  }
  const sendRecoveryEmail = async (event: FormEvent) => {
    event.preventDefault()
    setSubmitting(true)
    setRecoveryMessage("")
    const { error } = await supabase.auth.resetPasswordForEmail(
      recoveryEmail.trim(),
      { redirectTo: window.location.origin },
    )
    setSubmitting(false)
    setRecoveryMessage(
      error
        ? error.message
        : "Check your inbox for a secure password-reset link.",
    )
  }

  const chooseRole = (nextRole: Role) => {
    setRole(nextRole)
    setBusinessRole(null)
    setPassword("")
    setPhone("+91")
    setShowSignup(false)
    setShowRecovery(false)
    setAuthorizationError("")
    setAuthMessage("")
    setEmailChallenge(null)
    setEmailCode("")
    setEmailCodeError("")
    setSubscriptionTiers([])
    setSelectedTierPriceId("")
    setSignupMethod("subscription")
    setPaidSignupResumeToken("")
  }

  if (!role) {
    return (
      <main className="perklyn-entry">
        <div className="perklyn-entry-media" aria-hidden="true">
          <video
            src="/assets/perklyn-glass.mp4"
            poster="/assets/perklyn-glass.webp"
            autoPlay
            loop
            muted
            playsInline
            preload="auto"
          />
        </div>
        <nav className="perklyn-entry-nav perklyn-liquid-glass" aria-label="Perklyn">
          <button
            type="button"
            className="perklyn-entry-brand"
            onClick={() => window.location.reload()}
          >
            <span className="perklyn-entry-brand-mark">
              <img src="/perklyn-logo.svg" alt="" />
            </span>
            PERKLYN
          </button>
          <div className="perklyn-entry-links">
            <button type="button" onClick={() => chooseRole("customer")}>
              Customers
            </button>
            <button type="button" onClick={() => chooseRole("business")}>
              Business
            </button>
          </div>
          <button
            type="button"
            className="perklyn-entry-download"
            onClick={() => {
              window.location.href = "/download"
            }}
          >
            Get the app
          </button>
        </nav>

        <section className="perklyn-entry-stage">
          <div className="perklyn-entry-kicker">
            Loyalty, made for everyone
          </div>
          <h1>Every visit. More rewarding.</h1>
          <div className="perklyn-entry-dock perklyn-liquid-glass">
            <div className="perklyn-entry-dock-copy">
              <small>Welcome to Perklyn</small>
              <p>
                Choose how you use Perklyn and open the experience made for you.
              </p>
              <a href="/pricing" className="inline-flex min-h-11 w-fit items-center rounded text-sm font-bold text-[#5f258d] underline underline-offset-4 focus-visible:outline-2">View business pricing</a>
            </div>
            <div className="perklyn-entry-actions">
              <button
                type="button"
                className="perklyn-role-action"
                onClick={() => chooseRole("customer")}
              >
                <i>
                  <Icon name="card" size={19} />
                </i>
                <span>
                  <small>I am a</small>
                  <b>Customer</b>
                </span>
                <Icon name="arrow" size={17} />
              </button>
              <button
                type="button"
                className="perklyn-role-action is-business"
                onClick={() => chooseRole("business")}
              >
                <i>
                  <Icon name="building" size={19} />
                </i>
                <span>
                  <small>I represent a</small>
                  <b>Business</b>
                </span>
                <Icon name="arrow" size={17} />
              </button>
            </div>
          </div>
          <div className="perklyn-entry-footnote">
            Secure accounts powered by Supabase
            <button onClick={() => (window.location.href = "/privacy-policy")}>
              Privacy
            </button>
          </div>
        </section>
      </main>
    )
  }

  if (role === "business" && businessRole !== "owner") return (
    <main className="grid min-h-dvh place-items-center bg-[#f3ebf8] p-4 text-[#261934]">
      <section className="w-full max-w-lg rounded-3xl border border-[#dfcee9] bg-white p-6 shadow-lg sm:p-9">
        <Brand />
        <div className="mt-6">
          {businessRole === "worker" && submittedBusiness && workerStatus === "enabled" ? <WorkerLoginForm businessId={submittedBusiness.id} onBack={() => setBusinessRole(null)} onSubmit={onWorker} />
            : <div className="grid gap-4">
                <button type="button" className={`${staffButton} w-fit`} onClick={() => {
                  setSubmittedBusiness(null)
                  setWorkerAvailability(null)
                  setBusinessRole(null)
                  if (!choosingBusinessRole) setRole(null)
                }}>{choosingBusinessRole ? "Change Business ID" : "Back to Perklyn"}</button>
                <h1 ref={businessRoleHeading} tabIndex={-1} className="text-3xl font-extrabold tracking-tight">Business sign-in</h1>
                {choosingBusinessRole ? <>
                  <p className="text-sm font-semibold">Business ID: {submittedBusiness?.id}</p>
                  <p className="text-sm">{workerStatus === "enabled" ? "Are you signing in as the owner or a worker?" : "Worker sign-in isn’t available for this Business ID."}</p>
                  <div className={`grid gap-2 ${workerStatus === "enabled" ? "sm:grid-cols-2" : ""}`}>
                    <button type="button" className={staffPrimary} onClick={() => setBusinessRole("owner")}>Owner</button>
                    {workerStatus === "enabled" && <button type="button" className={staffButton} onClick={() => setBusinessRole("worker")}>Worker</button>}
                  </div>
                </> : <form aria-busy={checkingBusinessId} className="grid gap-3" onSubmit={(event) => {
                  event.preventDefault()
                  if (checkingBusinessId) return
                  setWorkerAvailability(null)
                  setSubmittedBusiness({ id: workerBusinessId })
                }}>
                  <p className="text-sm">Enter your Business ID to see the sign-in options for your business.</p>
                  <label className={staffLabel}>Business ID <input className={staffInput} inputMode="numeric" required pattern="[0-9]+" maxLength={16} value={workerBusinessId} onChange={(event) => {
                    setSubmittedBusiness(null)
                    setWorkerAvailability(null)
                    setBusinessRole(null)
                    setWorkerBusinessId(event.target.value.replace(/\D/g, ""))
                  }} /></label>
                  {checkingBusinessId && <p role="status" className="text-sm">Checking Business ID…</p>}
                  {workerStatus === "error" && <p role="alert" className="text-sm">Couldn’t check this Business ID. Try again.</p>}
                  <button className={staffPrimary} disabled={checkingBusinessId}>{workerStatus === "error" ? "Try again" : "Continue"}</button>
                  <button type="button" className={staffButton} onClick={() => setBusinessRole("owner")}>Sign in with phone number instead</button>
                </form>}
              </div>}
        </div>
      </section>
    </main>
  )

  return (
    <main
      className={`signin-shell perklyn-auth-shell ${
        !showRecovery && !showSignup ? "signin-shell-login" : ""
      }`}
      onPointerDown={() => setMascotBlink((blink) => blink + 1)}
    >
      <div className="perklyn-auth-media" aria-hidden="true">
        <video
          src="/assets/perklyn-glass.mp4"
          poster="/assets/perklyn-glass.webp"
          autoPlay
          loop
          muted
          playsInline
          preload="auto"
        />
      </div>
      <section className="signin-story">
        <div className="relative z-10 flex h-full max-w-[46rem] flex-col justify-between">
          <Brand light />
          <div className="max-w-[37rem] py-16">
            <div className="eyebrow text-[#ffaddb]">
              <Icon name="spark" size={17} /> Perklyn rewards
            </div>
            <div className="mt-6 text-[clamp(2.8rem,5.7vw,5.5rem)] font-extrabold leading-[.95] tracking-[-0.06em] text-white">
              Every visit. More rewarding.
            </div>
            <p className="mt-7 max-w-[34rem] text-lg leading-8 text-[#c5d7d0]">
              One beautifully simple place for businesses and customers to
              connect, earn, and grow.
            </p>
            {!showRecovery && !showSignup && (
              <div className="login-loyalty-visual">
                <div className="login-membership-card">
                  <div className="login-membership-head">
                    <span>
                      <Icon name="spark" size={16} />
                      Perklyn membership
                    </span>
                    <small>PLATINUM</small>
                  </div>
                  <div className="login-points">
                    <small>Available points</small>
                    <strong>2,480</strong>
                  </div>
                  <div className="login-progress">
                    <span>
                      <i />
                    </span>
                    <small>520 points to your next reward</small>
                  </div>
                </div>
                <div className="login-reward-chip">
                  <i>
                    <Icon name="gift" size={18} />
                  </i>
                  <span>
                    <small>Reward unlocked</small>
                    <b>Premium member benefit</b>
                  </span>
                </div>
              </div>
            )}
            <div className="mt-10 flex flex-wrap gap-x-8 gap-y-4 text-sm font-semibold text-white/90">
              <span className="flex items-center gap-2">
                <i className="check-dot">
                  <Icon name="check" size={13} />
                </i>
                Always in sync
              </span>
              <span className="flex items-center gap-2">
                <i className="check-dot">
                  <Icon name="check" size={13} />
                </i>
                Secure by design
              </span>
              <span className="flex items-center gap-2">
                <i className="check-dot">
                  <Icon name="check" size={13} />
                </i>
                Works everywhere
              </span>
            </div>
          </div>
          <div className="text-sm text-white/45">
            Loved by local businesses and their customers.
          </div>
        </div>
      </section>

      <section className="signin-form-panel">
        <div className="w-full max-w-[31rem]">
          <div className="mb-10 lg:hidden">
            <Brand />
            {!showRecovery && !showSignup && (
              <div className="login-mobile-intro">
                Premium loyalty, points, and rewards in one place.
              </div>
            )}
          </div>
          <button
            type="button"
            className="auth-change-role"
            onClick={() => {
              if (role === "business" && !showSignup && !showRecovery) setBusinessRole(null)
              else setRole(null)
              setShowSignup(false)
              setShowRecovery(false)
              setPassword("")
              setAuthMessage("")
            }}
          >
            <span>←</span> Change account type
          </button>
          {!showRecovery && !showSignup && (
            <div className="login-mascot" aria-hidden="true">
              <svg viewBox="0 0 240 220" role="presentation">
                <defs>
                  <linearGradient
                    id="ghost-body"
                    x1="48"
                    y1="25"
                    x2="177"
                    y2="194"
                    gradientUnits="userSpaceOnUse"
                  >
                    <stop stopColor="#ffffff" />
                    <stop offset=".55" stopColor="#eaf8f5" />
                    <stop offset="1" stopColor="#72e3d7" />
                  </linearGradient>
                </defs>
                <path
                  className="simple-ghost-body"
                  d="M120 14c-48 0-84 35-84 82v60c0 19 9 34 22 34 13 0 17-18 30-18 14 0 16 29 32 29 17 0 19-29 33-29 13 0 17 18 30 18 13 0 22-15 22-34V96c0-47-37-82-85-82Z"
                  fill="url(#ghost-body)"
                />
                <path
                  className="simple-ghost-highlight"
                  d="M66 73c7-23 24-37 46-42"
                />
                <g key={mascotBlink} className="simple-ghost-eye">
                  <rect
                    x="88"
                    y="76"
                    width="21"
                    height="42"
                    rx="10.5"
                    fill="#25b9ad"
                    transform="rotate(-24 98.5 97)"
                  />
                  <rect
                    x="132"
                    y="69"
                    width="21"
                    height="42"
                    rx="10.5"
                    fill="#25b9ad"
                    transform="rotate(-24 142.5 90)"
                  />
                </g>
              </svg>
            </div>
          )}
          <div
            className={`text-3xl font-extrabold tracking-[-0.04em] ${
              showRecovery || showSignup ? "text-[#3b1765]" : "text-white"
            }`}
          >
            {showRecovery
              ? "Reset your password"
              : showSignup
                ? "Create your account"
                : "Welcome back"}
          </div>
          <p className="mt-3 text-[#7c6f84]">
            {showRecovery
              ? "We’ll email you a secure link to choose a new password."
              : showSignup
                ? `Create your ${role} account to continue.`
                : `Sign in to your ${role} account to continue.`}
          </p>

          {!showRecovery && (
            <div className="selected-role-banner mt-8">
              <i>
                <Icon
                  name={role === "customer" ? "card" : "building"}
                  size={18}
                />
              </i>
              <span>
                <small>Account type</small>
                <b>{role === "customer" ? "Customer" : "Business"}</b>
              </span>
              <button type="button" onClick={() => setRole(null)}>
                Change
              </button>
            </div>
          )}

          {showRecovery ? (
            <form onSubmit={sendRecoveryEmail} className="mt-8 space-y-5">
              <label className="field-label">
                Email address
                <input
                  required
                  className="field"
                  type="email"
                  autoComplete="email"
                  value={recoveryEmail}
                  onChange={(event) => setRecoveryEmail(event.target.value)}
                  placeholder="you@example.com"
                />
              </label>
              {recoveryMessage && (
                <div
                  className="rounded-xl bg-[#f3e8ff] p-4 text-sm font-semibold text-[#7b23c7]"
                  role="status"
                >
                  {recoveryMessage}
                </div>
              )}
              <Button
                disabled={submitting}
                type="submit"
                className="w-full justify-center py-4"
              >
                {submitting ? <InlineLoading label="Sending reset link" /> : "Email reset link"}{" "}
                {!submitting && <Icon name="arrow" size={18} />}
              </Button>
              <button
                type="button"
                onClick={() => {
                  setShowRecovery(false)
                  setRecoveryMessage("")
                }}
                className="w-full text-center text-sm font-extrabold text-[#7b23c7] hover:underline"
              >
                Back to sign in
              </button>
            </form>
          ) : (
            <>
              <form onSubmit={submit} className="mt-7 space-y-5">
                {showSignup && (
                  <label className="field-label">
                    Full name
                    <input
                      required
                      className="field"
                      value={accountName}
                      onChange={(event) => setAccountName(event.target.value)}
                      placeholder={
                        role === "customer"
                          ? "Your full name"
                          : "Owner's full name"
                      }
                    />
                  </label>
                )}
                {showSignup && role === "business" && (
                  <label className="field-label">
                    Business name
                    <input
                      required
                      className="field"
                      value={businessName}
                      onChange={(event) => setBusinessName(event.target.value)}
                      placeholder="Your business name"
                    />
                  </label>
                )}
                <label className="field-label">
                  Phone number
                  {paidSignupResumeToken ? <input className="field" value={phone} readOnly /> : <PhoneField
                    key={role}
                    onChange={setPhone}
                  />}
                </label>
                {showSignup && (
                  <label className="field-label">
                    Email address
                    <input
                      required
                      className="field"
                      type="email"
                      autoComplete="email"
                      value={email}
                      readOnly={Boolean(paidSignupResumeToken)}
                      onChange={(event) => setEmail(event.target.value)}
                      placeholder="you@example.com"
                    />
                    <span className="field-help">
                      {needsEmailCode ? "We’ll send a one-time code to verify this email. You won’t need a code to sign in." : "You’ll verify this email when you finish creating your account after checkout."}
                    </span>
                  </label>
                )}
                {needsEmailCode && (
                  <fieldset className="grid gap-2 rounded-xl border border-[#d9c7e7] p-3 text-sm text-[#45206f]">
                    <legend className="px-1 font-bold">Verify your email</legend>
                    {activeEmailChallenge && <label className="field-label">
                      6-digit email code
                      <input ref={codeInput} required className="field min-h-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]"
                        type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="[0-9]{6}"
                        value={emailCode} onChange={(event) => { setEmailCode(event.target.value.replace(/\D/g, "").slice(0, 6)); setEmailCodeError("") }} />
                    </label>}
                    <Button type="button" variant="secondary" className="min-h-11 justify-center focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]"
                      disabled={submitting || emailCodeSending || resendSeconds > 0} onClick={requestEmailCode}>
                      {emailCodeSending ? "Sending code…" : resendSeconds > 0 ? `Resend code in ${resendSeconds}s` : activeEmailChallenge ? "Resend code" : "Send email code"}
                    </Button>
                    {activeEmailChallenge && <p role="status">Code sent to {email.trim()}. Check your inbox or spam folder. The code expires after 10 minutes.</p>}
                    {emailCodeError && <p role="alert">{emailCodeError}</p>}
                  </fieldset>
                )}
                {(!showSignup || role !== "business" || signupMethod === "code" || paidSignupResumeToken) && <label className="field-label">
                  Password
                  <div className="password-field">
                    <input
                      required
                      minLength={showSignup ? 10 : undefined}
                      autoComplete={
                        showSignup ? "new-password" : "current-password"
                      }
                      className="field"
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      placeholder={
                        showSignup
                          ? "At least 10 characters"
                          : "Enter your password"
                      }
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      aria-label={
                        showPassword ? "Hide password" : "Show password"
                      }
                    >
                      <Icon name="eye" size={18} />
                      <span>{showPassword ? "Hide" : "Show"}</span>
                    </button>
                  </div>
                </label>}
                {showSignup && role === "business" && (
                  <div className="subscription-signup">
                    <a className="inline-flex min-h-11 items-center self-start rounded text-sm font-bold text-[#662392] underline underline-offset-4 focus-visible:outline-2" href="/pricing">Compare business plans</a>
                    {signupMethod === "subscription" && (
                      <p className="subscription-signup-note">
                        Secure checkout by Cashfree. The listed price includes applicable tax.
                      </p>
                    )}
                    {hasPendingSignup && !paidSignupResumeToken && (
                      <div className="grid gap-2">
                        <Button type="button" variant="secondary" disabled={checkingSignupPayment} onClick={() => void refreshSignup()}>
                          {checkingSignupPayment ? "Checking payment…" : "Check payment status"}
                        </Button>
                        {signupCanResume && (
                          <Button type="button" variant="secondary" disabled={checkingSignupPayment} onClick={() => void resumeSignup()}>
                            Resume Cashfree checkout
                          </Button>
                        )}
                      </div>
                    )}
                    {signupMethod === "subscription" && (!hasPendingSignup || retrySignupSetup) && !paidSignupResumeToken &&
                      <CashfreePaymentOption interval={signupInterval} kind={signupPayment} change={setSignupPayment} />}
                    {subscriptionTiers.length > 0 && !paidSignupResumeToken && (
                      <div className="subscription-signup-methods">
                        <button
                          type="button"
                          className={
                            signupMethod === "subscription" ? "active" : ""
                          }
                          onClick={() => setSignupMethod("subscription")}
                        >
                          Sign up online
                        </button>
                        <button
                          type="button"
                          className={signupMethod === "code" ? "active" : ""}
                          onClick={() => setSignupMethod("code")}
                        >
                          I have an access code
                        </button>
                      </div>
                    )}
                    {tiersLoading && (
                      <div className="subscription-signup-note">
                        <InlineLoading label="Loading subscription plans" />
                      </div>
                    )}
                    {!tiersLoading && subscriptionTiers.length === 0 && (
                      <div className="subscription-signup-note">
                        Online subscriptions are coming soon. Businesses with a
                        private access code can continue below.
                      </div>
                    )}
                    {signupMethod === "subscription" && !paidSignupResumeToken &&
                      subscriptionTiers.length > 0 && (
                        <div className="subscription-tier-options">
                          {subscriptionTiers.flatMap((tier) =>
                            tier.prices.map((price) => (
                              <button
                                type="button"
                                key={price.id}
                                className={
                                  selectedTierPriceId === price.id
                                    ? "active"
                                    : ""
                                }
                                onClick={() =>
                                  setSelectedTierPriceId(price.id)
                                }
                              >
                                <span>
                                  <span className="subscription-tier-heading"><b>{tier.name}</b></span>
                                  <small>
                                    {tier.description ||
                                      tier.entitlements.join(" · ")}
                                  </small>
                                  {price.interval === "annual" &&
                                    tier.annualBillingMonths === 10 && (
                                      <small className="subscription-tier-saving">
                                        Pay for 10 months · get 2 months free
                                      </small>
                                    )}
                                </span>
                                <strong>
                                  {formatSubscriptionPrice(
                                    price.amountPaise,
                                    price.currency,
                                  )}
                                  <small>
                                    /{price.interval === "monthly" ? "mo" : "yr"}
                                  </small>
                                </strong>
                              </button>
                            )),
                          )}
                          <small className="subscription-tax-note">
                            Any applicable tax is shown at checkout. Renews automatically until cancelled.
                          </small>
                        </div>
                      )}
                  </div>
                )}
                {showSignup && role === "business" && (
                  <label
                    className="field-label"
                    hidden={signupMethod === "subscription"}
                  >
                    Business authorization code
                    <input
                      required={signupMethod === "code"}
                      className={`field ${
                        authorizationError ? "field-error" : ""
                      }`}
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      value={authorizationCode}
                      onChange={(event) => {
                        setAuthorizationCode(
                          event.target.value.replace(/\D/g, ""),
                        )
                        setAuthorizationError("")
                      }}
                      placeholder="Enter your private access code"
                    />
                    <span className="field-help">
                      This code is provided privately with your business
                      license.
                    </span>
                    {authorizationError && (
                      <span className="field-error-message" role="alert">
                        {authorizationError}
                      </span>
                    )}
                  </label>
                )}
                {!showSignup && (
                  <div className="flex items-center justify-between text-sm">
                    <label className="flex items-center gap-2 text-[#7c6f84]">
                      <input type="checkbox" className="accent-[#7b23c7]" />
                      Remember me
                    </label>
                    <button
                      type="button"
                      onClick={() => {
                        setShowRecovery(true)
                        setAuthMessage("")
                      }}
                      className="font-bold text-[#7b23c7]"
                    >
                      Forgot password?
                    </button>
                  </div>
                )}
                <Button
                  disabled={submitting || (needsEmailCode && emailCodeSending) || (showSignup && role === "business" && signupMethod === "subscription" && hasPendingSignup && !retrySignupSetup && !paidSignupResumeToken)}
                  type="submit"
                  className={`w-full justify-center py-4 ${
                    showSignup ? "" : "auth-signin-button"
                  }`}
                >
                  {submitting
                    ? <InlineLoading label={showSignup ? "Preparing account" : "Signing in"} />
                    : showSignup
                      ? role === "business" &&
                        signupMethod === "subscription"
                        ? paidSignupResumeToken ? "Finish creating account" : "Continue to Cashfree"
                        : `Create ${role} account`
                      : `Sign in as ${role}`}{" "}
                  {!submitting && <Icon name="arrow" size={18} />}
                </Button>
              </form>
              <div className="mt-8 text-center text-sm text-[#7c6f84]">
                {showSignup ? "Already have an account? " : "New to Perklyn? "}
                <button
                  type="button"
                  onClick={() => {
                    setShowSignup(!showSignup)
                    setAuthorizationError("")
                    setAuthMessage("")
                    setEmailChallenge(null)
                    setEmailCode("")
                    setEmailCodeError("")
                  }}
                  className="font-extrabold text-[#7b23c7] hover:underline"
                >
                  {showSignup ? "Sign in" : "Create an account"}
                </button>
              </div>
            </>
          )}
          <div className="mt-8 rounded-2xl border border-[#dce6e1] bg-[#f7faf8] p-4 text-center text-xs leading-5 text-[#6a7b75]">
            Your account data is securely synchronized through Supabase across
            supported devices.
            <br />
            <button
              type="button"
              className="mt-2 font-extrabold text-[#ff4fa3] hover:underline"
              onClick={() => {
                window.location.href = "/privacy-policy"
              }}
            >
              Privacy Policy
            </button>
          </div>
        </div>
      </section>
      {authMessage && (
        <div className="auth-toast" role="alert">
          <i>
            <Icon name="users" size={20} />
          </i>
          <div>
            <b>{showSignup ? "Account creation failed" : "Sign in failed"}</b>
            <span>{authMessage}</span>
          </div>
          <button onClick={() => setAuthMessage("")}>Try again</button>
          <button
            className="toast-close"
            onClick={() => setAuthMessage("")}
            aria-label="Close"
          >
            ×
          </button>
        </div>
      )}
    </main>
  )
}

function DashboardHeader({
  title,
  subtitle,
  onLogout,
  onSettings,
  onNotifications,
  unreadCount = 0,
  customer = false,
  floating = false,
}: {
  title: string
  subtitle: string
  onLogout: () => void
  onSettings: () => void
  onNotifications: () => void
  unreadCount?: number
  customer?: boolean
  floating?: boolean
}) {
  return (
    <header className={`dashboard-header ${floating ? "floating-header" : ""}`}>
      <div className="top-brand-island">
        <Brand light />
      </div>
      <div className="header-identity hidden flex-1 items-center justify-center md:flex">
        <div className="text-center">
          <div
            className={`font-extrabold ${
              customer ? "text-white" : "text-[#3b1765]"
            }`}
          >
            {title}
          </div>
          <div className="text-xs text-[#7c8b86]">{subtitle}</div>
        </div>
      </div>
      <div className="header-actions flex items-center gap-2">
        <button
          className="icon-button notification-button"
          onClick={onNotifications}
          aria-label={`Notifications${
            unreadCount ? `, ${unreadCount} unread` : ""
          }`}
        >
          <Icon name="bell" size={20} />
          {unreadCount > 0 && (
            <span>{unreadCount > 9 ? "9+" : unreadCount}</span>
          )}
        </button>
        <button
          className="icon-button"
          onClick={onSettings}
          aria-label="Settings"
        >
          <Icon name="settings" size={20} />
        </button>
        <button
          onClick={onLogout}
          className="icon-button"
          aria-label="Sign out"
        >
          <Icon name="logout" size={20} />
        </button>
      </div>
    </header>
  )
}

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const { theme, toggleTheme } = useAppTheme()
  const [showAiUpcoming, setShowAiUpcoming] = useState(false)
  const callSupport = () => {
    window.location.href = "tel:+917010113277"
  }
  const messageSupport = () => {
    window.location.href = "sms:+917010113277"
  }
  const emailSupport = () => {
    window.location.href =
      "mailto:nishanth@perklyn.in?subject=Perklyn%20support"
  }
  const requestAccountDeletion = () => {
    window.location.href = "/delete-account-request"
  }
  return (
    <div className="modal-backdrop card-editor-backdrop" onMouseDown={onClose}>
      <section
        className="settings-dialog"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div>
            <div className="page-kicker">Settings</div>
            <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
              Settings & support
            </div>
            <p className="mt-2 text-sm text-[#84768c]">
              Manage your app experience or contact Perklyn customer care.
            </p>
          </div>
          <button className="icon-button" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="support-options">
          <button onClick={callSupport}>
            <i>
              <Icon name="phone" size={22} />
            </i>
            <span>
              <b>Call customer care</b>
              <small>+91 70101 13277</small>
              <em>Call us for help with your account or rewards</em>
            </span>
            <Icon name="chevron" size={18} />
          </button>
          <button onClick={emailSupport}>
            <i>
              <Icon name="card" size={22} />
            </i>
            <span>
              <b>Email customer care</b>
              <small>nishanth@perklyn.in</small>
              <em>Usually replies within one business day</em>
            </span>
            <Icon name="chevron" size={18} />
          </button>
          <button onClick={messageSupport}>
            <i>
              <Icon name="phone" size={22} />
            </i>
            <span>
              <b>Message customer care</b>
              <small>+91 70101 13277</small>
              <em>Send a message from your phone</em>
            </span>
            <Icon name="chevron" size={18} />
          </button>
          <button
            className="appearance-option"
            type="button"
            onClick={(event) => toggleTheme(event.currentTarget)}
            aria-pressed={theme === "dark"}
          >
            <i>
              <Icon name={theme === "dark" ? "spark" : "settings"} size={22} />
            </i>
            <span>
              <b>Dark mode</b>
              <small>{theme === "dark" ? "On" : "Off"}</small>
              <em>Light mode is the default appearance</em>
            </span>
            <span className={`settings-switch ${theme === "dark" ? "on" : ""}`}>
              <span />
            </span>
          </button>
          <button
            className="ai-support-option"
            onClick={() => setShowAiUpcoming(true)}
          >
            <i>
              <Icon name="spark" size={22} />
            </i>
            <span>
              <b>AI customer service</b>
              <small>{showAiUpcoming ? "Upcoming" : "Coming soon"}</small>
              <em>
                {showAiUpcoming
                  ? "Upcoming — our AI support assistant is in development."
                  : "Get instant help from Perklyn’s AI assistant"}
              </em>
            </span>
            <Icon name="chevron" size={18} />
          </button>
          <button
            className="account-delete-option"
            onClick={requestAccountDeletion}
          >
            <i>
              <Icon name="users" size={22} />
            </i>
            <span>
              <b>Request account deletion</b>
              <small>Customer and business accounts</small>
              <em>Send a verified deletion request to Perklyn Support</em>
            </span>
            <Icon name="chevron" size={18} />
          </button>
        </div>
        {showAiUpcoming && (
          <div className="ai-upcoming-message" role="status">
            <Icon name="spark" size={18} />
            <span>
              <b>Upcoming</b>
              AI customer service is currently in development.
            </span>
          </div>
        )}
        <div className="support-note">
          <Icon name="check" size={17} />
          <span>
            Need help? Message or call +91 70101 13277, or email
            nishanth@perklyn.in. For point or reward questions, include the
            business name and your registered phone number.
          </span>
        </div>
      </section>
    </div>
  )
}

function BusinessSubscriptionDialog({
  merchant,
  onClose,
  onChanged,
}: {
  merchant: Business
  onClose: () => void
  onChanged: () => void
}) {
  const { theme, toggleTheme } = useAppTheme()
  const [showAiUpcoming, setShowAiUpcoming] = useState(false)
  const [subscription, setSubscription] =
    useState<BusinessSubscription | null>(merchant.subscription ?? null)
  const [tiers, setTiers] = useState<SubscriptionTier[]>([])
  const [selectedPriceId, setSelectedPriceId] = useState("")
  const [billingPayment, setBillingPayment] = useState<CashfreeKind>("order")
  const billingInterval = tiers.flatMap(tier => tier.prices).find(price => price.id === selectedPriceId)?.interval
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(true)
  const [pendingCheckout, setPendingCheckout] = useState(() => Boolean(sessionStorage.getItem(businessCheckoutKey(merchant.id))))
  const [canResumeCheckout, setCanResumeCheckout] = useState(false)
  const [pendingMandate, setPendingMandate] = useState(false)
  const [checkingPayment, setCheckingPayment] = useState(false)
  const closeSubscriptionButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const opener = document.activeElement
    closeSubscriptionButton.current?.focus()
    return () => { if (opener instanceof HTMLElement && opener.isConnected) opener.focus() }
  }, [])
  const load = async () => {
    setBusy(true)
    try {
      const [current, available] = await Promise.all([
        apiRequest<{ subscription: BusinessSubscription }>(
          `/subscription/me?businessId=${merchant.id}`,
        ),
        apiRequest<{ tiers: SubscriptionTier[] }>(`/subscription/tiers?businessId=${merchant.id}`),
      ])
      setSubscription(current.subscription)
      const tiers = inrTiers(available.tiers)
      setTiers(tiers)
      const prices = tiers.flatMap((tier) => tier.prices)
      setSelectedPriceId(
        prices.find((price) => price.id === current.subscription.tierPriceId)?.id ?? prices[0]?.id ?? "",
      )
      setMessage("")
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to load subscription details.",
      )
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    load()
  }, [merchant.id])

  const refreshCheckout = async () => {
    const attemptId = sessionStorage.getItem(businessCheckoutKey(merchant.id))
    setCheckingPayment(true)
    try {
      const result = await apiRequest<CashfreeCheckout>(
        "/cashfree/subscription/status",
        { method: "POST", body: JSON.stringify({ businessId: merchant.id, attemptId }) },
      )
      setCanResumeCheckout(result.status === "pending" && result.canResume === true)
      setPendingMandate(result.kind === "subscription" && (result.status === "pending" || result.status === "authorized"))
      if (result.status === "paid" || result.status === "failed" || result.status === "none") {
        sessionStorage.removeItem(businessCheckoutKey(merchant.id))
        setPendingCheckout(false)
        if (result.status !== "none" && (attemptId || cashfreeReturnFlow() === "subscription")) {
          clearCashfreeReturn()
          await load()
          if (result.status === "paid") onChanged()
          setMessage(result.status === "paid" ? "Payment confirmed. Your plan is active." : "Checkout closed. You can start a new payment.")
        }
        return false
      }
      if (result.attemptId) sessionStorage.setItem(businessCheckoutKey(merchant.id), result.attemptId)
      setPendingCheckout(true)
      setMessage(result.status === "authorized"
        ? `Mandate authorised. Access starts after the first plan charge. Reference: ${result.reference}.`
        : result.status === "review"
          ? `Contact support with ${result.reference}; do not pay again.`
          : `Waiting for Cashfree to confirm payment. Check again without paying twice. Reference: ${result.reference}.`)
      return result.status === "pending"
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to check payment. Contact support if you already paid.")
      return false
    } finally { setCheckingPayment(false) }
  }

  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    if (!busy) {
      const poll = async (index: number) => {
        if (await refreshCheckout() && active && index < 2)
          timer = setTimeout(() => void poll(index + 1), 2500 * (index + 1))
      }
      void poll(0)
    }
    return () => { active = false; clearTimeout(timer) }
  }, [merchant.id, busy])

  const subscribe = async () => {
    if (pendingCheckout) return
    if (!selectedPriceId) {
      setMessage("Choose a subscription tier.")
      return
    }
    setBusy(true)
    setMessage("")
    try {
      const requestId = crypto.randomUUID()
      const checkout = await apiRequest<CashfreeCheckout>("/cashfree/subscription/checkout", {
        method: "POST", body: JSON.stringify({ businessId: merchant.id, tierPriceId: selectedPriceId, requestId,
          kind: billingInterval === "monthly" ? billingPayment : "order" }),
      })
      if (checkout.attemptId) sessionStorage.setItem(businessCheckoutKey(merchant.id), checkout.attemptId)
      setPendingCheckout(true)
      await openCashfree(checkout)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to activate subscription.",
      )
    } finally { setBusy(false) }
  }

  const resumeBusinessPayment = async () => {
    setCheckingPayment(true)
    try {
      const result = await apiRequest<CashfreeCheckout>("/cashfree/subscription/resume", {
        method: "POST", body: JSON.stringify({ businessId: merchant.id, attemptId: sessionStorage.getItem(businessCheckoutKey(merchant.id)) }),
      })
      if (result.sessionId) await openCashfree(result)
      await refreshCheckout()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to resume Cashfree checkout.")
    } finally { setCheckingPayment(false) }
  }

  const cancel = async () => {
    if (
      !window.confirm(
        "Stop automatic payments? Any confirmed paid access will continue until its expiry date.",
      )
    )
      return
    setBusy(true)
    try {
      await apiRequest("/cashfree/subscription/cancel", {
        method: "POST",
        body: JSON.stringify({
          businessId: merchant.id,
        }),
      })
      await load()
      onChanged()
      setPendingMandate(false)
      setMessage("Automatic renewal stopped. Any paid access continues until it expires.")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to cancel subscription.",
      )
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop card-editor-backdrop" onMouseDown={onClose}>
      <section
        className="settings-dialog business-subscription-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="business-subscription-title"
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose()
          if (event.key !== "Tab") return
          const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
            "button:not([disabled]), select:not([disabled]), input:not([disabled]), textarea:not([disabled]), a[href]",
          )).filter((element) => element.getClientRects().length > 0)
          const first = controls[0]
          const last = controls[controls.length - 1]
          if (event.shiftKey && document.activeElement === first && last) {
            event.preventDefault()
            last.focus()
          } else if (!event.shiftKey && document.activeElement === last && first) {
            event.preventDefault()
            first.focus()
          }
        }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div>
            <div className="page-kicker">Business subscription</div>
            <div id="business-subscription-title" className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
              Plan and billing
            </div>
            <p className="mt-2 text-sm text-[#84768c]">
              Manage access, renewal, and your published Perklyn tier.
            </p>
          </div>
          <button ref={closeSubscriptionButton} className="icon-button min-h-11 min-w-11" aria-label="Close plan and billing" onClick={onClose}>
            ×
          </button>
        </div>
        {busy && !subscription ? (
          <div className="subscription-dialog-loading"><InlineLoading label="Loading subscription" /></div>
        ) : (
          <>
            <div
              className={`subscription-status-card ${
                subscription?.effectiveAccess ? "active" : "restricted"
              }`}
            >
              <span>
                {subscription?.exempt
                  ? "Subscription exempt"
                  : subscription?.tierName || "Payment required"}
              </span>
              <strong>
                {subscription?.effectiveAccess ? "Access active" : "Access restricted"}
              </strong>
              <small>
                {subscription?.cancelAtPeriodEnd
                  ? `Access ends ${subscription.currentPeriodEnd ? new Date(subscription.currentPeriodEnd).toLocaleDateString("en-IN") : "after the paid period"}`
                  : subscription?.graceEndsAt
                    ? `Grace period until ${new Date(subscription.graceEndsAt).toLocaleString("en-IN")}`
                    : subscription?.currentPeriodEnd
                      ? `${subscription.cashfreeRenewing ? "Paid through" : "Access ends"} ${new Date(subscription.currentPeriodEnd).toLocaleDateString("en-IN")}`
                      : subscription?.exempt
                        ? "No recurring payment is required."
                        : subscription?.reason || "Choose a plan to continue."}
              </small>
            </div>
            {!pendingCheckout && subscription?.canStartCheckout && !tiers.length && (
              <p className="subscription-dialog-message">Online checkout is unavailable right now. Contact Perklyn support for help.</p>
            )}
            {!pendingCheckout && subscription?.canStartCheckout && tiers.length > 0 && (
              <label className="field-label subscription-plan-select">
                Choose plan
                <select
                  className="field"
                  value={selectedPriceId}
                  onChange={(event) => setSelectedPriceId(event.target.value)}
                >
                  {tiers.flatMap((tier) =>
                    tier.prices.map((price) => (
                      <option key={price.id} value={price.id}>
                        {tier.name} · {price.interval} ·{" "}
                        {formatSubscriptionPrice(
                          price.amountPaise,
                          price.currency,
                        )}
                        {price.interval === "annual" &&
                        tier.annualBillingMonths === 10
                          ? " · 2 months free"
                          : ""}
                      </option>
                    )),
                  )}
                </select>
              </label>
            )}
            {!pendingCheckout && subscription?.canStartCheckout && tiers.length > 0 &&
              <CashfreePaymentOption interval={billingInterval} kind={billingPayment} change={setBillingPayment} />}
            {message && <div className="subscription-dialog-message" role="status">{message}</div>}
            <div className="subscription-dialog-actions">
              {pendingCheckout && (
                <Button variant="secondary" disabled={busy || checkingPayment} onClick={() => void refreshCheckout()}>
                  {checkingPayment ? "Checking payment…" : "Check payment status"}
                </Button>
              )}
              {canResumeCheckout && pendingCheckout && (
                <Button variant="secondary" disabled={busy || checkingPayment} onClick={() => void resumeBusinessPayment()}>Resume Cashfree checkout</Button>
              )}
              {!pendingCheckout && subscription?.canStartCheckout && tiers.length > 0 && (
                <Button disabled={busy || checkingPayment || !selectedPriceId || tiers.length === 0} onClick={subscribe}>
                  Continue to Cashfree
                </Button>
              )}
              {(subscription?.cashfreeRenewing || pendingMandate) && (
                <Button variant="secondary" disabled={busy || checkingPayment} onClick={cancel}>Cancel automatic renewal</Button>
              )}
            </div>
            <div className="business-settings-support">
              <BusinessSupport key={merchant.id} businessId={merchant.id} request={apiRequest} />
              <div>
                <b>Customer care & appearance</b>
                <span>Support options for your business account</span>
              </div>
              <div className="support-options">
                <button
                  onClick={() => {
                    window.location.href = "sms:+917010113277"
                  }}
                >
                  <i>
                    <Icon name="phone" size={22} />
                  </i>
                  <span>
                    <b>Message customer care</b>
                    <small>+91 70101 13277</small>
                    <em>Send us a message for business account support</em>
                  </span>
                  <Icon name="chevron" size={18} />
                </button>
                <button
                  onClick={() => {
                    window.location.href =
                      "mailto:nishanth@perklyn.in?subject=Perklyn%20business%20support"
                  }}
                >
                  <i>
                    <Icon name="card" size={22} />
                  </i>
                  <span>
                    <b>Email customer care</b>
                    <small>nishanth@perklyn.in</small>
                    <em>Usually replies within one business day</em>
                  </span>
                  <Icon name="chevron" size={18} />
                </button>
                <button
                  className="appearance-option"
                  type="button"
                  onClick={(event) => toggleTheme(event.currentTarget)}
                  aria-pressed={theme === "dark"}
                >
                  <i>
                    <Icon
                      name={theme === "dark" ? "spark" : "settings"}
                      size={22}
                    />
                  </i>
                  <span>
                    <b>Dark mode</b>
                    <small>{theme === "dark" ? "On" : "Off"}</small>
                    <em>Light mode is the default appearance</em>
                  </span>
                  <span
                    className={`settings-switch ${theme === "dark" ? "on" : ""}`}
                  >
                    <span />
                  </span>
                </button>
                <button
                  className="ai-support-option"
                  onClick={() => setShowAiUpcoming(true)}
                >
                  <i>
                    <Icon name="spark" size={22} />
                  </i>
                  <span>
                    <b>AI customer service</b>
                    <small>{showAiUpcoming ? "Upcoming" : "Coming soon"}</small>
                    <em>Get instant help from Perklyn’s AI assistant</em>
                  </span>
                  <Icon name="chevron" size={18} />
                </button>
              </div>
              {showAiUpcoming && (
                <div className="ai-upcoming-message" role="status">
                  <Icon name="spark" size={18} />
                  <span>
                    <b>Upcoming</b>
                    AI customer service is currently in development.
                  </span>
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  )
}

function NotificationCenter({
  role,
  notifications,
  unreadCount,
  preferences,
  permission,
  busy,
  message,
  onClose,
  onEnable,
  onDisable,
  onPreference,
  onOpenNotification,
  onReadAll,
}: {
  role: Role
  notifications: PerklynNotification[]
  unreadCount: number
  preferences: NotificationPreferences | null
  permission: string
  busy: boolean
  message: string
  onClose: () => void
  onEnable: () => void
  onDisable: () => void
  onPreference: (field: keyof NotificationPreferences, value: boolean) => void
  onOpenNotification: (notification: PerklynNotification) => void
  onReadAll: () => void
}) {
  const supported = isPushSupported()
  return (
    <div className="modal-backdrop notification-backdrop" onMouseDown={onClose}>
      <section
        className="notification-center"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="notification-center-header">
          <div>
            <div className="page-kicker">Perklyn updates</div>
            <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
              Notifications
            </div>
            <p className="mt-2 text-sm text-[#84768c]">
              {unreadCount
                ? `${unreadCount} unread update${unreadCount === 1 ? "" : "s"}`
                : "You’re all caught up."}
            </p>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <div className="notification-device-card">
          <div>
            <b>Device notifications</b>
            <span>
              {!supported
                ? "Not supported by this browser"
                : permission === "denied"
                  ? "Blocked in browser settings"
                  : preferences?.pushEnabled
                    ? "Enabled on this device"
                    : "Get updates even when Perklyn is closed"}
            </span>
          </div>
          {supported &&
            permission !== "denied" &&
            (preferences?.pushEnabled ? (
              <Button disabled={busy} variant="secondary" onClick={onDisable}>
                Turn off
              </Button>
            ) : (
              <Button disabled={busy} onClick={onEnable}>
                Enable
              </Button>
            ))}
        </div>
        {permission === "denied" && (
          <div className="notification-warning">
            Notifications are blocked. Open your browser or app site settings,
            allow notifications for Perklyn, then return here.
          </div>
        )}
        {message && (
          <div className="notification-message" role="status">
            {message}
          </div>
        )}
        {preferences && (
          <div className="notification-preferences">
            <div className="text-sm font-extrabold text-[#45206f]">
              What you receive
            </div>
            {role === "customer" ? (
              <>
                <label>
                  <span>
                    <b>Loyalty activity</b>
                    <small>Point changes and verified rewards</small>
                  </span>
                  <input
                    type="checkbox"
                    checked={preferences.loyaltyActivity}
                    onChange={(event) =>
                      onPreference("loyaltyActivity", event.target.checked)
                    }
                  />
                </label>
                <label>
                  <span>
                    <b>Business updates</b>
                    <small>
                      Offers and announcements from joined businesses
                    </small>
                  </span>
                  <input
                    type="checkbox"
                    checked={preferences.businessUpdates}
                    onChange={(event) =>
                      onPreference("businessUpdates", event.target.checked)
                    }
                  />
                </label>
              </>
            ) : (
              <label>
                <span>
                  <b>Business operations</b>
                  <small>New members and reward claims</small>
                </span>
                <input
                  type="checkbox"
                  checked={preferences.businessOperations}
                  onChange={(event) =>
                    onPreference("businessOperations", event.target.checked)
                  }
                />
              </label>
            )}
          </div>
        )}
        <div className="notification-list-heading">
          <b>Inbox</b>
          {unreadCount > 0 && (
            <button onClick={onReadAll}>Mark all as read</button>
          )}
        </div>
        <div className="notification-list">
          {notifications.length === 0 ? (
            <div className="notification-empty">
              <i>
                <Icon name="bell" size={22} />
              </i>
              <b>No notifications yet</b>
              <span>
                Account activity and business updates will appear here.
              </span>
            </div>
          ) : (
            notifications.map((notification) => (
              <button
                key={notification.id}
                className={`notification-row ${
                  notification.readAt ? "" : "unread"
                }`}
                onClick={() => onOpenNotification(notification)}
              >
                <i>
                  <Icon
                    name={
                      notification.type === "points_changed"
                        ? "plus"
                        : notification.type.includes("reward")
                          ? "gift"
                          : notification.type === "member_joined"
                            ? "users"
                            : "bell"
                    }
                    size={17}
                  />
                </i>
                <span>
                  <b>{notification.title}</b>
                  <small>{notification.body}</small>
                  <em>
                    {new Intl.DateTimeFormat("en", {
                      dateStyle: "medium",
                      timeStyle: "short",
                    }).format(new Date(notification.createdAt))}
                  </em>
                </span>
                {!notification.readAt && <strong aria-label="Unread" />}
              </button>
            ))
          )}
        </div>
      </section>
    </div>
  )
}

function NotificationPrompt({
  busy,
  onEnable,
  onDismiss,
}: {
  busy: boolean
  onEnable: () => void
  onDismiss: () => void
}) {
  return (
    <aside className="notification-prompt" aria-label="Enable notifications">
      <i>
        <Icon name="bell" size={20} />
      </i>
      <div>
        <b>Stay in the loop</b>
        <span>
          Get point, reward, and account updates even when Perklyn is closed.
        </span>
      </div>
      <Button disabled={busy} onClick={onEnable}>
        {busy ? <InlineLoading label="Enabling notifications" /> : "Enable"}
      </Button>
      <button className="prompt-dismiss" onClick={onDismiss}>
        Not now
      </button>
    </aside>
  )
}

function BottomIsland({
  onLogout,
  portal,
  actions = [],
}: {
  onLogout: () => void
  portal: "business" | "customer"
  actions?: Array<{
    label: string
    description: string
    icon: string
    onClick: () => void
  }>
}) {
  const [open, setOpen] = useState(false)
  const primaryAction = actions[0]
  const supportAction = actions.find((action) =>
    action.label.includes("Settings"),
  )
  const goHome = () => {
    window.scrollTo({ top: 0, behavior: "smooth" })
    setOpen(false)
  }

  return (
    <nav className="bottom-island-wrap" aria-label="Quick navigation">
      {open && (
        <div className="island-menu">
          <div className="island-menu-title">
            <span>
              {portal === "business" ? "Business portal" : "Customer wallet"}
            </span>
            <small>Quick actions</small>
          </div>
          <button onClick={goHome}>
            <i>
              <Icon name={portal === "business" ? "grid" : "card"} size={18} />
            </i>
            <span>
              <b>
                {portal === "business"
                  ? "Dashboard overview"
                  : "My loyalty cards"}
              </b>
              <small>Return to the top</small>
            </span>
            <Icon name="chevron" size={16} />
          </button>
          {actions.map((action) => (
            <button
              key={action.label}
              onClick={() => {
                setOpen(false)
                action.onClick()
              }}
            >
              <i>
                <Icon name={action.icon} size={18} />
              </i>
              <span>
                <b>{action.label}</b>
                <small>{action.description}</small>
              </span>
              <Icon name="chevron" size={16} />
            </button>
          ))}
          <button className="island-logout" onClick={onLogout}>
            <i>
              <Icon name="logout" size={18} />
            </i>
            <span>
              <b>Sign out</b>
              <small>Return to account login</small>
            </span>
            <Icon name="chevron" size={16} />
          </button>
        </div>
      )}
      <div className="bottom-island">
        <button onClick={goHome} aria-label="Home">
          <Icon name="grid" size={20} />
          <span>Home</span>
        </button>
        <button
          onClick={() => primaryAction?.onClick()}
          aria-label={primaryAction?.label ?? "Quick action"}
        >
          <Icon name={portal === "business" ? "users" : "card"} size={20} />
          <span>{portal === "business" ? "Customers" : "Cards"}</span>
        </button>
        <button
          className={`island-main-button ${open ? "active" : ""}`}
          onClick={() => setOpen(!open)}
          aria-expanded={open}
          aria-label="Open menu"
        >
          <Icon name="plus" size={25} />
          <span>Menu</span>
        </button>
        <button
          onClick={() => supportAction?.onClick()}
          aria-label="Settings and support"
        >
          <Icon name="settings" size={20} />
          <span>Support</span>
        </button>
        <button onClick={onLogout} aria-label="Sign out">
          <Icon name="logout" size={20} />
          <span>Logout</span>
        </button>
      </div>
    </nav>
  )
}

function QrScannerModal({
  onClose,
  onScan,
}: {
  onClose: () => void
  onScan: (value: string) => void
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [status, setStatus] = useState("Requesting camera access…")
  const [manualCode, setManualCode] = useState("")

  useEffect(() => {
    let stream: MediaStream | null = null
    let timer = 0
    let stopped = false
    const start = async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        })
        if (!videoRef.current || stopped) return
        videoRef.current.srcObject = stream
        await videoRef.current.play()
        const BarcodeDetectorClass = (window as unknown as {
          BarcodeDetector?: new (options: { formats: string[] }) => {
            detect: (
              source: HTMLVideoElement,
            ) => Promise<Array<{ rawValue: string }>>
          }
        }).BarcodeDetector
        if (!BarcodeDetectorClass) {
          setStatus(
            "Live QR detection is not supported on this browser. Enter the code shown below the business QR.",
          )
          return
        }
        const detector = new BarcodeDetectorClass({ formats: ["qr_code"] })
        setStatus("Point your camera at the business QR code")
        timer = window.setInterval(async () => {
          if (!videoRef.current || videoRef.current.readyState < 2) return
          const results = await detector.detect(videoRef.current)
          if (results[0]?.rawValue) {
            window.clearInterval(timer)
            onScan(results[0].rawValue)
          }
        }, 600)
      } catch {
        setStatus(
          "Camera access is unavailable. Enter the business code manually.",
        )
      }
    }
    start()
    return () => {
      stopped = true
      window.clearInterval(timer)
      stream?.getTracks().forEach((track) => track.stop())
    }
  }, [onScan])

  return (
    <div className="modal-backdrop card-editor-backdrop" onMouseDown={onClose}>
      <section
        className="scanner-dialog"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div>
            <div className="page-kicker">Connect a business</div>
            <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
              Scan business QR
            </div>
          </div>
          <button className="icon-button" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="camera-frame">
          <video ref={videoRef} playsInline muted />
          <span className="scan-corner top-left" />
          <span className="scan-corner top-right" />
          <span className="scan-corner bottom-left" />
          <span className="scan-corner bottom-right" />
          <i className="scan-line" />
        </div>
        <div className="camera-status">
          <Icon name="spark" size={16} />
          {status}
        </div>
        <div className="manual-code">
          <span>or enter business code</span>
          <div>
            <input
              value={manualCode}
              onChange={(event) => setManualCode(event.target.value)}
              placeholder="LH-BIZ-000000"
            />
            <Button onClick={() => onScan(manualCode)}>Join</Button>
          </div>
        </div>
      </section>
    </div>
  )
}

type NfcIssue = {
  id: string
  amount: number
  reason?: string
  status: "pending" | "claimed" | "expired" | "cancelled"
  expiresAt: string
  claimedAt?: string
  claimedCustomerName?: string
  claimedCustomerPhone?: string
  cancellable?: boolean
}

function countdownLabel(expiresAt?: string, serverNow?: string) {
  if (!expiresAt) return ""
  const offset = serverNow ? new Date(serverNow).getTime() - Date.now() : 0
  const remaining = Math.max(
    0,
    new Date(expiresAt).getTime() - (Date.now() + offset),
  )
  const seconds = Math.ceil(remaining / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

function NfcManager({
  businessId,
  onClose,
  onClaimed,
  requestApi: apiRequest = ownerApiRequest,
  worker = false,
}: {
  businessId: number
  onClose: () => void
  onClaimed: () => void
  requestApi?: typeof ownerApiRequest
  worker?: boolean
}) {
  const [card, setCard] = useState<{
    id: string
    status: string
    activatedAt: string
  } | null>(null)
  const [provision, setProvision] = useState<{
    id: string
    writeUrl: string
    expiresAt: string
    replacing: boolean
  } | null>(null)
  const [issue, setIssue] = useState<NfcIssue | null>(null)
  const [serverNow, setServerNow] = useState("")
  const [amount, setAmount] = useState("")
  const [reason, setReason] = useState("")
  const [qrImage, setQrImage] = useState("")
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const [, setClock] = useState(0)

  const loadCard = async () => {
    const result = await apiRequest<{
      card: typeof card
      provision: typeof provision
    }>(`/nfc/card?businessId=${businessId}`)
    setCard(result.card)
    setProvision(result.provision)
  }
  const loadIssue = async () => {
    const result = await apiRequest<{
      issue: NfcIssue | null
      serverNow: string
    }>(`/nfc/issues/current?businessId=${businessId}`)
    setIssue(result.issue)
    setServerNow(result.serverNow)
    if (result.issue?.status === "claimed") onClaimed()
  }
  useEffect(() => {
    Promise.all([loadCard(), loadIssue()]).catch((error) =>
      setMessage(
        error instanceof Error ? error.message : "Unable to load NFC card.",
      ),
    )
  }, [businessId])
  useEffect(() => {
    const refreshCard = () => loadCard().catch(() => undefined)
    const timer = window.setInterval(refreshCard, 3000)
    window.addEventListener("focus", refreshCard)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener("focus", refreshCard)
    }
  }, [businessId])
  useEffect(() => {
    if (!card) return
    const timer = window.setInterval(() => {
      setClock((value) => value + 1)
      if (issue?.status === "pending") loadIssue().catch(() => undefined)
    }, 2000)
    return () => window.clearInterval(timer)
  }, [card, issue?.status])
  useEffect(() => {
    if (!provision) {
      setQrImage("")
      return
    }
    QRCode.toDataURL(provision.writeUrl, {
      width: 520,
      margin: 2,
      errorCorrectionLevel: "M",
    }).then(setQrImage)
  }, [provision?.writeUrl])

  const provisionCard = async (replaceExisting = false) => {
    if (
      replaceExisting &&
      !window.confirm(
        "Replace this NFC card? The old card will stop working as soon as the new card is activated.",
      )
    )
      return
    setBusy(true)
    setMessage("")
    try {
      const result = await apiRequest<{
        provision: NonNullable<typeof provision>
      }>("/nfc/card/provision", {
        method: "POST",
        body: JSON.stringify({ businessId, replaceExisting }),
      })
      setProvision(result.provision)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to start card setup.",
      )
    } finally {
      setBusy(false)
    }
  }
  const writeCard = async () => {
    if (!provision) return
    setBusy(true)
    setMessage("Hold the NFC card near your phone.")
    try {
      await writeNfcUrl(provision.writeUrl)
      setMessage("Card written. Activate it to finish setup.")
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to write this NFC card.",
      )
    } finally {
      setBusy(false)
    }
  }
  const activateCard = async () => {
    if (!provision) return
    setBusy(true)
    try {
      const result = await apiRequest<{ card: NonNullable<typeof card> }>(
        "/nfc/card/activate",
        {
          method: "POST",
          body: JSON.stringify({ businessId, provisionId: provision.id }),
        },
      )
      setCard(result.card)
      setProvision(null)
      setMessage("Your reusable Perklyn NFC card is connected.")
      await loadIssue()
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to activate this card.",
      )
    } finally {
      setBusy(false)
    }
  }
  const createIssue = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setMessage("")
    try {
      const result = await apiRequest<{ issue: NfcIssue; serverNow: string }>(
        "/nfc/issues",
        {
          method: "POST",
          body: JSON.stringify({ businessId, amount: Number(amount), reason }),
        },
      )
      setIssue(result.issue)
      setServerNow(result.serverNow)
      setAmount("")
      setReason("")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to issue NFC points.",
      )
      await loadIssue().catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }
  const cancelIssue = async () => {
    if (!issue) return
    setBusy(true)
    try {
      const result = await apiRequest<{ issue: NfcIssue; serverNow: string }>(
        `/nfc/issues/${issue.id}/cancel`,
        { method: "POST" },
      )
      setIssue(result.issue)
      setServerNow(result.serverNow)
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to cancel this issue.",
      )
    } finally {
      setBusy(false)
    }
  }
  const resetIssue = () => {
    setIssue(null)
    setMessage("")
  }
  const countdown = countdownLabel(issue?.expiresAt, serverNow)

  return (
    <div className="modal-backdrop card-editor-backdrop" onMouseDown={onClose}>
      <section
        className="nfc-manager"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between">
          <div>
            <div className="page-kicker">Contactless loyalty</div>
            <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
              Issue points by NFC
            </div>
            <p className="mt-2 text-sm text-[#84768c]">
              Connect one reusable card, then make points available for one
              customer for five minutes.
            </p>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        {!card && !provision && (
          <div className="nfc-empty">
            <i>
              <Icon name="nfc" size={28} />
            </i>
            <div>
              <b>No NFC card connected</b>
              <p>
                A permanent, secure Perklyn link is written once. Point amounts
                stay safely on the server.
              </p>
            </div>
            {!worker && <Button disabled={busy} onClick={() => provisionCard(false)}>
              Set up NFC card
            </Button>}
          </div>
        )}
        {provision && (
          <div className="nfc-provision">
            <div className="nfc-step">
              <span>1</span>
              <div>
                <b>Write the secure link</b>
                <p>
                  {supportsNfcWriting()
                    ? "Use this Android device to write a blank NDEF card."
                    : "Web NFC writing is unavailable here. Use NFC Tools on a compatible phone."}
                </p>
              </div>
            </div>
            {supportsNfcWriting() && (
              <Button disabled={busy} onClick={writeCard}>
                <Icon name="nfc" size={18} />
                {busy ? <InlineLoading label="Waiting for card" /> : "Write Perklyn card"}
              </Button>
            )}
            <div className="nfc-manual">
              <div className="nfc-qr">
                {qrImage ? (
                  <img src={qrImage} alt="Secure NFC setup URL QR code" />
                ) : (
                  <span>Generating QR…</span>
                )}
              </div>
              <div>
                <b>Manual setup</b>
                <p>
                  In NFC Tools, create a URL/URI record and paste this secure
                  link. Do not share it publicly.
                </p>
                <code>{provision.writeUrl}</code>
                <Button
                  variant="secondary"
                  onClick={() =>
                    navigator.clipboard
                      .writeText(provision.writeUrl)
                      .then(() => setMessage("Secure URL copied."))
                  }
                >
                  Copy secure URL
                </Button>
              </div>
            </div>
            <div className="nfc-step">
              <span>2</span>
              <div>
                <b>Activate after writing</b>
                <p>
                  Activation connects this exact card to your business. Setup
                  expires in 30 minutes.
                </p>
              </div>
            </div>
            <Button disabled={busy} onClick={activateCard}>
              <Icon name="check" size={18} />I wrote the card — activate
            </Button>
          </div>
        )}
        {card && !provision && (
          <div className="nfc-active-card">
            <div className="nfc-connected">
              <i>
                <Icon name="check" size={18} />
              </i>
              <div>
                <b>NFC card connected</b>
                <span>Ready for reusable, one-time point issues</span>
              </div>
              {!worker && <button onClick={() => provisionCard(true)}>Replace card</button>}
            </div>
            {!issue && (
              <form onSubmit={createIssue} className="nfc-issue-form">
                <label className="field-label">
                  Points
                  <input
                    required
                    min="1"
                    max="10000"
                    step="1"
                    inputMode="numeric"
                    type="number"
                    className="field"
                    value={amount}
                    onChange={(event) => setAmount(event.target.value)}
                    placeholder="1–10,000"
                  />
                </label>
                <label className="field-label">
                  Internal reason <span>{reason.length}/100</span>
                  <input
                    maxLength={100}
                    className="field"
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder="Optional, visible only to your business"
                  />
                </label>
                <Button disabled={busy} type="submit">
                  <Icon name="nfc" size={18} />
                  Issue points for 5 minutes
                </Button>
              </form>
            )}
            {issue?.status === "pending" && (
              <div className="nfc-live-issue">
                <div className="nfc-status">
                  <span>Live now</span>
                  <strong>{countdown}</strong>
                </div>
                <div className="nfc-amount">
                  {issue.amount.toLocaleString()}
                  <span>points</span>
                </div>
                {issue.reason && <p>{issue.reason}</p>}
                <small>Waiting for one customer to tap and confirm.</small>
                {(!worker || issue.cancellable) && <Button
                  disabled={busy}
                  variant="secondary"
                  onClick={cancelIssue}
                >
                  Cancel issue
                </Button>}
              </div>
            )}
            {issue?.status === "claimed" && (
              <div className="nfc-result success">
                <i>
                  <Icon name="check" size={22} />
                </i>
                <div>
                  <span>Points claimed</span>
                  <strong>{issue.amount.toLocaleString()} points</strong>
                  <p>
                    {issue.claimedCustomerName} · {issue.claimedCustomerPhone}
                  </p>
                  <small>
                    {issue.claimedAt
                      ? new Intl.DateTimeFormat("en", {
                          dateStyle: "medium",
                          timeStyle: "short",
                        }).format(new Date(issue.claimedAt))
                      : ""}
                  </small>
                </div>
                <Button onClick={resetIssue}>Issue more points</Button>
              </div>
            )}
            {(issue?.status === "expired" || issue?.status === "cancelled") && (
              <div className="nfc-result">
                <i>
                  <Icon name="nfc" size={22} />
                </i>
                <div>
                  <span>Issue {issue.status}</span>
                  <strong>
                    {issue.amount.toLocaleString()} points were not added
                  </strong>
                  <p>
                    Create a new five-minute issue when the customer is ready.
                  </p>
                </div>
                <Button onClick={resetIssue}>Issue more points</Button>
              </div>
            )}
          </div>
        )}
        {message && (
          <div className="nfc-message" role="status">
            {message}
          </div>
        )}
      </section>
    </div>
  )
}

function NfcClaimDialog({
  portal,
  onContinue,
  onClaimed,
  onSwitchAccount,
}: {
  portal: Portal
  onContinue: () => void
  onClaimed: (result: Awaited<ReturnType<typeof claimNfcPoints>>) => void
  onSwitchAccount: () => void
}) {
  const [preview, setPreview] = useState<NfcClaimPreview | null>(null)
  const [message, setMessage] = useState("")
  const [busy, setBusy] = useState(false)
  const [, setClock] = useState(0)
  const token = getNfcToken()
  useEffect(() => {
    if (!token) return
    previewNfcClaim(token)
      .then(setPreview)
      .catch((error) =>
        setMessage(
          error instanceof Error
            ? error.message
            : "Unable to read this NFC card.",
        ),
      )
    const timer = window.setInterval(() => setClock((value) => value + 1), 1000)
    return () => window.clearInterval(timer)
  }, [token, portal])
  if (!token) return null
  const countdown = countdownLabel(preview?.expiresAt, preview?.serverNow)
  const claim = async () => {
    setBusy(true)
    setMessage("")
    try {
      const result = await claimNfcPoints(token)
      clearNfcToken()
      onClaimed(result)
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to claim these points.",
      )
      previewNfcClaim(token)
        .then(setPreview)
        .catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }
  const statusCopy: Record<string, string> = {
    no_active_issue: "No points are ready on this card.",
    expired: "This point issue has expired.",
    claimed: "These points have already been claimed.",
    cancelled: "This point issue was cancelled.",
    invalid_card: "This NFC card is no longer active.",
  }
  return (
    <div className="modal-backdrop nfc-claim-backdrop">
      <section className="nfc-claim-dialog">
        <div className="nfc-claim-mark">
          <Icon name="nfc" size={28} />
        </div>
        <div className="page-kicker">NFC point claim</div>
        {!preview && !message && (
          <>
            <div className="nfc-claim-title">Reading Perklyn card…</div>
            <p>Checking for a secure point issue.</p>
          </>
        )}
        {preview?.status === "ready" && (
          <>
            <div className="nfc-claim-title">
              {preview.amount?.toLocaleString()} points
            </div>
            <p>
              from <b>{preview.businessName}</b>
            </p>
            <div className="nfc-claim-countdown">
              <span>Available for</span>
              <strong>{countdown}</strong>
            </div>
            {portal === "signin" && (
              <Button className="w-full justify-center" onClick={onContinue}>
                Sign in to claim
              </Button>
            )}
            {portal === "customer" && (
              <Button
                disabled={busy || countdown === "0:00"}
                className="w-full justify-center"
                onClick={claim}
              >
                {busy ? <InlineLoading label="Claiming points" /> : "Claim points"}
                <Icon name="arrow" size={18} />
              </Button>
            )}
            {portal === "business" && (
              <>
                <div className="nfc-claim-warning">
                  A customer account is required to claim these points.
                </div>
                <Button
                  variant="secondary"
                  className="w-full justify-center"
                  onClick={onSwitchAccount}
                >
                  Sign out and switch account
                </Button>
              </>
            )}
          </>
        )}
        {preview && preview.status !== "ready" && (
          <>
            <div className="nfc-claim-title">Points unavailable</div>
            <p>{statusCopy[preview.status]}</p>
            <Button
              variant="secondary"
              className="w-full justify-center"
              onClick={() => {
                clearNfcToken()
                onContinue()
              }}
            >
              Close
            </Button>
          </>
        )}
        {message && (
          <div className="nfc-message" role="alert">
            {message}
          </div>
        )}
        <small className="nfc-claim-security">
          Points are added only after server verification and can be claimed
          once.
        </small>
      </section>
    </div>
  )
}

type RfidCustomer = Customer & { maskedPhone?: string }
type RfidCard = {
  id: string
  customerId: string
  customerName: string
  maskedIdentifier: string
  maskedPhone?: string
  status: "active" | "blocked" | "replaced"
  activatedAt: string
  lastScannedAt?: string | null
}
type RfidScan = {
  card: {
    id: string
    maskedIdentifier: string
    status: string
    lastScannedAt: string
  }
  customer: {
    id: string
    name: string
    maskedPhone: string
    points: number
  }
  rewards: Array<Reward & { available?: boolean }>
  lastTransaction?: Activity | null
}

function RfidWorkspace({
  business,
  onClose,
  onDataChanged,
  requestApi: apiRequest = ownerApiRequest,
  worker = false,
}: {
  business: Pick<Business, "id" | "name">
  onClose: () => void
  onDataChanged: () => void
  requestApi?: typeof ownerApiRequest
  worker?: boolean
}) {
  type View = "home" | "activate" | "scan" | "add" | "rewards" | "redeem" | "success"
  const [view, setView] = useState<View>("home")
  const [cards, setCards] = useState<RfidCard[]>([])
  const [cardFilter, setCardFilter] = useState("")
  const [statusFilter, setStatusFilter] = useState("all")
  const [customerQuery, setCustomerQuery] = useState("")
  const [customerResults, setCustomerResults] = useState<RfidCustomer[]>([])
  const [selectedCustomer, setSelectedCustomer] = useState<RfidCustomer | null>(
    null,
  )
  const [readerMode, setReaderMode] = useState<"keyboard" | "simulated">(
    "keyboard",
  )
  const [readerStatus, setReaderStatus] =
    useState<"disconnected" | "ready" | "waiting" | "detected" | "failed">(
      "disconnected",
    )
  const [simulatedIdentifier, setSimulatedIdentifier] = useState("")
  const [detectedIdentifier, setDetectedIdentifier] = useState("")
  const [scanned, setScanned] = useState<RfidScan | null>(null)
  const [replaceCardId, setReplaceCardId] = useState("")
  const [pointsToAdd, setPointsToAdd] = useState("")
  const [purchaseAmount, setPurchaseAmount] = useState("")
  const [transactionNote, setTransactionNote] = useState("")
  const [selectedReward, setSelectedReward] = useState<Reward & {
    available?: boolean
  } | null>(null)
  const [message, setMessage] = useState("")
  const [success, setSuccess] = useState<{
    title: string
    detail: string
  } | null>(null)
  const [busy, setBusy] = useState(false)
  const scanBuffer = useRef("")
  const operationId = useRef(crypto.randomUUID())

  const loadCards = async () => {
    if (worker) return
    const result = await apiRequest<{ cards: RfidCard[] }>(
      `/rfid/cards?businessId=${business.id}`,
    )
    setCards(result.cards)
  }
  useEffect(() => {
    if (worker) return
    loadCards().catch((error) =>
      setMessage(
        error instanceof Error ? error.message : "Unable to load RFID cards.",
      ),
    )
  }, [business.id])
  useEffect(() => {
    if (worker) return
    const refreshCards = () => loadCards().catch(() => undefined)
    const timer = window.setInterval(refreshCards, 2500)
    window.addEventListener("focus", refreshCards)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener("focus", refreshCards)
    }
  }, [business.id])

  const processIdentifier = async (identifier: string) => {
    const cleaned = identifier
      .trim()
      .replace(/[^A-Za-z0-9:_-]/g, "")
      .toUpperCase()
    if (cleaned.length < 4) {
      setReaderStatus("failed")
      setMessage(
        "Scan failed. The reader did not return a valid card identifier.",
      )
      return
    }
    setDetectedIdentifier(cleaned)
    setReaderStatus("detected")
    if (view !== "scan") return
    setBusy(true)
    try {
      const result = await apiRequest<RfidScan & { status: string }>(
        "/rfid/cards/scan",
        {
          method: "POST",
          body: JSON.stringify({
            businessId: business.id,
            cardIdentifier: cleaned,
          }),
        },
      )
      setScanned(result)
      setMessage("")
      await loadCards()
    } catch (error) {
      setScanned(null)
      setMessage(error instanceof Error ? error.message : "Card scan failed.")
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (readerMode !== "keyboard" || readerStatus !== "waiting") return
    const receiveReaderInput = (event: KeyboardEvent) => {
      if (event.key === "Enter") {
        const value = scanBuffer.current
        scanBuffer.current = ""
        if (value) processIdentifier(value)
        return
      }
      if (event.key.length === 1 && /^[A-Za-z0-9:_-]$/.test(event.key))
        scanBuffer.current += event.key
    }
    window.addEventListener("keydown", receiveReaderInput)
    return () => window.removeEventListener("keydown", receiveReaderInput)
  }, [readerMode, readerStatus, view])

  const startReader = () => {
    scanBuffer.current = ""
    setDetectedIdentifier("")
    setMessage("")
    setReaderStatus("waiting")
  }
  const presentSimulatedCard = () => {
    if (readerMode !== "simulated") return
    processIdentifier(simulatedIdentifier)
  }
  const searchCustomers = async (event?: FormEvent) => {
    event?.preventDefault()
    setBusy(true)
    setMessage("")
    try {
      const query = new URLSearchParams({
        businessId: String(business.id),
        query: customerQuery,
      })
      const result = await apiRequest<{ customers: RfidCustomer[] }>(
        `/rfid/customers?${query.toString()}`,
      )
      setCustomerResults(result.customers)
      if (result.customers.length === 0)
        setMessage("No customer belonging to this business was found.")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Customer lookup failed.",
      )
    } finally {
      setBusy(false)
    }
  }
  const activateCard = async () => {
    if (!selectedCustomer || !detectedIdentifier) return
    setBusy(true)
    setMessage("")
    try {
      await apiRequest("/rfid/cards/activate", {
        method: "POST",
        body: JSON.stringify({
          businessId: business.id,
          customerId: selectedCustomer.id,
          cardIdentifier: detectedIdentifier,
          replaceCardId: replaceCardId || undefined,
        }),
      })
      setSuccess({
        title: "Loyalty card activated successfully.",
        detail: `${selectedCustomer.name} can now use card ${detectedIdentifier.slice(0, 3)}••••${detectedIdentifier.slice(-3)}.`,
      })
      setView("success")
      setReplaceCardId("")
      await loadCards()
    } catch (error) {
      const text =
        error instanceof Error ? error.message : "Unable to activate this card."
      setMessage(text)
    } finally {
      setBusy(false)
    }
  }
  const blockCard = async (card: RfidCard) => {
    if (
      !window.confirm(
        `Block ${card.maskedIdentifier}? It will no longer be accepted for transactions.`,
      )
    )
      return
    try {
      await apiRequest(`/rfid/cards/${card.id}/block`, {
        method: "POST",
        body: JSON.stringify({ businessId: business.id }),
      })
      await loadCards()
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to block this card.",
      )
    }
  }
  const chooseCardCustomer = async (card: RfidCard, replacing = false) => {
    setCustomerQuery(card.customerId)
    setBusy(true)
    try {
      const query = new URLSearchParams({
        businessId: String(business.id),
        query: card.customerId,
      })
      const result = await apiRequest<{ customers: RfidCustomer[] }>(
        `/rfid/customers?${query.toString()}`,
      )
      const customer = result.customers.find(
        (item) => String(item.id) === String(card.customerId),
      )
      if (!customer) throw new Error("The linked customer could not be found.")
      setSelectedCustomer(customer)
      setCustomerResults(result.customers)
      setDetectedIdentifier("")
      setReaderStatus("disconnected")
      setReplaceCardId(replacing ? card.id : "")
      setView("activate")
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Customer lookup failed.",
      )
    } finally {
      setBusy(false)
    }
  }
  const addPoints = async (event: FormEvent) => {
    event.preventDefault()
    if (!scanned) return
    const amount = Number(pointsToAdd)
    setBusy(true)
    setMessage("")
    try {
      const result = await apiRequest<{ balance: number }>(
        "/rfid/transactions/add",
        {
          method: "POST",
          body: JSON.stringify({
            businessId: business.id,
            cardId: scanned.card.id,
            points: amount,
            purchaseAmount: purchaseAmount || undefined,
            note: transactionNote,
            operationId: operationId.current,
          }),
        },
      )
      setScanned({
        ...scanned,
        customer: { ...scanned.customer, points: result.balance },
      })
      setSuccess({
        title: "Points added successfully.",
        detail: `${amount.toLocaleString()} points added. New balance: ${result.balance.toLocaleString()} points.`,
      })
      setView("success")
      onDataChanged()
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Unable to add points.",
      )
    } finally {
      setBusy(false)
    }
  }
  const redeemReward = async () => {
    if (!scanned || !selectedReward) return
    setBusy(true)
    setMessage("")
    try {
      const result = await apiRequest<{ balance: number }>(
        "/rfid/transactions/redeem",
        {
          method: "POST",
          body: JSON.stringify({
            businessId: business.id,
            cardId: scanned.card.id,
            rewardId: selectedReward.id,
            operationId: operationId.current,
          }),
        },
      )
      setScanned({
        ...scanned,
        customer: { ...scanned.customer, points: result.balance },
      })
      setSuccess({
        title: "Reward redeemed successfully.",
        detail: `${selectedReward.title} redeemed for ${selectedReward.points.toLocaleString()} points. Remaining balance: ${result.balance.toLocaleString()} points.`,
      })
      setView("success")
      onDataChanged()
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "Unable to redeem this reward.",
      )
    } finally {
      setBusy(false)
    }
  }
  const openHome = () => {
    setView("home")
    setMessage("")
    setSuccess(null)
    setReaderStatus("disconnected")
    setDetectedIdentifier("")
  }
  const openActivate = () => {
    setView("activate")
    setSelectedCustomer(null)
    setCustomerResults([])
    setCustomerQuery("")
    setDetectedIdentifier("")
    setReplaceCardId("")
    setReaderStatus("disconnected")
    setMessage("")
  }
  const openScan = () => {
    setView("scan")
    setScanned(null)
    setDetectedIdentifier("")
    setReaderStatus("disconnected")
    setMessage("")
  }
  const readerPanel = (
    <div className="rfid-reader-panel">
      <div className="rfid-reader-head">
        <i>
          <Icon name="nfc" size={23} />
        </i>
        <div>
          <b>USB RFID reader</b>
          <span>
            {readerMode === "simulated"
              ? "Simulated reader mode — testing only"
              : readerStatus === "waiting"
                ? "Keyboard-emulation input armed"
                : readerStatus === "detected"
                  ? "Card detected"
                  : readerStatus === "failed"
                    ? "Scan failed"
                    : "Reader connection cannot be detected by the browser"}
          </span>
        </div>
        <em className={readerStatus}>
          {readerStatus === "waiting"
            ? "Waiting"
            : readerStatus === "detected"
              ? "Detected"
              : readerMode === "simulated"
                ? "Simulated"
                : "Not verified"}
        </em>
      </div>
      <div className="rfid-mode-switch">
        <button
          className={readerMode === "keyboard" ? "active" : ""}
          onClick={() => {
            setReaderMode("keyboard")
            setReaderStatus("disconnected")
          }}
        >
          Keyboard reader
        </button>
        <button
          className={readerMode === "simulated" ? "active" : ""}
          onClick={() => {
            setReaderMode("simulated")
            setReaderStatus("ready")
          }}
        >
          Simulated reader
        </button>
      </div>
      {readerMode === "simulated" && (
        <label className="field-label">
          Simulated card identifier
          <input
            className="field"
            value={simulatedIdentifier}
            onChange={(event) => setSimulatedIdentifier(event.target.value)}
            placeholder="e.g. TK4100-104928"
          />
        </label>
      )}
      <Button
        disabled={
          busy ||
          (readerMode === "simulated" && simulatedIdentifier.trim().length < 4)
        }
        className="w-full justify-center"
        onClick={
          readerMode === "simulated" ? presentSimulatedCard : startReader
        }
      >
        <Icon name="nfc" size={18} />
        {readerMode === "simulated"
          ? "Present simulated card"
          : readerStatus === "waiting"
            ? "Waiting for RFID card…"
            : "Start scanning"}
      </Button>
      <p>
        Tap or present the customer’s loyalty card to the reader. Most TK4100
        USB readers enter the card ID as keyboard input followed by Enter.
      </p>
    </div>
  )
  const visibleCards = cards.filter(
    (card) =>
      (statusFilter === "all" || card.status === statusFilter) &&
      `${card.customerName} ${card.customerId} ${card.maskedIdentifier}`
        .toLowerCase()
        .includes(cardFilter.toLowerCase()),
  )

  return (
    <div className="rfid-workspace">
      <header className="rfid-workspace-header">
        <button
          className="rfid-back"
          onClick={view === "home" ? onClose : openHome}
        >
          <Icon name="back" size={19} />
          {view === "home" ? "Dashboard" : "RFID Cards"}
        </button>
        <div>
          <Brand light />
        </div>
        <button className="icon-button" onClick={onClose} aria-label="Close">
          ×
        </button>
      </header>
      <main className="rfid-workspace-main">
        {view === "home" && (
          <>
            <div className="rfid-page-heading">
              <div>
                <div className="page-kicker">Physical loyalty cards</div>
                <div className="page-title">RFID Cards</div>
                <p>
                  {worker ? "Scan existing loyalty cards for " : "Activate, scan, and manage TK4100-compatible loyalty cards for "}
                  {business.name}.
                </p>
              </div>
            </div>
            <div className="rfid-action-grid">
              {!worker && <button onClick={openActivate}>
                <i>
                  <Icon name="plus" size={25} />
                </i>
                <span>
                  <b>Activate Card</b>
                  <small>
                    Link a new physical card to an existing customer
                  </small>
                </span>
                <Icon name="arrow" />
              </button>}
              <button onClick={openScan}>
                <i>
                  <Icon name="nfc" size={25} />
                </i>
                <span>
                  <b>Scan Card</b>
                  <small>Open a customer balance and loyalty actions</small>
                </span>
                <Icon name="arrow" />
              </button>
            </div>
            {!worker && <section className="rfid-management">
              <div className="rfid-management-toolbar">
                <div>
                  <b>Card management</b>
                  <span>
                    {cards.length} registered card
                    {cards.length === 1 ? "" : "s"}
                  </span>
                </div>
                <label className="search-box">
                  <Icon name="search" size={17} />
                  <input
                    value={cardFilter}
                    onChange={(event) => setCardFilter(event.target.value)}
                    placeholder="Search customer or card"
                  />
                </label>
                <select
                  className="field"
                  value={statusFilter}
                  onChange={(event) => setStatusFilter(event.target.value)}
                >
                  <option value="all">All statuses</option>
                  <option value="active">Active</option>
                  <option value="blocked">Blocked</option>
                  <option value="replaced">Replaced</option>
                </select>
              </div>
              <div className="rfid-table-head">
                <span>Card</span>
                <span>Customer</span>
                <span>Activated</span>
                <span>Status</span>
                <span>Last scanned</span>
                <span>Actions</span>
              </div>
              {visibleCards.length === 0 ? (
                <div className="rfid-empty">
                  <Icon name="card" size={25} />
                  <b>No RFID cards found</b>
                  <span>
                    Activate a card for an existing customer to see it here.
                  </span>
                </div>
              ) : (
                visibleCards.map((card) => (
                  <div className="rfid-table-row" key={card.id}>
                    <span>
                      <b>{card.maskedIdentifier}</b>
                      <small>ID {card.id.slice(0, 8)}</small>
                    </span>
                    <span>
                      <b>{card.customerName}</b>
                      <small>Customer {card.customerId}</small>
                    </span>
                    <span>
                      {new Intl.DateTimeFormat("en", {
                        dateStyle: "medium",
                      }).format(new Date(card.activatedAt))}
                    </span>
                    <span>
                      <em className={`rfid-card-status ${card.status}`}>
                        {card.status}
                      </em>
                    </span>
                    <span>
                      {card.lastScannedAt
                        ? new Intl.DateTimeFormat("en", {
                            dateStyle: "medium",
                            timeStyle: "short",
                          }).format(new Date(card.lastScannedAt))
                        : "Never"}
                    </span>
                    <span className="rfid-row-actions">
                      <button onClick={() => chooseCardCustomer(card)}>
                        View customer
                      </button>
                      {card.status === "active" && (
                        <>
                          <button onClick={() => blockCard(card)}>Block</button>
                          <button
                            onClick={() => chooseCardCustomer(card, true)}
                          >
                            Replace
                          </button>
                        </>
                      )}
                    </span>
                  </div>
                ))
              )}
            </section>}
          </>
        )}
        {view === "activate" && (
          <>
            <div className="rfid-page-heading">
              <div>
                <div className="page-kicker">
                  {replaceCardId ? "Secure replacement" : "Card activation"}
                </div>
                <div className="page-title">Activate Loyalty Card</div>
                <p>
                  Link one physical card to an existing customer in this
                  business.
                </p>
              </div>
            </div>
            <div className="rfid-two-column">
              <section className="rfid-panel">
                <form onSubmit={searchCustomers}>
                  <label className="field-label">
                    Find a customer
                    <input
                      className="field"
                      value={customerQuery}
                      onChange={(event) => setCustomerQuery(event.target.value)}
                      placeholder="Customer ID, phone number, or name"
                    />
                  </label>
                  <Button
                    disabled={busy || !customerQuery.trim()}
                    type="submit"
                    className="mt-3 w-full justify-center"
                  >
                    <Icon name="search" size={17} />
                    Search
                  </Button>
                </form>
                <div className="rfid-customer-results">
                  {customerResults.map((customer) => (
                    <button
                      className={
                        selectedCustomer?.id === customer.id ? "selected" : ""
                      }
                      key={customer.id}
                      onClick={() => setSelectedCustomer(customer)}
                    >
                      <i className="avatar">
                        {customer.name
                          .split(" ")
                          .map((part) => part[0])
                          .join("")}
                      </i>
                      <span>
                        <b>{customer.name}</b>
                        <small>
                          ID {customer.id} · {customer.phone}
                        </small>
                      </span>
                      <strong>{customer.points.toLocaleString()} pts</strong>
                    </button>
                  ))}
                </div>
              </section>
              <section className="rfid-panel">
                {selectedCustomer ? (
                  <>
                    <div className="rfid-selected-customer">
                      <i className="avatar large">
                        {selectedCustomer.name
                          .split(" ")
                          .map((part) => part[0])
                          .join("")}
                      </i>
                      <div>
                        <span>Selected customer</span>
                        <b>{selectedCustomer.name}</b>
                        <small>
                          ID {selectedCustomer.id} · {selectedCustomer.phone}
                        </small>
                      </div>
                      <strong>
                        {selectedCustomer.points.toLocaleString()} pts
                      </strong>
                    </div>
                    {readerPanel}
                    {detectedIdentifier && (
                      <div className="rfid-confirm-card">
                        <span>Detected card</span>
                        <code>{detectedIdentifier}</code>
                        <p>
                          Confirm that this card should be linked to{" "}
                          {selectedCustomer.name}.
                        </p>
                        <Button
                          disabled={busy}
                          className="w-full justify-center"
                          onClick={() => activateCard()}
                        >
                          <Icon name="check" size={18} />
                          {busy
                            ? "Activating…"
                            : replaceCardId
                              ? "Activate replacement card"
                              : "Activate Card"}
                        </Button>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="rfid-empty">
                    <Icon name="users" size={25} />
                    <b>Select an existing customer</b>
                    <span>
                      A customer must belong to {business.name} before a card
                      can be activated.
                    </span>
                  </div>
                )}
              </section>
            </div>
          </>
        )}
        {view === "scan" && (
          <>
            <div className="rfid-page-heading">
              <div>
                <div className="page-kicker">Card reader</div>
                <div className="page-title">Scan Loyalty Card</div>
                <p>
                  Retrieve the customer’s business-specific balance and rewards.
                </p>
              </div>
            </div>
            {!scanned ? (
              <div className="rfid-scan-shell">
                <div className="rfid-scan-illustration">
                  <Icon name="nfc" size={52} />
                  <b>
                    {readerStatus === "waiting"
                      ? "Ready to scan"
                      : "RFID loyalty card"}
                  </b>
                  <span>
                    {readerStatus === "waiting"
                      ? "Present a card to the reader now"
                      : "Start the reader when the customer is ready"}
                  </span>
                </div>
                {readerPanel}
              </div>
            ) : (
              <section className="rfid-profile">
                <div className="rfid-profile-main">
                  <i className="avatar large">
                    {scanned.customer.name
                      .split(" ")
                      .map((part) => part[0])
                      .join("")}
                  </i>
                  <div>
                    <span>Registered card detected</span>
                    <b>{scanned.customer.name}</b>
                    <small>
                      Customer {scanned.customer.id} ·{" "}
                      {scanned.customer.maskedPhone}
                    </small>
                  </div>
                  <div className="rfid-balance">
                    <span>Current balance</span>
                    <strong>{scanned.customer.points.toLocaleString()}</strong>
                    <small>points</small>
                  </div>
                </div>
                <div className="rfid-profile-meta">
                  <div>
                    <span>Card</span>
                    <b>{scanned.card.maskedIdentifier}</b>
                  </div>
                  <div>
                    <span>Available rewards</span>
                    <b>
                      {
                        scanned.rewards.filter(
                          (reward) =>
                            reward.available !== false &&
                            scanned.customer.points >= reward.points,
                        ).length
                      }
                    </b>
                  </div>
                  <div>
                    <span>Last transaction</span>
                    <b>
                      {scanned.lastTransaction?.description ??
                        "No transactions yet"}
                    </b>
                  </div>
                </div>
                <div className="rfid-profile-actions">
                  <Button
                    onClick={() => {
                      operationId.current = crypto.randomUUID()
                      setPointsToAdd("")
                      setPurchaseAmount("")
                      setTransactionNote("")
                      setView("add")
                    }}
                  >
                    <Icon name="plus" size={18} />
                    Add Points
                  </Button>
                  <Button
                    variant="secondary"
                    onClick={() => setView("rewards")}
                  >
                    <Icon name="gift" size={18} />
                    Redeem Reward / Reduce Points
                  </Button>
                </div>
              </section>
            )}
          </>
        )}
        {view === "add" && scanned && (
          <section className="rfid-flow-card">
            <div className="page-kicker">RFID transaction</div>
            <div className="page-title">Add Points</div>
            <div className="rfid-flow-customer">
              <span>
                {scanned.customer.name}
                <small>Customer {scanned.customer.id}</small>
              </span>
              <strong>{scanned.customer.points.toLocaleString()} pts</strong>
            </div>
            <form onSubmit={addPoints}>
              <label className="field-label">
                Points to Add
                <input
                  required
                  min="1"
                  step="1"
                  inputMode="numeric"
                  type="number"
                  className="field"
                  value={pointsToAdd}
                  onChange={(event) => setPointsToAdd(event.target.value)}
                  placeholder="Enter a positive amount"
                />
              </label>
              <label className="field-label">
                Purchase amount <span>Optional</span>
                <input
                  min="0"
                  step=".01"
                  inputMode="decimal"
                  type="number"
                  className="field"
                  value={purchaseAmount}
                  onChange={(event) => setPurchaseAmount(event.target.value)}
                  placeholder="₹0.00"
                />
              </label>
              <label className="field-label">
                Transaction note <span>Optional</span>
                <textarea
                  maxLength={180}
                  className="field min-h-24 resize-none"
                  value={transactionNote}
                  onChange={(event) => setTransactionNote(event.target.value)}
                  placeholder="Purchase or visit details"
                />
              </label>
              <div className="rfid-balance-preview">
                <span>
                  Current balance
                  <b>{scanned.customer.points.toLocaleString()}</b>
                </span>
                <Icon name="arrow" />
                <span>
                  New balance
                  <b>
                    {(
                      scanned.customer.points +
                      Math.max(0, Number(pointsToAdd) || 0)
                    ).toLocaleString()}
                  </b>
                </span>
              </div>
              <div className="rfid-form-actions">
                <Button variant="secondary" onClick={() => setView("scan")}>
                  Cancel
                </Button>
                <Button
                  disabled={
                    busy ||
                    !Number.isInteger(Number(pointsToAdd)) ||
                    Number(pointsToAdd) <= 0
                  }
                  type="submit"
                >
                  {busy ? <InlineLoading label="Adding points" /> : "Confirm Add Points"}
                </Button>
              </div>
            </form>
          </section>
        )}
        {view === "rewards" && scanned && (
          <section className="rfid-flow-card wide">
            <div className="page-kicker">Configured rewards</div>
            <div className="page-title">Redeem Reward / Reduce Points</div>
            <p>
              Select a reward created in the existing rewards manager. Point
              deductions cannot be entered manually.
            </p>
            <div className="rfid-reward-grid">
              {scanned.rewards.length === 0 ? (
                <div className="rfid-empty">
                  <Icon name="gift" />
                  <b>No rewards configured</b>
                  <span>
                    Create rewards in Manage rewards before using RFID
                    redemption.
                  </span>
                </div>
              ) : (
                scanned.rewards.map((reward) => {
                  const short = Math.max(
                    0,
                    reward.points - scanned.customer.points,
                  )
                  const disabled = reward.available === false || short > 0
                  return (
                    <div
                      className={`rfid-reward-card ${
                        disabled ? "disabled" : ""
                      }`}
                      key={reward.id}
                    >
                      <i>
                        <Icon name="gift" size={21} />
                      </i>
                      <div>
                        <b>{reward.title}</b>
                        <p>{reward.description}</p>
                        <strong>{reward.points.toLocaleString()} points</strong>
                        {reward.available === false ? (
                          <small>Unavailable</small>
                        ) : short > 0 ? (
                          <small>
                            {short.toLocaleString()} more points needed
                          </small>
                        ) : (
                          <small>Available</small>
                        )}
                      </div>
                      <Button
                        disabled={disabled}
                        onClick={() => {
                          operationId.current = crypto.randomUUID()
                          setSelectedReward(reward)
                          setView("redeem")
                        }}
                      >
                        Select Reward
                      </Button>
                    </div>
                  )
                })
              )}
            </div>
            <Button variant="secondary" onClick={() => setView("scan")}>
              Back to customer
            </Button>
          </section>
        )}
        {view === "redeem" && scanned && selectedReward && (
          <section className="rfid-flow-card">
            <div className="page-kicker">Confirm redemption</div>
            <div className="page-title">{selectedReward.title}</div>
            <p>
              Deduct exactly the configured reward cost from{" "}
              {scanned.customer.name}.
            </p>
            <div className="rfid-redemption-summary">
              <div>
                <span>Current balance</span>
                <b>{scanned.customer.points.toLocaleString()} points</b>
              </div>
              <div>
                <span>Reward cost</span>
                <b>−{selectedReward.points.toLocaleString()} points</b>
              </div>
              <div>
                <span>Remaining balance</span>
                <b>
                  {(
                    scanned.customer.points - selectedReward.points
                  ).toLocaleString()}{" "}
                  points
                </b>
              </div>
            </div>
            <div className="rfid-form-actions">
              <Button variant="secondary" onClick={() => setView("rewards")}>
                Cancel
              </Button>
              <Button disabled={busy} onClick={redeemReward}>
                {busy ? <InlineLoading label="Redeeming reward" /> : "Confirm Redemption"}
              </Button>
            </div>
          </section>
        )}
        {view === "success" && success && (
          <section className="rfid-success">
            <i>
              <Icon name="check" size={30} />
            </i>
            <div className="page-title">{success.title}</div>
            <p>{success.detail}</p>
            <div>
              <Button variant="secondary" onClick={openHome}>
                Manage cards
              </Button>
              {scanned && <Button onClick={openScan}>Scan another card</Button>}
            </div>
          </section>
        )}
        {message && (
          <div className="rfid-message" role="alert">
            {message}
          </div>
        )}
      </main>
    </div>
  )
}

function BusinessDashboard({
  onLogout,
  onNotifications,
  unreadCount,
  businesses,
  setBusinesses,
  customers,
  setCustomers,
  activities,
  setActivities,
  profile,
  onCustomerChanged,
}: {
  onLogout: () => void
  onNotifications: () => void
  unreadCount: number
  businesses: Business[]
  setBusinesses: React.Dispatch<React.SetStateAction<Business[]>>
  customers: Customer[]
  setCustomers: React.Dispatch<React.SetStateAction<Customer[]>>
  activities: Activity[]
  setActivities: React.Dispatch<React.SetStateAction<Activity[]>>
  profile?: Profile
  onCustomerChanged: (customer: Customer, businessId: number) => void
}) {
  const safeProfile: Profile =
    profile && typeof profile.name === "string"
      ? profile
      : { name: "Business owner", phone: "", isNew: false }
  const [search, setSearch] = useState("")
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [showAdd, setShowAdd] = useState(false)
  const [showCardEditor, setShowCardEditor] = useState(false)
  const [showRewards, setShowRewards] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const [showQr, setShowQr] = useState(false)
  const [showSettings, setShowSettings] = useState(() => cashfreeReturnFlow() === "subscription")
  const [showVerify, setShowVerify] = useState(false)
  const [showBroadcast, setShowBroadcast] = useState(false)
  const [showBeaconNotification, setShowBeaconNotification] = useState(false)
  const [showNfc, setShowNfc] = useState(false)
  const [showRfid, setShowRfid] = useState(false)
  const [showBilling, setShowBilling] = useState(false)
  const [showWebsite, setShowWebsite] = useState(false)
  const [showAccounts, setShowAccounts] = useState(false)
  const [showConnectPlus, setShowConnectPlus] = useState(false)
  const [showCustomerInsights, setShowCustomerInsights] = useState(false)
  const [featureAccessNotice, setFeatureAccessNotice] = useState<
    "billing" | "accounts" | null
  >(null)
  const [showFeatures, setShowFeatures] = useState(false)
  const [showWorkerHistory, setShowWorkerHistory] = useState(false)
  const [showWorkerSetup, setShowWorkerSetup] = useState(false)
  const [showDeliveries, setShowDeliveries] = useState(false)
  const [deliveryBadge, setDeliveryBadge] = useState({ businessId: 0, count: 0 })
  const deliveryBadgeRequest = useRef(0)
  const featureIsland = useRef<HTMLDivElement>(null)
  const [broadcastTitle, setBroadcastTitle] = useState("")
  const [broadcastBody, setBroadcastBody] = useState("")
  const [broadcastAudience, setBroadcastAudience] = useState(0)
  const [broadcastCampaigns, setBroadcastCampaigns] =
    useState<NotificationCampaign[]>([])
  const [broadcastMessage, setBroadcastMessage] = useState("")
  const [broadcastBusy, setBroadcastBusy] = useState(false)
  const [customPoints, setCustomPoints] = useState("")
  const [verifyCode, setVerifyCode] = useState("")
  const [verifyResult, setVerifyResult] = useState<{
    success: boolean
    message: string
    detail?: string
  } | null>(null)
  const [pointError, setPointError] = useState("")
  const [pointMessage, setPointMessage] = useState("")
  const [pointUpdating, setPointUpdating] = useState(false)
  const [qrImage, setQrImage] = useState("")
  const [editingRewardId, setEditingRewardId] = useState<number | null>(null)
  const [rewardTitle, setRewardTitle] = useState("")
  const [rewardPoints, setRewardPoints] = useState("250")
  const [rewardDescription, setRewardDescription] = useState("")
  const [rewardDeliveryEnabled, setRewardDeliveryEnabled] = useState(false)
  const [rewardKind, setRewardKind] = useState<"ordinary" | RewardCoupon["type"]>("ordinary")
  const [rewardDiscount, setRewardDiscount] = useState("")
  const [rewardDiscountError, setRewardDiscountError] = useState("")
  const [rewardImage, setRewardImage] = useState("")
  const [rewardImageError, setRewardImageError] = useState("")
  const [rewardImageLoading, setRewardImageLoading] = useState(false)
  const rewardImageRequest = useRef(0)
  const [newName, setNewName] = useState("")
  const [newPhone, setNewPhone] = useState("")
  const [addCustomerError, setAddCustomerError] = useState("")
  const merchant = businesses[0]
  const deliveryBusinessId = merchant.id
  const canViewDeliveries = !merchant.subscription?.required ||
    (merchant.subscription.effectiveAccess && (merchant.subscription.entitlements ?? []).includes("loyalty"))
  const deliveryUnread = canViewDeliveries && deliveryBadge.businessId === deliveryBusinessId ? deliveryBadge.count : 0
  const refreshDeliveryBadge = useCallback(async () => {
    if (!canViewDeliveries) return
    const request = ++deliveryBadgeRequest.current
    try {
      const result = await apiRequest<{ unread: number }>(`/business/${deliveryBusinessId}/reward-deliveries?unread=1`)
      if (request === deliveryBadgeRequest.current) setDeliveryBadge({ businessId: deliveryBusinessId, count: result.unread })
    } catch {
      // Keep the previous badge if the connection is temporarily unavailable.
    }
  }, [canViewDeliveries, deliveryBusinessId])
  useEffect(() => {
    void refreshDeliveryBadge()
    const timer = window.setInterval(refreshDeliveryBadge, 10_000)
    window.addEventListener("focus", refreshDeliveryBadge)
    return () => {
      ++deliveryBadgeRequest.current
      window.clearInterval(timer)
      window.removeEventListener("focus", refreshDeliveryBadge)
    }
  }, [refreshDeliveryBadge])
  const [cardName, setCardName] = useState(merchant.name)
  const [cardColor, setCardColor] = useState(merchant.color)
  const [cardLogo, setCardLogo] = useState(merchant.logo)
  const [cardLogoError, setCardLogoError] = useState("")
  const selected = customers.find((item) => item.id === selectedId)
  const selectedActivities = selected
    ? activities.filter(
        (item) =>
          item.businessId === merchant.id &&
          (item.phone ?? "").replace(/\D/g, "") ===
            (selected.phone ?? "").replace(/\D/g, ""),
      )
    : []
  const filtered = customers.filter((item) =>
    `${item.name} ${item.phone}`.toLowerCase().includes(search.toLowerCase()),
  )
  const verifiedRewards = activities.filter(
    (item) =>
      item.businessId === merchant.id &&
      (item.description ?? "").startsWith("Reward verified in store:"),
  )
  const verifiedThisWeek = verifiedRewards.filter((item) => {
    const activityTime = new Date(item.occurredAt).getTime()
    return (
      Number.isFinite(activityTime) &&
      activityTime >= Date.now() - 7 * 24 * 60 * 60 * 1000
    )
  }).length
  const businessQrCode = `LH-BIZ-${merchant.id}`
  const canUseSubscriptionFeature = (feature: string) =>
    !merchant.subscription ||
    (merchant.subscription.effectiveAccess &&
      (merchant.subscription.entitlements?.includes(feature) ?? !merchant.subscription.required))
  const openSubscribedFeature = (feature: string, open: () => void) => {
    setShowFeatures(false)
    if (!canUseSubscriptionFeature(feature)) {
      setShowSettings(true)
      return
    }
    open()
  }
  const openBilling = () => {
    setShowFeatures(false)
    if (
      !merchant.subscription?.required &&
      merchant.billingEnabled === false
    ) {
      setFeatureAccessNotice("billing")
      return
    }
    if (!canUseSubscriptionFeature("billing")) {
      setShowSettings(true)
      return
    }
    setShowBilling(true)
  }
  const openAccounts = () => {
    setShowFeatures(false)
    if (
      !merchant.subscription?.required &&
      merchant.accountsEnabled === false
    ) {
      setFeatureAccessNotice("accounts")
      return
    }
    if (!canUseSubscriptionFeature("accounts")) {
      setShowSettings(true)
      return
    }
    setShowAccounts(true)
  }

  useEffect(() => {
    if (!showQr) return
    QRCode.toDataURL(businessQrCode, {
      width: 720,
      margin: 2,
      color: { dark: "#2c104f", light: "#ffffff" },
      errorCorrectionLevel: "H",
    }).then(setQrImage)
  }, [showQr, businessQrCode])

  useEffect(() => {
    if (!showFeatures) return
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (
        event.target instanceof Node &&
        !featureIsland.current?.contains(event.target)
      )
        setShowFeatures(false)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowFeatures(false)
    }
    document.addEventListener("mousedown", closeOnOutsideClick)
    document.addEventListener("keydown", closeOnEscape)
    return () => {
      document.removeEventListener("mousedown", closeOnOutsideClick)
      document.removeEventListener("keydown", closeOnEscape)
    }
  }, [showFeatures])

  useEffect(() => {
    if (merchant.subscription?.required) return
    if (merchant.billingEnabled === false && showBilling) {
      setShowBilling(false)
      setFeatureAccessNotice("billing")
    }
    if (merchant.accountsEnabled === false && showAccounts) {
      setShowAccounts(false)
      setFeatureAccessNotice("accounts")
    }
  }, [
    merchant.accountsEnabled,
    merchant.billingEnabled,
    merchant.subscription?.required,
    showAccounts,
    showBilling,
  ])

  useEffect(() => {
    if (!selectedId || !selected) return
    const customerId = selectedId
    const phone = selected.phone
    const syncSelectedBalance = async () => {
      try {
        const query = new URLSearchParams({
          businessId: String(merchant.id),
          phone,
        })
        const result = await apiRequest<{
          balance: number
          activities?: Activity[]
        }>(`/customer-balance?${query.toString()}`)
        const customerActivities = Array.isArray(result.activities)
          ? result.activities
          : []
        setCustomers((items) =>
          items.map((customer) =>
            customer.id === customerId && customer.points !== result.balance
              ? { ...customer, points: result.balance }
              : customer,
          ),
        )
        setActivities((items) => {
          const otherCustomers = items.filter(
            (activity) =>
              !(
                activity.businessId === merchant.id &&
                (activity.phone ?? "").replace(/\D/g, "") ===
                  phone.replace(/\D/g, "")
              ),
          )
          const merged = [...customerActivities, ...otherCustomers]
          return JSON.stringify(merged) === JSON.stringify(items)
            ? items
            : merged
        })
      } catch (error) {
        console.error("Unable to refresh selected customer balance", error)
      }
    }
    const timer = window.setInterval(syncSelectedBalance, 3000)
    syncSelectedBalance()
    return () => window.clearInterval(timer)
  }, [merchant.id, selectedId])

  const updatePoints = async (amount: number) => {
    if (!selectedId || !selected) return false
    setPointError("")
    setPointMessage("")
    setPointUpdating(true)
    try {
      const result = await apiRequest<{
        balance: number
        customer: Customer
        transaction: Activity
      }>("/adjust-points", {
        method: "POST",
        body: JSON.stringify({
          businessId: merchant.id,
          customerId: selected.id,
          phone: selected.phone,
          customerName: selected.name,
          customerReward: selected.reward,
          delta: amount,
        }),
      })
      const updated = { ...selected, ...result.customer, points: result.balance }
      setCustomers((items) =>
        items.map((item) => (item.id === selectedId ? updated : item)),
      )
      setActivities((items) =>
        items.some((item) => item.id === result.transaction.id)
          ? items
          : [result.transaction, ...items],
      )
      setPointMessage(
        `${Math.abs(amount).toLocaleString()} points ${
          amount > 0 ? "added" : "reduced"
        }. New balance: ${result.balance.toLocaleString()}.`,
      )
      return true
    } catch (error) {
      setPointError(
        error instanceof Error ? error.message : "Unable to update points.",
      )
      return false
    } finally {
      setPointUpdating(false)
    }
  }
  const issueConnectPoints = async (customerId: number, amount: number) => {
    const customer = customers.find((item) => item.id === customerId)
    if (!customer) throw new Error("Choose a valid customer.")
    const result = await apiRequest<{
      balance: number
      customer: Customer
      transaction: Activity
    }>("/adjust-points", {
      method: "POST",
      body: JSON.stringify({
        businessId: merchant.id,
        customerId: customer.id,
        phone: customer.phone,
        customerName: customer.name,
        customerReward: customer.reward,
        delta: amount,
      }),
    })
    setCustomers((items) =>
      items.map((item) =>
        item.id === customerId
          ? { ...item, ...result.customer, points: result.balance }
          : item,
      ),
    )
    setActivities((items) =>
      items.some((item) => item.id === result.transaction.id)
        ? items
        : [result.transaction, ...items],
    )
  }
  const issueConnectNfcPoints = async (amount: number, reason: string) => {
    await apiRequest("/nfc/issues", {
      method: "POST",
      body: JSON.stringify({ businessId: merchant.id, amount, reason }),
    })
  }
  const updateReward = (reward: string) => {
    if (!selectedId || !selected) return
    const updated = { ...selected, reward }
    setCustomers((items) =>
      items.map((item) => (item.id === selectedId ? updated : item)),
    )
    onCustomerChanged(updated, merchant.id)
  }
  const applyCustomPoints = async (direction: "add" | "reduce") => {
    const amount = Math.floor(Number(customPoints))
    setPointError("")
    if (!Number.isFinite(amount) || amount <= 0) {
      setPointError("Enter a valid number of points.")
      return
    }
    if (direction === "reduce" && selected && amount > selected.points) {
      setPointError(
        `You can reduce up to ${selected.points.toLocaleString()} points.`,
      )
      return
    }
    const saved = await updatePoints(direction === "add" ? amount : -amount)
    if (saved) setCustomPoints("")
  }
  const verifyClaim = async (event: FormEvent) => {
    event.preventDefault()
    setVerifyResult(null)
    try {
      const result = await apiRequest<{
        claim: { customerName: string; title: string; points: number }
      }>("/verify-claim", {
        method: "POST",
        body: JSON.stringify({ code: verifyCode }),
      })
      setVerifyResult({
        success: true,
        message: "Claim verified successfully",
        detail: `${result.claim.customerName} · ${result.claim.title} · ${result.claim.points} points`,
      })
      setVerifyCode("")
    } catch (error) {
      setVerifyResult({
        success: false,
        message:
          error instanceof Error
            ? error.message
            : "Unable to verify this claim code.",
      })
    }
  }
  const createCustomer = async (name: string, phone: string) => {
    const result = await apiRequest<{ customer: Customer }>(
      "/business/customers",
      {
        method: "POST",
        body: JSON.stringify({
          businessId: merchant.id,
          name,
          phone,
        }),
      },
    )
    setCustomers((items) =>
      items.some((item) => item.id === result.customer.id)
        ? items
        : [result.customer, ...items],
    )
  }
  const addCustomer = async (event: FormEvent) => {
    event.preventDefault()
    setAddCustomerError("")
    try {
      await createCustomer(newName, newPhone)
      setNewName("")
      setNewPhone("")
      setShowAdd(false)
    } catch (error) {
      setAddCustomerError(
        error instanceof Error ? error.message : "Unable to add customer.",
      )
    }
  }
  const openCardEditor = () => {
    setCardName(merchant.name)
    setCardColor(merchant.color)
    setCardLogo(merchant.logo)
    setCardLogoError("")
    setShowCardEditor(true)
  }
  const saveCard = (event: FormEvent) => {
    event.preventDefault()
    setBusinesses((items) =>
      items.map((item) =>
        item.id === merchant.id
          ? { ...item, name: cardName.trim(), color: cardColor, logo: cardLogo }
          : item,
      ),
    )
    setShowCardEditor(false)
  }
  const chooseLogo = async (file?: File) => {
    if (!file) return
    setCardLogoError("")
    try {
      setCardLogo(await resizeBusinessLogo(file))
    } catch (error) {
      setCardLogoError(
        error instanceof Error ? error.message : "Unable to use this logo.",
      )
    }
  }
  const resetRewardForm = () => {
    setEditingRewardId(null)
    setRewardTitle("")
    setRewardPoints("250")
    setRewardDescription("")
    setRewardDeliveryEnabled(false)
    setRewardKind("ordinary")
    setRewardDiscount("")
    setRewardDiscountError("")
    clearRewardImage()
  }
  const clearRewardImage = () => {
    ++rewardImageRequest.current
    setRewardImage("")
    setRewardImageError("")
    setRewardImageLoading(false)
  }
  const chooseRewardImage = async (file: File) => {
    const request = ++rewardImageRequest.current
    setRewardImageError("")
    setRewardImageLoading(true)
    try {
      const logo = await resizeBusinessLogo(file, true)
      if (request === rewardImageRequest.current) setRewardImage(logo)
    } catch (error) {
      if (request === rewardImageRequest.current)
        setRewardImageError(error instanceof Error ? error.message : "Unable to use this image.")
    } finally {
      if (request === rewardImageRequest.current) setRewardImageLoading(false)
    }
  }
  const editReward = (reward: Reward) => {
    clearRewardImage()
    setEditingRewardId(reward.id)
    setRewardTitle(reward.title)
    setRewardPoints(String(reward.points))
    setRewardDescription(reward.description)
    setRewardDeliveryEnabled(reward.deliveryEnabled === true)
    setRewardKind(reward.coupon?.type ?? "ordinary")
    setRewardDiscount(reward.coupon ? String(reward.coupon.value / 100) : "")
    setRewardDiscountError("")
    setRewardImage(reward.logo ?? "")
  }
  const saveReward = (event: FormEvent) => {
    event.preventDefault()
    if (rewardImageLoading) return
    let coupon: RewardCoupon | null = null
    setRewardDiscountError("")
    try {
      if (rewardKind !== "ordinary")
        coupon = readRewardCoupon({ type: rewardKind, value: Math.round(Number(rewardDiscount) * 100) })
    } catch {
      setRewardDiscountError("Enter a discount within the allowed range.")
      return
    }
    const otherImageLength = businesses.reduce((total, business) => total +
      business.rewards.reduce((subtotal, reward) =>
        subtotal + (business.id === merchant.id && reward.id === editingRewardId ? 0 : reward.logo?.length ?? 0), 0), 0)
    if (rewardImage && otherImageLength + rewardImage.length > rewardImageBudget) {
      setRewardImageError("Reward images are using too much space. Remove an image from another reward or choose a smaller one.")
      return
    }
    const reward: Reward = {
      id: editingRewardId ?? Date.now(),
      title: rewardTitle.trim(),
      points: Number(rewardPoints),
      description: rewardDescription.trim(),
      deliveryEnabled: !coupon && rewardDeliveryEnabled,
      ...(coupon ? { coupon } : {}),
      ...(rewardImage ? { logo: rewardImage } : {}),
    }
    setBusinesses((items) =>
      items.map((item) =>
        item.id !== merchant.id
          ? item
          : {
              ...item,
              rewards: editingRewardId
                ? item.rewards.map((current) =>
                    current.id === editingRewardId ? reward : current,
                  )
                : [...item.rewards, reward],
            },
      ),
    )
    resetRewardForm()
  }
  const openBroadcast = async () => {
    setShowBroadcast(true)
    setBroadcastMessage("")
    try {
      const [audience, campaigns] = await Promise.all([
        apiRequest<{ eligibleRecipients: number }>(
          `/business/${merchant.id}/notification-audience`,
        ),
        apiRequest<{ campaigns: NotificationCampaign[] }>(
          `/business/${merchant.id}/campaigns`,
        ),
      ])
      setBroadcastAudience(audience.eligibleRecipients)
      setBroadcastCampaigns(campaigns.campaigns)
    } catch (error) {
      setBroadcastMessage(
        error instanceof Error
          ? error.message
          : "Unable to load notification audience.",
      )
    }
  }
  const sendBroadcast = async (event: FormEvent) => {
    event.preventDefault()
    setBroadcastBusy(true)
    setBroadcastMessage("")
    try {
      const result = await apiRequest<{
        campaignId: string
        eligibleRecipients: number
      }>(`/business/${merchant.id}/broadcast`, {
        method: "POST",
        body: JSON.stringify({ title: broadcastTitle, body: broadcastBody }),
      })
      setBroadcastMessage(
        `Notification queued for ${result.eligibleRecipients} opted-in member${
          result.eligibleRecipients === 1 ? "" : "s"
        }.`,
      )
      setBroadcastCampaigns((items) => [
        {
          id: result.campaignId,
          title: broadcastTitle,
          body: broadcastBody,
          status: "queued",
          eligibleRecipients: result.eligibleRecipients,
          inboxCreated: 0,
          pushesDelivered: 0,
          createdAt: new Date().toISOString(),
        },
        ...items,
      ])
      setBroadcastTitle("")
      setBroadcastBody("")
    } catch (error) {
      setBroadcastMessage(
        error instanceof Error
          ? error.message
          : "Unable to send this notification.",
      )
    } finally {
      setBroadcastBusy(false)
    }
  }
  const syncNfcReporting = async () => {
    try {
      const result = await apiRequest<{
        state: { customers?: Customer[]; activities?: Activity[] } | null
      }>("/me")
      if (result.state?.customers) setCustomers(result.state.customers)
      if (result.state?.activities) setActivities(result.state.activities)
    } catch {
      // The NFC panel continues polling and will retry reconciliation.
    }
  }

  const connectPlusMode =
    new URLSearchParams(window.location.search).get("connectPlus") === "1"
  const connectFeatures = {
    points: canUseSubscriptionFeature("points"),
    nfc: canUseSubscriptionFeature("nfc"),
    rfid: canUseSubscriptionFeature("rfid"),
  }

  if (connectPlusMode && !canUseSubscriptionFeature("connect")) {
    return <main className="grid min-h-screen place-items-center bg-[#faf6fc] p-4 text-[#2c104f]">
      <div className="grid gap-3">
        <h1 className="text-xl font-extrabold">Connect+ is not enabled</h1>
        <p className="text-sm">Contact Perklyn to check access for {merchant.name}.</p>
        <Button onClick={() => window.perklynDesktop ? window.perklynDesktop.close() : window.location.assign("/")}>Close Connect+</Button>
      </div>
    </main>
  }
  if (connectPlusMode && showNfc && connectFeatures.nfc) {
    return (
      <NfcManager
        businessId={merchant.id}
        onClose={() => setShowNfc(false)}
        onClaimed={syncNfcReporting}
      />
    )
  }
  if (connectPlusMode && showRfid && connectFeatures.rfid) {
    return (
      <RfidWorkspace
        business={merchant}
        onClose={() => setShowRfid(false)}
        onDataChanged={syncNfcReporting}
      />
    )
  }
  if (connectPlusMode) {
    return (
      <ConnectPlus
        businessName={merchant.name}
        customers={customers}
        desktopMode
        features={connectFeatures}
        onClose={() => window.perklynDesktop?.close()}
        onAddCustomer={createCustomer}
        onIssueManual={issueConnectPoints}
        onIssueNfc={issueConnectNfcPoints}
        onOpenRfid={() => setShowRfid(true)}
      />
    )
  }

  return (
    <div className="app-dashboard business-portal-theme min-h-screen bg-[#f8f3ff]">
      <DashboardHeader
        title={merchant.name}
        subtitle="Business portal"
        onLogout={onLogout}
        onSettings={() => setShowSettings(true)}
        onNotifications={onNotifications}
        unreadCount={unreadCount}
        floating
      />
      {showDeliveries && canViewDeliveries && (
        <RewardDeliveryInbox key={deliveryBusinessId} businessId={deliveryBusinessId}
          onClose={() => setShowDeliveries(false)} onViewed={refreshDeliveryBadge} />
      )}
      <main className="dashboard-main">
        {merchant.subscription?.required &&
          (!merchant.subscription.effectiveAccess ||
            merchant.subscription.graceEndsAt ||
            merchant.subscription.cancelAtPeriodEnd) && (
            <button
              className={`business-subscription-banner ${
                merchant.subscription.effectiveAccess ? "warning" : "restricted"
              }`}
              onClick={() => setShowSettings(true)}
            >
              <span>
                <b>
                  {merchant.subscription.effectiveAccess
                    ? "Subscription action needed"
                    : "Business access requires payment"}
                </b>
                <small>
                  {merchant.subscription.graceEndsAt
                    ? `Complete payment before ${new Date(merchant.subscription.graceEndsAt).toLocaleString("en-IN")}.`
                    : merchant.subscription.cancelAtPeriodEnd
                      ? "Your subscription is scheduled to end after the current paid period."
                      : merchant.subscription.reason ||
                        "Choose a published plan to restore business tools."}
                </small>
              </span>
              <strong>Manage subscription</strong>
            </button>
          )}
        <div className="flex flex-col justify-between gap-5 md:flex-row md:items-end">
          <div>
            <div className="page-kicker">Business overview</div>
            <div className="page-title">
              Good morning, {safeProfile.name.split(" ")[0]}.
            </div>
            <p className="mt-2 text-[#6e7d77]">
              {safeProfile.isNew
                ? "Your new loyalty account is ready to set up."
                : "Here’s what’s happening with your loyalty community."}
            </p>
          </div>
          <div className="business-primary-actions" ref={featureIsland}>
            <Button
              onClick={openBilling}
            >
              <Icon name="card" size={18} />
              Billing / POS
            </Button>
            <Button variant="secondary" className="website-control-action !basis-auto" onClick={() => openSubscribedFeature("website", () => setShowWebsite(true))}>
              <Icon name="grid" size={18} />
              Website Control
            </Button>
            <Button variant="secondary" onClick={openAccounts}>
              <Icon name="grid" size={18} />
              Accounts
            </Button>
            <Button
              variant="secondary"
              className={showFeatures ? "features-trigger active" : "features-trigger"}
              onClick={() => setShowFeatures((open) => !open)}
              aria-expanded={showFeatures}
            >
              <Icon name="grid" size={18} />
              Features
              {deliveryUnread > 0 && <span className="rounded-full bg-[#6d287e] px-2 py-0.5 text-xs font-extrabold text-white">
                <span aria-hidden="true">{deliveryUnread > 99 ? "99+" : deliveryUnread}</span>
                <span className="sr-only">{deliveryUnread} unread delivery requests</span>
              </span>}
              <Icon name="chevron" size={15} />
            </Button>
            {showFeatures && (
              <div
                id="business-features-island"
                className="business-features-island"
                role="menu"
                aria-label="Business features"
              >
                <div className="business-features-heading">
                  <span>Business features</span>
                  <small>Choose what you want to manage</small>
                </div>
                <div className="business-features-grid">
                  {(!canUseSubscriptionFeature("billing") || merchant.billingEnabled === false) && <button type="button" role="menuitem" onClick={() => {
                    setShowFeatures(false)
                    setShowWorkerSetup(true)
                  }}><Icon name="card" size={18} />Billing / POS · Worker access</button>}
                  <button type="button" role="menuitem" onClick={() => {
                    setShowFeatures(false)
                    setShowWorkerHistory(true)
                  }}><Icon name="grid" size={18} />Worker History</button>
                  <button type="button" role="menuitem" onClick={() => openSubscribedFeature("loyalty", () => {
                    featureIsland.current?.querySelector<HTMLButtonElement>(".features-trigger")?.focus()
                    setShowDeliveries(true)
                  })}>
                    <Icon name="gift" size={18} />
                    Time to Delivery
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="connect-plus-feature"
                    onClick={() =>
                      openSubscribedFeature("connect", () =>
                        setShowConnectPlus(true),
                      )
                    }
                  >
                    <Icon name="plus" size={18} />
                    Connect+
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="customer-insights-feature"
                    onClick={() =>
                      openSubscribedFeature("loyalty", () =>
                        setShowCustomerInsights(true),
                      )
                    }
                  >
                    <Icon name="spark" size={18} />
                    Customer Insights
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      openSubscribedFeature("rfid", () => setShowRfid(true))
                    }
                  >
                    <Icon name="nfc" size={18} />
                    RFID Cards
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      openSubscribedFeature("nfc", () => setShowNfc(true))
                    }
                  >
                    <Icon name="nfc" size={18} />
                    Issue points by NFC
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      openSubscribedFeature("loyalty", () => setShowQr(true))
                    }
                  >
                    <Icon name="grid" size={18} />
                    View QR code
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      openSubscribedFeature("loyalty", () =>
                        setShowHistory(true),
                      )
                    }
                  >
                    <Icon name="grid" size={18} />
                    History
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      openSubscribedFeature("rewards", () =>
                        setShowRewards(true),
                      )
                    }
                  >
                    <Icon name="gift" size={18} />
                    Manage rewards
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      openSubscribedFeature("card", openCardEditor)
                    }
                  >
                    <Icon name="card" size={18} />
                    Edit loyalty card
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      openSubscribedFeature("broadcast", openBroadcast)
                    }
                  >
                    <Icon name="bell" size={18} />
                    Send notification
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() =>
                      openSubscribedFeature("beacon", () =>
                        setShowBeaconNotification(true),
                      )
                    }
                  >
                    <Icon name="bluetooth" size={18} />
                    Bluetooth beacon notification
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="featured"
                    onClick={() =>
                      openSubscribedFeature("loyalty", () => setShowAdd(true))
                    }
                  >
                    <Icon name="plus" size={18} />
                    Add customer
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <section className="stats-grid">
          <div className="stat-card">
            <i className="stat-icon">
              <Icon name="users" />
            </i>
            <div>
              <span>Total customers</span>
              <strong>{customers.length}</strong>
              <small>
                {safeProfile.isNew
                  ? "Ready for your first customer"
                  : "+12% this month"}
              </small>
            </div>
          </div>
          <div className="stat-card">
            <i className="stat-icon gold">
              <Icon name="spark" />
            </i>
            <div>
              <span>Points issued</span>
              <strong>
                {customers
                  .reduce((sum, item) => sum + item.points, 0)
                  .toLocaleString()}
              </strong>
              <small>Across all customers</small>
            </div>
          </div>
          <div className="stat-card">
            <i className="stat-icon pale">
              <Icon name="gift" />
            </i>
            <div>
              <span>Rewards redeemed</span>
              <strong>{verifiedRewards.length}</strong>
              <small>
                {verifiedThisWeek === 0
                  ? "No verifications this week"
                  : `${verifiedThisWeek} verified this week`}
              </small>
            </div>
          </div>
        </section>

        <section className="table-card">
          <div className="table-toolbar">
            <div>
              <div className="text-lg font-extrabold text-[#45206f]">
                Your customers
              </div>
              <div className="mt-1 text-sm text-[#7a8984]">
                Manage points and rewards for each member.
              </div>
            </div>
            <label className="search-box">
              <Icon name="search" size={18} />
              <input
                ref={(element) =>
                  element?.style.setProperty("color", "#ffffff", "important")
                }
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search name or phone"
              />
            </label>
          </div>
          <div className="hidden grid-cols-[1.35fr_1fr_.65fr_.8fr_1.1fr_.2fr] gap-4 border-y border-[#ebdff4] bg-[#faf5ff] px-6 py-3 text-[.69rem] font-extrabold uppercase tracking-[.1em] text-[#91849a] md:grid">
            <span>Customer</span>
            <span>Phone</span>
            <span>Points</span>
            <span>Issued by NFC</span>
            <span>Current reward</span>
            <span></span>
          </div>
          <div>
            {filtered.map((customer) => (
              <button
                key={customer.id}
                onClick={() => setSelectedId(customer.id)}
                className="customer-row"
              >
                <span className="flex items-center gap-3">
                  <i className="avatar">
                    {customer.name
                      .split(" ")
                      .map((part) => part[0])
                      .join("")}
                  </i>
                  <span>
                    <b>{customer.name}</b>
                    <small>Joined {customer.joined}</small>
                  </span>
                </span>
                <span className="muted-cell">
                  <Icon name="phone" size={14} />
                  {customer.phone}
                </span>
                <span className="point-pill">
                  {customer.points.toLocaleString()} pts
                </span>
                <span className="nfc-points-cell">
                  {customer.nfcPoints
                    ? `${customer.nfcPoints.toLocaleString()} pts`
                    : "—"}
                </span>
                <span className="reward-cell">{customer.reward}</span>
                <Icon name="chevron" size={17} />
              </button>
            ))}
          </div>
        </section>
      </main>

      {selected && (
        <div className="modal-backdrop" onMouseDown={() => setSelectedId(null)}>
          <section
            className="side-panel"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div className="page-kicker">Customer account</div>
              <button
                className="icon-button"
                onClick={() => setSelectedId(null)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="mt-8 flex items-center gap-4">
              <i className="avatar large">
                {selected.name
                  .split(" ")
                  .map((part) => part[0])
                  .join("")}
              </i>
              <div>
                <div className="text-xl font-extrabold text-[#3b1765]">
                  {selected.name}
                </div>
                <div className="mt-1 text-sm text-[#83758a]">
                  {selected.phone}
                </div>
              </div>
            </div>
            <div className="points-balance">
              <span>Current balance</span>
              <strong>{selected.points.toLocaleString()}</strong>
              <small>loyalty points</small>
            </div>
            {canUseSubscriptionFeature("points") ? <div className="mt-8">
              <div className="field-label">Adjust points</div>
              <div className="mt-2 grid grid-cols-3 gap-2">
                <Button
                  disabled={pointUpdating}
                  variant="secondary"
                  onClick={() => updatePoints(-50)}
                >
                  <Icon name="minus" size={15} />
                  50
                </Button>
                <Button
                  disabled={pointUpdating}
                  variant="secondary"
                  onClick={() => updatePoints(50)}
                >
                  <Icon name="plus" size={15} />
                  50
                </Button>
                <Button
                  disabled={pointUpdating}
                  onClick={() => updatePoints(100)}
                >
                  <Icon name="plus" size={15} />
                  100
                </Button>
              </div>
              <div className="custom-points">
                <input
                  disabled={pointUpdating}
                  type="number"
                  min="1"
                  inputMode="numeric"
                  value={customPoints}
                  onChange={(event) => setCustomPoints(event.target.value)}
                  placeholder="Enter any number of points"
                  aria-label="Custom point amount"
                />
                <Button
                  disabled={pointUpdating}
                  variant="secondary"
                  onClick={() => applyCustomPoints("reduce")}
                >
                  <Icon name="minus" size={16} />
                  {pointUpdating ? "Saving…" : "Reduce points"}
                </Button>
                <Button
                  disabled={pointUpdating}
                  onClick={() => applyCustomPoints("add")}
                >
                  <Icon name="plus" size={16} />
                  {pointUpdating ? "Saving…" : "Add points"}
                </Button>
              </div>
              {pointError && (
                <span className="field-error-message" role="alert">
                  {pointError}
                </span>
              )}
              {pointMessage && (
                <span className="field-success-message" role="status">
                  {pointMessage}
                </span>
              )}
            </div> : <p className="mt-8 text-sm">Manual points adjustments are not included with your current plan.</p>}
            <label className="field-label mt-7">
              Issued reward
              <select
                className="field"
                aria-label="Reward and reason for issuing"
                value={selected.reward}
                onChange={(event) => updateReward(event.target.value)}
              >
                <option value="Free signature drink">
                  Free signature drink — Loyalty milestone reached
                </option>
                <option value="10% off next visit">
                  10% off next visit — Thank you for returning
                </option>
                <option value="Free pastry">
                  Free pastry — Points achievement reward
                </option>
                <option value="VIP tasting menu">
                  VIP tasting menu — VIP customer recognition
                </option>
                <option value="Welcome reward">
                  Welcome reward — New customer appreciation
                </option>
              </select>
            </label>
            <div className="customer-activity">
              <div className="flex items-center justify-between">
                <b>Customer activity</b>
                <span>{selectedActivities.length} records</span>
              </div>
              {selectedActivities.length === 0 ? (
                <p>No activity recorded for this customer yet.</p>
              ) : (
                selectedActivities.slice(0, 12).map((item) => (
                  <div className="customer-activity-row" key={item.id}>
                    <i className={item.type}>
                      <Icon
                        name={
                          item.type === "claimed"
                            ? "gift"
                            : item.type === "nfc_issued"
                              ? "nfc"
                              : item.type === "issued"
                                ? "plus"
                                : "minus"
                        }
                        size={14}
                      />
                    </i>
                    <div>
                      <b>{item.description}</b>
                      <small>
                        <em className={`activity-kind ${item.type}`}>
                          {item.type === "nfc_issued"
                            ? "Issued by NFC"
                            : item.type === "issued"
                              ? "Points issued"
                              : item.type === "claimed"
                                ? "Points claimed"
                                : "Adjustment"}
                        </em>
                        {formatActivityTime(item.occurredAt)}
                      </small>
                    </div>
                    <span className={item.type}>
                      {item.type === "issued" || item.type === "nfc_issued"
                        ? "+"
                        : "−"}
                      {item.points} pts
                    </span>
                  </div>
                ))
              )}
            </div>
            <div className="mt-auto rounded-2xl bg-[#f6effc] p-4 text-sm leading-6 text-[#667871]">
              <b className="text-[#1b4d3e]">Merchant-safe balance</b>
              <br />
              These points are stored only under {merchant.name} and never mixed
              with another business.
            </div>
          </section>
        </div>
      )}

      {showAdd && (
        <div className="modal-backdrop" onMouseDown={() => setShowAdd(false)}>
          <form
            onSubmit={addCustomer}
            className="dialog"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <div>
                <div className="text-xl font-extrabold text-[#3b1765]">
                  Add a customer
                </div>
                <p className="mt-1 text-sm text-[#84768c]">
                  Connect a customer to your loyalty program.
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setShowAdd(false)}
              >
                ×
              </button>
            </div>
            <label className="field-label mt-7">
              Customer name
              <input
                required
                className="field"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="e.g. Avery Johnson"
              />
            </label>
            <label className="field-label mt-5">
              Phone number
              <PhoneField onChange={setNewPhone} />
            </label>
            <Button type="submit" className="mt-7 w-full justify-center">
              Add to Perklyn
              <Icon name="arrow" size={18} />
            </Button>
            {addCustomerError && (
              <div className="field-error-message" role="alert">
                {addCustomerError}
              </div>
            )}
          </form>
        </div>
      )}

      {showCardEditor && canUseSubscriptionFeature("card") && (
        <div
          className="modal-backdrop card-editor-backdrop"
          onMouseDown={() => setShowCardEditor(false)}
        >
          <form
            onSubmit={saveCard}
            className="card-editor"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <div className="page-kicker">Customer-facing card</div>
                <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
                  Design your loyalty card
                </div>
                <p className="mt-2 text-sm text-[#84768c]">
                  Changes appear on every connected customer’s wallet.
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setShowCardEditor(false)}
              >
                ×
              </button>
            </div>
            <div
              className={`card-editor-preview bg-gradient-to-br ${cardColor}`}
            >
              <div className="card-glow" />
              <div className="relative z-10 flex h-full flex-col justify-between">
                <div className="flex items-start justify-between">
                  <div className="editor-logo">
                    <img src={cardLogo} alt="Business logo preview" />
                  </div>
                  <span className="text-xs font-extrabold tracking-[-.02em] text-[#ff4fa3]">
                    Perklyn
                  </span>
                </div>
                <div>
                  <div className="text-xs text-white/55">Your loyalty card</div>
                  <div className="mt-1 text-2xl font-extrabold text-white">
                    {cardName || "Your business name"}
                  </div>
                </div>
              </div>
            </div>
            <label className="field-label mt-7">
              Business name shown on card
              <input
                required
                className="field"
                value={cardName}
                onChange={(event) => setCardName(event.target.value)}
                maxLength={40}
              />
            </label>
            <div className="field-label mt-6">
              Card color
              <div className="color-options">
                {cardColors.map((option) => (
                  <button
                    type="button"
                    key={option.name}
                    onClick={() => setCardColor(option.value)}
                    aria-label={option.name}
                    aria-pressed={cardColor === option.value}
                    className={`color-swatch bg-gradient-to-br ${option.value} ${
                      cardColor === option.value ? "selected" : ""
                    }`}
                  >
                    <Icon name="check" size={15} />
                  </button>
                ))}
              </div>
            </div>
            <div className="field-label mt-6">
              Business logo
              <label className="logo-uploader">
                <span className="upload-logo-preview">
                  <img src={cardLogo} alt="" />
                </span>
                <span>
                  <b>Upload a new logo</b>
                  <small>PNG, JPG or WebP. Square images work best.</small>
                </span>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={(event) => chooseLogo(event.target.files?.[0])}
                />
              </label>
              {cardLogoError && (
                <span className="field-error-message" role="alert">
                  {cardLogoError}
                </span>
              )}
            </div>
            <div className="mt-7 flex justify-end gap-2">
              <Button
                variant="secondary"
                onClick={() => setShowCardEditor(false)}
              >
                Cancel
              </Button>
              <Button type="submit">
                Save card changes
                <Icon name="check" size={17} />
              </Button>
            </div>
          </form>
        </div>
      )}

      {showRewards && canUseSubscriptionFeature("rewards") && (
        <div
          className="modal-backdrop card-editor-backdrop"
          onMouseDown={() => setShowRewards(false)}
        >
          <section
            className="reward-manager"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <div className="page-kicker">Customer rewards</div>
                <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
                  Manage rewards
                </div>
                <p className="mt-2 text-sm text-[#84768c]">
                  These rewards appear under your card in the customer wallet.
                </p>
              </div>
              <button
                className="icon-button"
                onClick={() => setShowRewards(false)}
              >
                ×
              </button>
            </div>
            <div className="reward-manager-grid">
              <div className="space-y-3">
                <div className="text-xs font-extrabold uppercase tracking-[.12em] text-[#92859b]">
                  Active rewards
                </div>
                {merchant.rewards.map((reward) => (
                  <div
                    className={`merchant-reward ${
                      editingRewardId === reward.id ? "active" : ""
                    }`}
                    key={reward.id}
                  >
                    <RewardThumbnail key={reward.logo ?? ""} logo={reward.logo} title={reward.title} />
                    <div>
                      <b>{reward.title}</b>
                      <small>
                        {reward.points} points · {reward.description}
                      </small>
                      {reward.coupon && <small>{reward.coupon.type === "percent" ? `${reward.coupon.value / 100}% off` : `₹${reward.coupon.value / 100} off`} · POS coupon</small>}
                    </div>
                    <button onClick={() => editReward(reward)}>Edit</button>
                  </div>
                ))}
              </div>
              <form onSubmit={saveReward} className="reward-form">
                <div className="text-sm font-extrabold text-[#45206f]">
                  {editingRewardId ? "Edit reward" : "Add a reward"}
                </div>
                <label className="field-label mt-5">
                  Reward name
                  <input
                    required
                    className="field"
                    value={rewardTitle}
                    onChange={(event) => setRewardTitle(event.target.value)}
                    placeholder="e.g. Free signature drink"
                  />
                </label>
                <label className="field-label mt-4">
                  Points required
                  <input
                    required
                    min="1"
                    className="field"
                    type="number"
                    value={rewardPoints}
                    onChange={(event) => setRewardPoints(event.target.value)}
                  />
                </label>
                <label className="field-label mt-4">
                  Reward type
                  <select className="field min-h-11" value={rewardKind}
                    onChange={(event) => { setRewardKind(event.target.value as typeof rewardKind); setRewardDiscount(""); setRewardDiscountError("") }}>
                    <option value="ordinary">Regular reward</option>
                    <option value="percent">Percentage discount coupon</option>
                    <option value="fixed">Fixed rupee discount coupon</option>
                  </select>
                </label>
                {rewardKind !== "ordinary" && <label className="field-label mt-4">
                  Discount {rewardKind === "percent" ? "(%)" : "(₹)"}
                  <input required type="number" className="field min-h-11" min="0.01" step="0.01"
                    max={rewardKind === "percent" ? 100 : 1000000} value={rewardDiscount}
                    onChange={(event) => { setRewardDiscount(event.target.value); setRewardDiscountError("") }} />
                  {rewardDiscountError && <span role="alert">{rewardDiscountError}</span>}
                </label>}
                <label className="field-label mt-4">
                  Description
                  <textarea
                    required
                    className="field min-h-24 resize-none"
                    value={rewardDescription}
                    onChange={(event) =>
                      setRewardDescription(event.target.value)
                    }
                    placeholder="What the customer can redeem in store"
                  />
                </label>
                <div className="mt-4 rounded-xl border border-[#d9c7e7] bg-white p-3 text-[#45206f]">
                  <label className="block text-sm font-bold" htmlFor="reward-image-file">Reward image (optional)</label>
                  <p id="reward-image-hint" className="mt-1 text-sm text-[#594369]">PNG, JPG, or WebP up to 8 MB. Customers can tap the thumbnail to enlarge it.</p>
                  <input id="reward-image-file" type="file" accept="image/png,image/jpeg,image/webp" aria-describedby="reward-image-hint"
                    className="mt-2 block min-h-11 w-full min-w-0 max-w-full rounded-lg text-sm file:mr-2 file:min-h-11 file:rounded-lg file:border-0 file:bg-[#f1e7f8] file:px-3 file:font-semibold file:text-[#512779] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]"
                    onChange={(event) => {
                      const file = event.currentTarget.files?.[0]
                      event.currentTarget.value = ""
                      if (file) void chooseRewardImage(file)
                    }} />
                  {rewardImageLoading && <p className="mt-2 text-sm"><InlineLoading label="Preparing image" /></p>}
                  {rewardImage && (
                    <div className="mt-2 flex items-center gap-3">
                      <RewardThumbnail key={rewardImage} logo={rewardImage} title={rewardTitle || "Reward"} />
                      <button type="button" onClick={clearRewardImage}
                        className="min-h-11 rounded-lg px-2 text-sm font-semibold text-[#512779] underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]">Remove image</button>
                    </div>
                  )}
                  {rewardImageError && <p role="alert" className="mt-2 text-sm text-[#81203c]">{rewardImageError}</p>}
                </div>
                {rewardKind === "ordinary" && <label className="mt-4 flex min-h-11 items-center gap-3 rounded-xl border border-[#d9c7e7] bg-white px-3 py-2 text-sm font-semibold text-[#45206f]">
                  <input type="checkbox" className="size-5 shrink-0 accent-[#512779] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#512779]"
                    checked={rewardDeliveryEnabled} onChange={(event) => setRewardDeliveryEnabled(event.target.checked)} />
                  Allow delivery for this reward
                </label>}
                <div className="mt-5 flex gap-2">
                  {editingRewardId && (
                    <Button variant="secondary" onClick={resetRewardForm}>
                      Cancel
                    </Button>
                  )}
                  <Button type="submit" className="flex-1" disabled={rewardImageLoading}>
                    {editingRewardId ? "Save changes" : "Add reward"}
                    <Icon name={editingRewardId ? "check" : "plus"} size={16} />
                  </Button>
                </div>
              </form>
            </div>
          </section>
        </div>
      )}

      {showHistory && (
        <div
          className="modal-backdrop card-editor-backdrop"
          onMouseDown={() => setShowHistory(false)}
        >
          <section
            className="history-panel"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <div className="page-kicker">Points ledger</div>
                <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
                  Customer activity history
                </div>
                <p className="mt-2 text-sm text-[#84768c]">
                  Track who received points and who claimed rewards.
                </p>
              </div>
              <button
                className="icon-button"
                onClick={() => setShowHistory(false)}
              >
                ×
              </button>
            </div>
            <div className="history-summary">
              <div>
                <span>Points issued</span>
                <strong>
                  {activities
                    .filter(
                      (item) =>
                        item.businessId === merchant.id &&
                        (item.type === "issued" || item.type === "nfc_issued"),
                    )
                    .reduce((sum, item) => sum + item.points, 0)}
                </strong>
              </div>
              <div>
                <span>Points claimed</span>
                <strong>
                  {activities
                    .filter(
                      (item) =>
                        item.businessId === merchant.id &&
                        item.type === "claimed",
                    )
                    .reduce((sum, item) => sum + item.points, 0)}
                </strong>
              </div>
              <div>
                <span>Total activities</span>
                <strong>
                  {
                    activities.filter((item) => item.businessId === merchant.id)
                      .length
                  }
                </strong>
              </div>
            </div>
            <div className="business-history-list">
              {activities
                .filter((item) => item.businessId === merchant.id)
                .map((item) => (
                  <div className="business-history-row" key={item.id}>
                    <i className={item.type}>
                      <Icon
                        name={
                          item.type === "claimed"
                            ? "gift"
                            : item.type === "nfc_issued"
                              ? "nfc"
                              : item.type === "issued"
                                ? "plus"
                                : "minus"
                        }
                        size={17}
                      />
                    </i>
                    <div>
                      <b>{item.customerName}</b>
                      <small>{item.phone}</small>
                    </div>
                    <div className="history-description">
                      <b>{item.description}</b>
                      <small>{formatActivityTime(item.occurredAt)}</small>
                    </div>
                    <span className={item.type}>
                      {item.type === "issued" || item.type === "nfc_issued"
                        ? "+"
                        : "−"}
                      {item.points} pts
                    </span>
                  </div>
                ))}
            </div>
          </section>
        </div>
      )}
      {showQr && (
        <div
          className="modal-backdrop card-editor-backdrop"
          onMouseDown={() => setShowQr(false)}
        >
          <section
            className="business-qr-dialog"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button
              className="icon-button qr-close"
              onClick={() => setShowQr(false)}
            >
              ×
            </button>
            <div className="qr-business-logo">
              <img src={merchant.logo} alt="" />
            </div>
            <div className="mt-4 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
              {merchant.name}
            </div>
            <p>
              Customers can scan this unique code to join your loyalty program.
            </p>
            <div className="qr-image-shell">
              {qrImage ? (
                <img src={qrImage} alt={`QR code for ${merchant.name}`} />
              ) : (
                <span>Generating secure QR…</span>
              )}
            </div>
            <div className="business-code-label">Unique business code</div>
            <code>{businessQrCode}</code>
            <div className="qr-security-note">
              <Icon name="check" size={16} />
              This QR code belongs only to {merchant.name}.
            </div>
          </section>
        </div>
      )}
      {showBroadcast && canUseSubscriptionFeature("broadcast") && (
        <div
          className="modal-backdrop card-editor-backdrop"
          onMouseDown={() => setShowBroadcast(false)}
        >
          <section
            className="broadcast-dialog"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <div className="page-kicker">Member communication</div>
                <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
                  Send a notification
                </div>
                <p className="mt-2 text-sm text-[#84768c]">
                  Reach opted-in members of {merchant.name}. Up to 3 broadcasts
                  are allowed every 24 hours.
                </p>
              </div>
              <button
                className="icon-button"
                onClick={() => setShowBroadcast(false)}
                aria-label="Close"
              >
                ×
              </button>
            </div>
            <div className="broadcast-audience">
              <Icon name="users" size={18} />
              <div>
                <b>
                  {broadcastAudience} eligible member
                  {broadcastAudience === 1 ? "" : "s"}
                </b>
                <span>
                  Customers control promotional notifications in their own
                  settings.
                </span>
              </div>
            </div>
            <form onSubmit={sendBroadcast} className="broadcast-grid">
              <div>
                <label className="field-label">
                  Title <span>{broadcastTitle.length}/60</span>
                  <input
                    required
                    maxLength={60}
                    className="field"
                    value={broadcastTitle}
                    onChange={(event) => setBroadcastTitle(event.target.value)}
                    placeholder="Weekend reward bonus"
                  />
                </label>
                <label className="field-label mt-5">
                  Message <span>{broadcastBody.length}/180</span>
                  <textarea
                    required
                    maxLength={180}
                    className="field min-h-28 resize-none"
                    value={broadcastBody}
                    onChange={(event) => setBroadcastBody(event.target.value)}
                    placeholder="Earn double points this Saturday at our store."
                  />
                </label>
                <Button
                  disabled={broadcastBusy || broadcastAudience === 0}
                  type="submit"
                  className="mt-5 w-full justify-center"
                >
                  <Icon name="bell" size={17} />
                  {broadcastBusy ? "Queuing…" : "Send to members"}
                </Button>
                {broadcastMessage && (
                  <div className="broadcast-message" role="status">
                    {broadcastMessage}
                  </div>
                )}
              </div>
              <div>
                <div className="text-xs font-extrabold uppercase tracking-[.12em] text-[#92859b]">
                  Notification preview
                </div>
                <div className="push-preview">
                  <img src="/icons/perklyn-192.png" alt="" />
                  <div>
                    <small>
                      <span className="font-extrabold text-[#ff4fa3]">
                        Perklyn
                      </span>{" "}
                      · now
                    </small>
                    <b>{broadcastTitle || "Your notification title"}</b>
                    <span>
                      {broadcastBody || "Your message will appear here."}
                    </span>
                  </div>
                </div>
                <div className="recent-campaigns">
                  <b>Recent sends</b>
                  {broadcastCampaigns.length === 0 ? (
                    <span>No campaigns sent yet.</span>
                  ) : (
                    broadcastCampaigns.slice(0, 3).map((campaign) => (
                      <div key={campaign.id}>
                        <span>
                          <b>{campaign.title}</b>
                          <small>
                            {campaign.eligibleRecipients} members ·{" "}
                            {campaign.status}
                          </small>
                        </span>
                        <em>
                          {new Intl.DateTimeFormat("en", {
                            dateStyle: "medium",
                          }).format(new Date(campaign.createdAt))}
                        </em>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </form>
          </section>
        </div>
      )}
      {showBeaconNotification && canUseSubscriptionFeature("beacon") && (
        <div
          className="modal-backdrop card-editor-backdrop"
          onMouseDown={() => setShowBeaconNotification(false)}
        >
          <section
            className="settings-dialog beacon-notification-dialog"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <div className="page-kicker">Proximity engagement</div>
                <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
                  Bluetooth beacon notification
                </div>
                <p className="mt-2 text-sm text-[#84768c]">
                  Notify opted-in customers when they enter the range of a
                  registered Bluetooth beacon.
                </p>
              </div>
              <button
                className="icon-button"
                onClick={() => setShowBeaconNotification(false)}
                aria-label="Close Bluetooth beacon notification"
              >
                ×
              </button>
            </div>
            <div className="beacon-notification-status">
              <i>
                <Icon name="bluetooth" size={24} />
              </i>
              <div>
                <b>Beacon setup required</b>
                <span>
                  Register and configure your physical beacon with Perklyn
                  before proximity notifications can be activated.
                </span>
              </div>
            </div>
            <div className="support-options">
              <button
                type="button"
                onClick={() => {
                  window.location.href =
                    "mailto:nishanth@perklyn.in?subject=Perklyn%20Bluetooth%20beacon%20setup"
                }}
              >
                <i>
                  <Icon name="card" size={22} />
                </i>
                <span>
                  <b>Request beacon setup</b>
                  <small>nishanth@perklyn.in</small>
                  <em>Include your business name and business ID</em>
                </span>
                <Icon name="chevron" size={18} />
              </button>
            </div>
          </section>
        </div>
      )}
      {showSettings && (
        <BusinessSubscriptionDialog
          merchant={merchant}
          onClose={() => setShowSettings(false)}
          onChanged={syncNfcReporting}
        />
      )}
      {showNfc && canUseSubscriptionFeature("nfc") && (
        <NfcManager
          businessId={merchant.id}
          onClose={() => setShowNfc(false)}
          onClaimed={syncNfcReporting}
        />
      )}
      {showRfid && canUseSubscriptionFeature("rfid") && (
        <RfidWorkspace
          business={merchant}
          onClose={() => setShowRfid(false)}
          onDataChanged={syncNfcReporting}
        />
      )}
      {showBilling && canUseSubscriptionFeature("billing") && (
        <BillingWorkspace
          merchant={merchant}
          onClose={() => setShowBilling(false)}
          onDataChanged={syncNfcReporting}
        />
      )}
      {showWebsite && canUseSubscriptionFeature("website") && (
        <WebsiteControl key={merchant.id} businessId={Number(merchant.id)} onClose={() => {
          setShowWebsite(false)
          window.requestAnimationFrame(() => featureIsland.current?.querySelector<HTMLButtonElement>(".website-control-action")?.focus())
        }} />
      )}
      {showWorkerHistory && <WorkerHistory business={merchant} onClose={() => {
        setShowWorkerHistory(false)
        featureIsland.current?.querySelector<HTMLButtonElement>(".features-trigger")?.focus()
      }} />}
      {showWorkerSetup && <div className="billing-workspace">
        <header className="billing-workspace-header"><button className="billing-back" onClick={() => setShowWorkerSetup(false)}>← Back to business</button>
          <div><strong>Billing & POS Settings</strong><span>{merchant.name}</span></div>
        </header>
        <main className="billing-workspace-main"><WorkerAccessSettings key={merchant.id} businessId={merchant.id} /></main>
      </div>}
      {showAccounts && canUseSubscriptionFeature("accounts") && (
        <div className="billing-workspace accounts-portal">
          <header className="billing-workspace-header">
            <button
              className="billing-back"
              onClick={() => setShowAccounts(false)}
            >
              ← Back to business
            </button>
            <div>
              <strong>Accounts</strong>
              <span>{merchant.name}</span>
            </div>
          </header>
          <main className="billing-workspace-main">
            <AccountsWorkspace merchant={merchant} />
          </main>
        </div>
      )}
      {showConnectPlus && canUseSubscriptionFeature("connect") && (
        <ConnectPlus
          businessName={merchant.name}
          customers={customers}
          features={connectFeatures}
          onClose={() => setShowConnectPlus(false)}
          onAddCustomer={createCustomer}
          onIssueManual={issueConnectPoints}
          onIssueNfc={issueConnectNfcPoints}
          onOpenRfid={() => {
            setShowConnectPlus(false)
            setShowRfid(true)
          }}
        />
      )}
      {showCustomerInsights && (
        <CustomerInsights
          businessId={merchant.id}
          businessName={merchant.name}
          billingEnabled={
            merchant.billingEnabled !== false &&
            canUseSubscriptionFeature("billing")
          }
          customers={customers}
          activities={activities}
          onClose={() => setShowCustomerInsights(false)}
          onOpenBilling={() => {
            setShowCustomerInsights(false)
            openBilling()
          }}
        />
      )}
      {featureAccessNotice && (
        <div
          className="modal-backdrop card-editor-backdrop"
          onMouseDown={() => setFeatureAccessNotice(null)}
        >
          <section
            className="settings-dialog billing-access-dialog"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <div className="page-kicker">
                  {featureAccessNotice === "accounts"
                    ? "Accounts access"
                    : "Billing access"}
                </div>
                <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
                  Contact the service department
                </div>
                <p className="mt-2 text-sm text-[#84768c]">
                  {featureAccessNotice === "accounts"
                    ? "Accounts is not enabled for this business account."
                    : "Billing / POS is not enabled for this business account."}{" "}
                  Contact Perklyn to request access.
                </p>
              </div>
              <button
                className="icon-button"
                onClick={() => setFeatureAccessNotice(null)}
                aria-label="Close feature access message"
              >
                ×
              </button>
            </div>
            <div className="support-options">
              <button
                type="button"
                onClick={() => {
                  window.location.href = "tel:+917010113277"
                }}
              >
                <i>
                  <Icon name="phone" size={22} />
                </i>
                <span>
                  <b>Call service department</b>
                  <small>+91 7010113277</small>
                </span>
                <Icon name="chevron" size={18} />
              </button>
              <button
                type="button"
                onClick={() => {
                  window.location.href =
                    `mailto:nishanth@perklyn.in?subject=Perklyn%20${
                      featureAccessNotice === "accounts"
                        ? "Accounts"
                        : "billing"
                    }%20access`
                }}
              >
                <i>
                  <Icon name="card" size={22} />
                </i>
                <span>
                  <b>Email service department</b>
                  <small>nishanth@perklyn.in</small>
                </span>
                <Icon name="chevron" size={18} />
              </button>
            </div>
          </section>
        </div>
      )}
      {showVerify && (
        <div
          className="modal-backdrop card-editor-backdrop"
          onMouseDown={() => setShowVerify(false)}
        >
          <form
            className="verify-dialog"
            onSubmit={verifyClaim}
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <div className="page-kicker">In-store redemption</div>
                <div className="mt-2 text-2xl font-extrabold tracking-[-.04em] text-[#3b1765]">
                  Verify claim code
                </div>
                <p className="mt-2 text-sm text-[#84768c]">
                  Enter the code shown on the customer’s phone. Codes are valid
                  for 24 hours and can only be used once.
                </p>
              </div>
              <button
                type="button"
                className="icon-button"
                onClick={() => setShowVerify(false)}
              >
                ×
              </button>
            </div>
            <label className="field-label mt-7">
              Customer claim code
              <input
                required
                className="field claim-code-input"
                value={verifyCode}
                onChange={(event) =>
                  setVerifyCode(
                    event.target.value
                      .replace(/[^a-zA-Z0-9]/g, "")
                      .toUpperCase(),
                  )
                }
                placeholder="e.g. A1B2C3D4"
                maxLength={8}
              />
            </label>
            <Button type="submit" className="mt-5 w-full justify-center">
              <Icon name="check" size={18} />
              Verify reward claim
            </Button>
            {verifyResult && (
              <div
                className={`verify-result ${
                  verifyResult.success ? "success" : "error"
                }`}
              >
                <Icon
                  name={verifyResult.success ? "check" : "minus"}
                  size={18}
                />
                <div>
                  <b>{verifyResult.message}</b>
                  {verifyResult.detail && <span>{verifyResult.detail}</span>}
                </div>
              </div>
            )}
          </form>
        </div>
      )}
      <BottomIsland
        portal="business"
        onLogout={onLogout}
        actions={[
          {
            label: "Billing / POS",
            description: "Create GST bills, accept payments, and award points",
            icon: "card",
            onClick: openBilling,
          },
          {
            label: "Website Control",
            description: "Build and publish your public storefront",
            icon: "grid",
            onClick: () => openSubscribedFeature("website", () => setShowWebsite(true)),
          },
          {
            label: "Accounts",
            description: "Track expenses, purchases, GST, cash, and profit",
            icon: "grid",
            onClick: openAccounts,
          },
          {
            label: "RFID Cards",
            description: "Activate, scan, and manage physical loyalty cards",
            icon: "nfc",
            onClick: () =>
              openSubscribedFeature("rfid", () => setShowRfid(true)),
          },
          {
            label: "Issue points by NFC",
            description: "Create a secure five-minute point issue",
            icon: "nfc",
            onClick: () =>
              openSubscribedFeature("nfc", () => setShowNfc(true)),
          },
          {
            label: "View QR code",
            description: "Show your unique customer join code",
            icon: "grid",
            onClick: () =>
              openSubscribedFeature("loyalty", () => setShowQr(true)),
          },
          {
            label: "Customer history",
            description: "Review issued and claimed points",
            icon: "grid",
            onClick: () =>
              openSubscribedFeature("loyalty", () => setShowHistory(true)),
          },
          {
            label: "Manage rewards",
            description: "Add or edit customer rewards",
            icon: "gift",
            onClick: () =>
              openSubscribedFeature("rewards", () => setShowRewards(true)),
          },
          {
            label: "Send notification",
            description: "Message opted-in loyalty members",
            icon: "bell",
            onClick: () =>
              openSubscribedFeature("broadcast", openBroadcast),
          },
          {
            label: "Bluetooth beacon notification",
            description: "Set up proximity notifications for nearby customers",
            icon: "bluetooth",
            onClick: () =>
              openSubscribedFeature("beacon", () =>
                setShowBeaconNotification(true),
              ),
          },
          {
            label: "Edit loyalty card",
            description: "Change your card name, color, and logo",
            icon: "card",
            onClick: () =>
              openSubscribedFeature("card", openCardEditor),
          },
          {
            label: "Add customer",
            description: "Connect a customer to your business",
            icon: "plus",
            onClick: () =>
              openSubscribedFeature("loyalty", () => setShowAdd(true)),
          },
          {
            label: "Verify claim code",
            description: "Confirm a customer reward in store",
            icon: "check",
            onClick: () =>
              openSubscribedFeature("loyalty", () => {
                setVerifyResult(null)
                setShowVerify(true)
              }),
          },
          {
            label: "Settings & support",
            description: "Call or email customer care",
            icon: "settings",
            onClick: () => setShowSettings(true),
          },
        ]}
      />
    </div>
  )
}

const walletSnowflakes = Array.from({ length: 36 }, (_, index) => {
  const duration = 16 + (index * 7) % 13
  return {
    id: index,
    left: `${2 + (index * 37) % 96}%`,
    size: 2 + (index * 3) % 5,
    duration: `${duration}s`,
    delay: `${-duration * (((index * 29) % 97) / 97)}s`,
    drift: `${(index % 2 === 0 ? 1 : -1) * (14 + (index * 11) % 29)}px`,
  }
})

function WalletSnowfall() {
  return (
    <div aria-hidden="true" className="pointer-events-none fixed inset-0 z-20 overflow-hidden [container-type:size] motion-reduce:hidden">
      {walletSnowflakes.map(({ id, left, size, duration, delay, drift }) => (
        <span key={id}
          className={`absolute -top-2 rounded-full bg-white/85 shadow-[0_0_0_1px_#7953a24d] animate-[wallet-snowfall_linear_infinite] ${id >= 22 ? "hidden sm:block" : ""}`}
          style={{ left, width: size, height: size, animationDuration: duration, animationDelay: delay, ...{ "--wallet-snow-drift": drift } }}
        />
      ))}
    </div>
  )
}

function CustomerDashboard({
  onLogout,
  onNotifications,
  unreadCount,
  notificationBusinessId,
  businesses,
  setBusinesses,
  directory,
  claims,
  setClaims,
  setActivities,
  profile,
}: {
  onLogout: () => void
  onNotifications: () => void
  unreadCount: number
  notificationBusinessId: number | null
  businesses: Business[]
  setBusinesses: React.Dispatch<React.SetStateAction<Business[]>>
  directory: Business[]
  claims: Claim[]
  setClaims: React.Dispatch<React.SetStateAction<Claim[]>>
  setActivities: React.Dispatch<React.SetStateAction<Activity[]>>
  profile?: Profile
}) {
  const safeProfile: Profile =
    profile && typeof profile.name === "string"
      ? profile
      : { name: "Perklyn member", phone: "Phone not set", isNew: false }
  const [selected, setSelected] = useState<Business | null>(null)
  const [claimMessage, setClaimMessage] = useState("")
  const [showScanner, setShowScanner] = useState(false)
  const [showSettings, setShowSettings] = useState(false)
  const [scanNotice, setScanNotice] = useState("")
  const [claimingRewardId, setClaimingRewardId] = useState<number | null>(null)
  const [deliveryReward, setDeliveryReward] = useState<{ businessId: number; reward: Reward } | null>(null)
  const [deliveryHistory, setDeliveryHistory] = useState<{ businessId: number; requests: DeliverySummary[] }>({ businessId: 0, requests: [] })
  const [deliveryHistoryError, setDeliveryHistoryError] = useState(false)
  const historyBusinessId = selected?.id
  useEffect(() => {
    setDeliveryHistoryError(false)
    if (!historyBusinessId) return
    const controller = new AbortController()
    let refreshing = false
    const refresh = () => {
      if (refreshing || controller.signal.aborted) return
      refreshing = true
      apiRequest<{ requests: DeliverySummary[] }>(`/reward-delivery/history/${historyBusinessId}`, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
      })
      .then(({ requests }) => {
        if (controller.signal.aborted) return
        setDeliveryHistoryError(false)
        setDeliveryHistory((current) => ({
          businessId: historyBusinessId,
          requests: current.businessId === historyBusinessId
            ? [...requests, ...current.requests.filter((item) => !requests.some((row) => row.id === item.id))].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
            : requests,
        }))
      })
      .catch(() => { if (!controller.signal.aborted) setDeliveryHistoryError(true) })
      .finally(() => { refreshing = false })
    }
    refresh()
    const timer = window.setInterval(refresh, 15_000)
    window.addEventListener("focus", refresh)
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener("focus", refresh)
    }
  }, [historyBusinessId])
  const deliveryClaims = deliveryHistory.businessId === historyBusinessId ? deliveryHistory.requests : []
  const completeDelivery = (businessId: number, receipt: DeliveryReceipt) => {
    const row: DeliverySummary = { id: receipt.id, reward_title: receipt.title, points: receipt.points, created_at: receipt.createdAt, status: "pending", resolved_at: null }
    setDeliveryHistory((current) => ({
      businessId, requests: [current.requests.find((item) => item.id === row.id && item.resolved_at) ?? row,
        ...(current.businessId === businessId ? current.requests.filter((item) => item.id !== row.id) : [])],
    }))
    if (receipt.balance !== null) {
      const balance = receipt.balance
      setBusinesses((current) => current.map((business) => business.id === businessId ? { ...business, points: balance } : business))
      setSelected((business) => business?.id === businessId ? { ...business, points: balance } : business)
    }
    setDeliveryReward(null)
    setClaimMessage(`Delivery requested for ${receipt.title}. ${receipt.points.toLocaleString()} points were deducted.`)
  }
  const total = useMemo(
    () => businesses.reduce((sum, item) => sum + item.points, 0),
    [businesses],
  )
  const businessClaims = selected
    ? claims.filter((claim) => claim.businessId === selected.id)
    : []
  const businessTransactions = selected?.transactions ?? []
  useEffect(() => {
    if (!notificationBusinessId) return
    const business = businesses.find(
      (item) => item.id === notificationBusinessId,
    )
    if (business) setSelected(business)
  }, [businesses, notificationBusinessId])
  useEffect(() => {
    if (!selected) return
    const refreshed = businesses.find((business) => business.id === selected.id)
    if (refreshed && refreshed !== selected) setSelected(refreshed)
  }, [businesses, selected])
  const claimReward = async (reward: Reward) => {
    if (!selected || selected.points < reward.points) return
    const businessId = selected.id
    setClaimingRewardId(reward.id)
    try {
      const capabilities = await apiRequest<{ verificationCodes: true; discountCoupons?: boolean }>("/claim-capabilities")
      if (reward.coupon && !capabilities.discountCoupons)
        throw new Error("Coupon checkout is not available yet. No points were deducted.")
      const result = await apiRequest<{
        balance: number
        claimCode: string
        expiresAt: string
        coupon?: RewardCoupon | null
      }>("/claim-reward", {
        method: "POST",
        body: JSON.stringify({
          businessId,
          rewardId: reward.id,
          title: reward.title,
          points: reward.points,
        }),
      })
      setClaims((items) => [
        {
          id: Date.now() + Math.random(),
          businessId,
          rewardId: reward.id,
          title: reward.title,
          points: reward.points,
          claimedAt: new Intl.DateTimeFormat("en", {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(new Date()),
          claimCode: result.claimCode,
          expiresAt: result.expiresAt,
          coupon: result.coupon,
        },
        ...items,
      ])
      setActivities((items) => [
        {
          id: Date.now() + Math.random(),
          businessId,
          customerName: safeProfile.name,
          phone: safeProfile.phone,
          type: "claimed",
          points: reward.points,
          description: `Claimed: ${reward.title}`,
          occurredAt: new Intl.DateTimeFormat("en", {
            dateStyle: "medium",
            timeStyle: "short",
          }).format(new Date()),
        },
        ...items,
      ])
      setBusinesses((items) =>
        items.map((business) =>
          business.id === businessId
            ? { ...business, points: result.balance }
            : business,
        ),
      )
      setSelected((business) =>
        business ? { ...business, points: result.balance } : business,
      )
      setClaimMessage(
        `${reward.title} is ready. Show code ${result.claimCode} ${result.coupon ? "at checkout" : "to staff in store"} within 24 hours. ${reward.points} points were deducted.`,
      )
    } catch (error) {
      setClaimMessage(
        error instanceof Error ? error.message : "Unable to claim this reward.",
      )
    } finally {
      setClaimingRewardId(null)
    }
  }
  const joinBusiness = async (value: string) => {
    const id = Number(value.match(/LH-BIZ-(\d+)/i)?.[1])
    let business = directory.find((item) => item.id === id)
    if (!business && id) {
      try {
        const result = await apiRequest<{ business: Business }>(
          `/business/${id}`,
        )
        business = result.business
      } catch {
        setScanNotice("This QR code does not match an active Perklyn business.")
        return
      }
    }
    if (!business)
      return setScanNotice(
        "This QR code does not match an active Perklyn business.",
      )
    if (businesses.some((item) => item.id === business.id)) {
      setScanNotice(`You are already connected to ${business.name}.`)
      setShowScanner(false)
      return
    }
    try {
      const result = await apiRequest<{
        business: Business
        membership: { points: number; reward: string }
      }>("/join-business", {
        method: "POST",
        body: JSON.stringify({ businessId: business.id }),
      })
      setBusinesses((items) => [
        ...items,
        {
          ...result.business,
          color: normalizeCardColor(result.business.color),
          points: result.membership.points,
          reward: result.membership.reward,
          progress: 0,
        },
      ])
      setScanNotice(
        `You joined ${business.name}. Your new loyalty balance starts at ${result.membership.points} points.`,
      )
      setShowScanner(false)
    } catch (error) {
      setScanNotice(
        error instanceof Error
          ? error.message
          : "Unable to join this business.",
      )
    }
  }
  const [snowEnabled, setSnowEnabled] = useState(true)
  return (
    <div className="app-dashboard min-h-screen bg-[#f8f3ff]">
      {snowEnabled && <WalletSnowfall />}
      <DashboardHeader
        title="My loyalty wallet"
        subtitle="Customer portal"
        onLogout={onLogout}
        onSettings={() => setShowSettings(true)}
        onNotifications={onNotifications}
        unreadCount={unreadCount}
        customer
        floating
      />
      <main className="dashboard-main">
        <section className="wallet-hero">
          <div className="relative z-10 max-w-[35rem]">
            <div className="flex flex-wrap items-center gap-x-4">
              <div className="eyebrow text-[#ffaddb]">Your reward wallet</div>
              <button type="button" aria-pressed={snowEnabled}
                onClick={() => setSnowEnabled((enabled) => !enabled)}
                className="inline-flex min-h-11 items-center gap-2 rounded-lg px-2 text-sm font-semibold text-white hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white motion-reduce:hidden">
                <span aria-hidden="true">❄</span> Snow
              </button>
            </div>
            <div className="mt-4 text-[clamp(2.3rem,4vw,3.8rem)] font-extrabold leading-none tracking-[-0.055em]">
              Welcome, {safeProfile.name.split(" ")[0]}.
            </div>
            <p className="mt-5 text-[#d9c5e7]">
              {safeProfile.isNew
                ? "Your new wallet is ready for its first business connection."
                : "Your favorite places are all connected to this number."}
            </p>
            <div className="mt-6 flex items-center gap-3 text-sm font-bold">
              <span className="rounded-full bg-white/10 px-4 py-2">
                {safeProfile.phone}
              </span>
              <span className="rounded-full bg-[#ff59aa] px-4 py-2 text-[#3d1769]">
                {total.toLocaleString()} points
              </span>
            </div>
          </div>
          <img src="/perklyn-logo.svg" alt="" className="wallet-hero-logo" />
        </section>
        <div className="mt-12 flex flex-col items-start justify-between gap-4 sm:flex-row sm:items-end">
          <div>
            <div className="page-kicker">Connected businesses</div>
            <div className="page-title">Your loyalty cards</div>
          </div>
          <div className="flex items-center gap-3">
            <span className="hidden text-sm text-[#85778d] sm:block">
              {businesses.length} active memberships
            </span>
            <Button
              onClick={() => {
                setScanNotice("")
                setShowScanner(true)
              }}
            >
              <Icon name="grid" size={18} />
              Scan business QR
            </Button>
          </div>
        </div>
        {scanNotice && (
          <div className="scan-notice">
            <Icon name="check" size={17} />
            {scanNotice}
          </div>
        )}
        <section className="business-grid">
          {businesses.map((business) => (
            <button
              key={business.id}
              onClick={() => {
                setSelected(business)
                setClaimMessage("")
              }}
              className="business-tile"
            >
              <div className={`mini-card bg-gradient-to-br ${business.color}`}>
                <div className="flex items-start justify-between">
                  <div className="mini-logo">
                    <img src={business.logo} alt="" />
                  </div>
                  <span className="text-xs font-extrabold tracking-[-.02em] text-[#ff4fa3]">
                    Perklyn
                  </span>
                </div>
                <div>
                  <div className="text-lg font-extrabold text-white">
                    {business.name}
                  </div>
                  <div className="mt-1 text-xs text-white/60">
                    {business.category}
                  </div>
                </div>
              </div>
              <div className="p-5 text-left">
                <div className="flex items-end justify-between">
                  <div>
                    <div className="text-xs font-bold uppercase tracking-[.12em] text-[#96899f]">
                      Balance
                    </div>
                    <div className="mt-1 text-2xl font-extrabold text-[#3b1765]">
                      {business.points.toLocaleString()}{" "}
                      <small className="text-sm">pts</small>
                    </div>
                  </div>
                  <i className="round-arrow">
                    <Icon name="arrow" size={17} />
                  </i>
                </div>
                <div className="mt-4 h-1.5 overflow-hidden rounded-full bg-[#ebdff4]">
                  <div
                    className="h-full rounded-full bg-[#d83cff]"
                    style={{ width: `${business.progress}%` }}
                  />
                </div>
                <div className="mt-2 text-xs text-[#84758b]">
                  {business.reward}
                </div>
              </div>
            </button>
          ))}
        </section>
        {businesses.length === 0 && (
          <section className="empty-wallet">
            <i>
              <Icon name="card" size={25} />
            </i>
            <div className="text-lg font-extrabold text-[#52247f]">
              No businesses connected yet
            </div>
            <p>
              Give your phone number to a participating business. Their loyalty
              card and your first points will appear here.
            </p>
          </section>
        )}
        <section className="secure-note">
          <i>
            <Icon name="check" />
          </i>
          <div>
            <b>Your points are safe and separate</b>
            <p>
              Each business manages its own balance, so points can never be
              mixed up between your loyalty cards.
            </p>
          </div>
        </section>
      </main>

      {selected && (
        <div
          className="card-modal-backdrop"
          onMouseDown={() => setSelected(null)}
        >
          <div
            className="card-modal reward-wallet-modal"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button className="close-card" onClick={() => setSelected(null)}>
              ×
            </button>
            <div className={`loyalty-card bg-gradient-to-br ${selected.color}`}>
              <div className="card-glow" />
              <div className="relative z-10 flex h-full flex-col justify-between">
                <div className="flex items-start justify-between">
                  <div className="loyalty-logo">
                    <img src={selected.logo} alt="" />
                  </div>
                  <div className="text-right">
                    <div className="text-[.58rem] font-bold uppercase tracking-[.18em] text-white/50">
                      Business
                    </div>
                    <div className="mt-1 text-base font-extrabold uppercase tracking-[.04em] text-white">
                      {selected.name}
                    </div>
                  </div>
                </div>
                <div>
                  <div className="text-[.58rem] font-bold uppercase tracking-[.18em] text-white/50">
                    RFID card number
                  </div>
                  <div className="mt-2 font-mono text-[clamp(1.2rem,5vw,1.75rem)] font-medium tracking-[.12em] text-white">
                    {selected.rfidCardNumber ?? "XXXX XXXX XXXX XXXX"}
                  </div>
                </div>
                <div className="grid grid-cols-[1.4fr_1fr_auto] gap-4">
                  <div>
                    <div className="card-label">Customer name</div>
                    <div className="card-value">
                      {safeProfile.name.toUpperCase()}
                    </div>
                  </div>
                  <div>
                    <div className="card-label">Customer number</div>
                    <div className="card-value">{safeProfile.phone}</div>
                  </div>
                  <div className="text-right">
                    <div className="card-label">Points</div>
                    <div className="mt-1 text-lg font-extrabold leading-none text-[#ead58d]">
                      {selected.points.toLocaleString()}
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div className="store-claim-note">
              <Icon name="building" size={19} />
              <div>
                <b>Claim rewards only at the store</b>
                <span>
                  Visit {selected.name} and show the claimed reward screen to a
                  staff member. Online redemption is not available.
                </span>
              </div>
            </div>
            {claimMessage && (
              <div className="claim-success" role="status">
                <Icon name="check" size={18} />
                {claimMessage}
              </div>
            )}
            {claimMessage.includes("Show code") && businessClaims[0]?.claimCode && (
              <div className="claim-code-card">
                <span>STORE VERIFICATION CODE</span>
                <strong>{businessClaims[0].claimCode}</strong>
                <small>
                  Show this code in store within 24 hours. It can only be
                  verified once.
                </small>
              </div>
            )}
            <div className="rewards-section">
              <div className="flex items-end justify-between">
                <div>
                  <div className="page-kicker">Available for you</div>
                  <div className="mt-1 text-lg font-extrabold text-[#45206f]">
                    Issued rewards
                  </div>
                </div>
                <span className="text-xs font-bold text-[#84758b]">
                  {selected.points} points available
                </span>
              </div>
              <div className="customer-reward-list">
                {(selected.rewards ?? []).map((reward) => {
                  const locked = selected.points < reward.points
                  return (
                    <div className="customer-reward" key={reward.id}>
                      <RewardThumbnail key={reward.logo ?? ""} logo={reward.logo} title={reward.title} expandable />
                      <div>
                        <b>{reward.title}</b>
                        <p>{reward.description}</p>
                        {reward.coupon && <p>{reward.coupon.type === "percent" ? `${reward.coupon.value / 100}% off` : `₹${reward.coupon.value / 100} off`} at checkout</p>}
                        <small>{reward.points} points</small>
                      </div>
                      <div className="col-span-full flex flex-wrap justify-end gap-2 md:col-auto">
                        <button type="button" className="!min-h-11 !text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#126047]"
                          disabled={locked || claimingRewardId !== null} onClick={() => claimReward(reward)}>
                          {locked ? "More points needed" : claimingRewardId === reward.id ? <InlineLoading label="Creating code" /> : "Claim at store"}
                        </button>
                        {!reward.coupon && reward.deliveryEnabled === true && <button type="button"
                          className="!min-h-11 !text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#126047]"
                          disabled={locked || claimingRewardId !== null}
                          onClick={() => { setClaimMessage(""); setDeliveryReward({ businessId: selected.id, reward }) }}>
                          Reward Delivery
                        </button>}
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
            <div className="claim-history">
              <div className="text-sm font-extrabold text-[#45206f]">
                Claim history
              </div>
              {deliveryHistoryError && <p role="status" className="my-2 text-sm text-[#654572]">Delivery history is unavailable right now.</p>}
              {deliveryClaims.map((claim) => (
                <div className="history-row" key={claim.id}>
                  <i><Icon name="gift" size={14} /></i>
                  <div className="min-w-0 [overflow-wrap:anywhere]">
                    <b>{claim.reward_title}</b>
                    <span className="block text-sm text-[#594369]">
                      {!claim.status || claim.status === "pending" ? "Delivery requested" : deliveryStatusLabel(claim.status)}
                      {" · "}{formatActivityTime(claim.resolved_at ?? claim.created_at)}
                    </span>
                  </div>
                  <span>{claim.points} pts</span>
                </div>
              ))}
              {businessClaims.length === 0 && deliveryClaims.length === 0 && !deliveryHistoryError ? (
                <p className="empty-history">
                  No rewards claimed from this business yet.
                </p>
              ) : (
                businessClaims.map((claim) => (
                  <div className="history-row" key={claim.id}>
                    <i>
                      <Icon name="check" size={14} />
                    </i>
                    <div>
                      <b>{claim.title}</b>
                      <small>
                        {claim.claimedAt}
                        {claim.claimCode ? ` · Code ${claim.claimCode}` : ""}
                      </small>
                    </div>
                    <span>{claim.points} pts</span>
                  </div>
                ))
              )}
            </div>
            {businessTransactions.length > 0 && (
              <div className="claim-history">
                <div className="text-sm font-extrabold text-[#45206f]">
                  Points activity
                </div>
                {businessTransactions.slice(0, 12).map((transaction) => (
                  <div className="history-row" key={transaction.id}>
                    <i>
                      <Icon
                        name={transaction.type === "claimed" ? "gift" : "nfc"}
                        size={14}
                      />
                    </i>
                    <div>
                      <b>
                        {transaction.type === "claimed"
                          ? transaction.description.replace(
                              /^RFID reward redeemed:\s*/i,
                              "Reward redeemed: ",
                            )
                          : "Points added by loyalty card"}
                      </b>
                      <small>
                        {new Intl.DateTimeFormat("en", {
                          dateStyle: "medium",
                          timeStyle: "short",
                        }).format(new Date(transaction.occurredAt))}
                      </small>
                    </div>
                    <span>
                      {transaction.type === "claimed" ? "−" : "+"}
                      {transaction.points} pts
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      {deliveryReward && (
        <RewardDeliveryForm businessId={deliveryReward.businessId} reward={deliveryReward.reward}
          name={safeProfile.name} phone={safeProfile.phone} onClose={() => setDeliveryReward(null)}
          onComplete={(receipt) => completeDelivery(deliveryReward.businessId, receipt)} />
      )}
      {showScanner && (
        <QrScannerModal
          onClose={() => setShowScanner(false)}
          onScan={joinBusiness}
        />
      )}
      {showSettings && (
        <SettingsDialog onClose={() => setShowSettings(false)} />
      )}
      <BottomIsland
        portal="customer"
        onLogout={onLogout}
        actions={[
          {
            label: "Scan business QR",
            description: "Join a new business with your camera",
            icon: "grid",
            onClick: () => {
              setScanNotice("")
              setShowScanner(true)
            },
          },
          {
            label: "My loyalty cards",
            description: "View connected businesses and points",
            icon: "card",
            onClick: () => window.scrollTo({ top: 360, behavior: "smooth" }),
          },
          {
            label: "Settings & support",
            description: "Call or email customer care",
            icon: "settings",
            onClick: () => setShowSettings(true),
          },
        ]}
      />
    </div>
  )
}

function PasswordReset({ onComplete }: { onComplete: () => void }) {
  const [password, setPassword] = useState("")
  const [confirmation, setConfirmation] = useState("")
  const [message, setMessage] = useState("")
  const [submitting, setSubmitting] = useState(false)

  const updatePassword = async (event: FormEvent) => {
    event.preventDefault()
    setMessage("")
    if (password !== confirmation) {
      setMessage("The passwords do not match.")
      return
    }
    setSubmitting(true)
    const { error } = await supabase.auth.updateUser({ password })
    setSubmitting(false)
    if (error) {
      setMessage(error.message)
      return
    }
    await supabase.auth.signOut()
    window.history.replaceState({}, document.title, window.location.pathname)
    onComplete()
  }

  return (
    <main className="signin-shell">
      <section className="signin-story">
        <div className="absolute inset-0 opacity-15 bg-[radial-gradient(circle_at_70%_20%,#ff70b9_0,transparent_34%),radial-gradient(circle_at_15%_80%,#4f8d78_0,transparent_38%)]" />
        <div className="relative z-10 flex h-full flex-col justify-between">
          <Brand light />
          <div className="max-w-[34rem] py-16 text-[clamp(2.8rem,5.7vw,5.5rem)] font-extrabold leading-[.95] tracking-[-0.06em] text-white">
            A fresh start.
          </div>
          <div />
        </div>
      </section>
      <section className="signin-form-panel">
        <div className="w-full max-w-[31rem]">
          <div className="mb-10 lg:hidden">
            <Brand />
          </div>
          <div className="text-3xl font-extrabold tracking-[-0.04em] text-[#3b1765]">
            Choose a new password
          </div>
          <p className="mt-3 text-[#7c6f84]">
            Use at least 10 characters to keep your Perklyn account secure.
          </p>
          <form onSubmit={updatePassword} className="mt-8 space-y-5">
            <label className="field-label">
              New password
              <input
                required
                minLength={10}
                className="field"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            <label className="field-label">
              Confirm new password
              <input
                required
                minLength={10}
                className="field"
                type="password"
                autoComplete="new-password"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
              />
            </label>
            {message && (
              <div
                className="rounded-xl bg-[#fff1ed] p-4 text-sm font-semibold text-[#9c3d2b]"
                role="alert"
              >
                {message}
              </div>
            )}
            <Button
              disabled={submitting}
              type="submit"
              className="w-full justify-center py-4"
            >
              {submitting ? <InlineLoading label="Updating password" /> : "Update password"}{" "}
              {!submitting && <Icon name="arrow" size={18} />}
            </Button>
          </form>
        </div>
      </section>
    </main>
  )
}

function PerklynApp({ onWorkerSession }: { onWorkerSession: (token: string) => void }) {
  const [showNfcClaim, setShowNfcClaim] = useState(() =>
    Boolean(captureNfcToken()),
  )
  const [portal, setPortal] = useState<Portal>("signin")
  const [businessList, setBusinessList] = useState<Business[]>([])
  const [businessDirectory, setBusinessDirectory] = useState<Business[]>([])
  const [claims, setClaims] = useState<Claim[]>([])
  const [activities, setActivities] = useState<Activity[]>([])
  const [customers, setCustomers] = useState<Customer[]>([])
  const [profile, setProfile] = useState<Profile>({
    name: "Perklyn member",
    phone: "",
    isNew: false,
  })
  const [activeRole, setActiveRole] = useState<Role | null>(null)
  const [backendReady, setBackendReady] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saveSyncError, setSaveSyncError] = useState(false)
  const [saveAttempt, setSaveAttempt] = useState(0)
  const startLoading = useLoading()
  const foreground = useForegroundOperation()
  const [passwordRecovery, setPasswordRecovery] = useState(
    () =>
      window.location.hash.includes("type=recovery") ||
      window.location.search.includes("type=recovery"),
  )
  useScreenLoading(loading && !passwordRecovery, "Opening Perklyn", 0, !passwordRecovery && backendReady)
  const [notifications, setNotifications] = useState<PerklynNotification[]>([])
  const [notificationPreferences, setNotificationPreferences] =
    useState<NotificationPreferences | null>(null)
  const [unreadCount, setUnreadCount] = useState(0)
  const [showNotifications, setShowNotifications] = useState(false)
  const [notificationBusy, setNotificationBusy] = useState(false)
  const [notificationMessage, setNotificationMessage] = useState("")
  const [notificationPermission, setNotificationPermission] = useState(() =>
    getNotificationPermission(),
  )
  const [showNotificationPrompt, setShowNotificationPrompt] = useState(false)
  const [notificationBusinessId, setNotificationBusinessId] =
    useState<number | null>(null)

  useEffect(() => {
    if (activeRole === "business") {
      document.documentElement.dataset.portalTheme = "business"
    } else {
      delete document.documentElement.dataset.portalTheme
    }
    return () => {
      delete document.documentElement.dataset.portalTheme
    }
  }, [activeRole])

  const loadNotifications = async () => {
    const result = await apiRequest<{
      notifications: PerklynNotification[]
      unreadCount: number
    }>("/notifications?limit=30")
    setNotifications(result.notifications)
    setUnreadCount(result.unreadCount)
    return result.notifications
  }

  const enableNotifications = async () => {
    setNotificationBusy(true)
    setNotificationMessage("")
    try {
      await subscribeCurrentDevice()
      const result = await apiRequest<{ preferences: NotificationPreferences }>(
        "/notification-preferences",
      )
      setNotificationPreferences({ ...result.preferences, pushEnabled: true })
      setNotificationPermission(getNotificationPermission())
      setShowNotificationPrompt(false)
      setNotificationMessage("Notifications are enabled on this device.")
    } catch (error) {
      setNotificationPermission(getNotificationPermission())
      setNotificationMessage(
        error instanceof Error
          ? error.message
          : "Unable to enable notifications.",
      )
    } finally {
      setNotificationBusy(false)
    }
  }

  const disableNotifications = async () => {
    setNotificationBusy(true)
    setNotificationMessage("")
    try {
      await unsubscribeCurrentDevice()
      setNotificationPreferences((current) =>
        current ? { ...current, pushEnabled: false } : current,
      )
      setNotificationMessage("Notifications are turned off on this device.")
    } catch (error) {
      setNotificationMessage(
        error instanceof Error
          ? error.message
          : "Unable to turn off notifications.",
      )
    } finally {
      setNotificationBusy(false)
    }
  }

  const updateNotificationPreference = async (
    field: keyof NotificationPreferences,
    value: boolean,
  ) => {
    if (!notificationPreferences) return
    const next = { ...notificationPreferences, [field]: value }
    setNotificationPreferences(next)
    try {
      const result = await apiRequest<{ preferences: NotificationPreferences }>(
        "/notification-preferences",
        {
          method: "PUT",
          body: JSON.stringify({ [field]: value }),
        },
      )
      setNotificationPreferences(result.preferences)
    } catch (error) {
      setNotificationPreferences(notificationPreferences)
      setNotificationMessage(
        error instanceof Error
          ? error.message
          : "Unable to save notification settings.",
      )
    }
  }

  const openNotification = async (notification: PerklynNotification) => {
    if (!notification.readAt) {
      setNotifications((items) =>
        items.map((item) =>
          item.id === notification.id
            ? { ...item, readAt: new Date().toISOString() }
            : item,
        ),
      )
      setUnreadCount((count) => Math.max(0, count - 1))
      apiRequest(`/notifications/${notification.id}/read`, {
        method: "POST",
      }).catch(() => loadNotifications())
    }
    if (notification.businessId)
      setNotificationBusinessId(notification.businessId)
    setShowNotifications(false)
    window.history.replaceState({}, document.title, window.location.pathname)
  }

  const readAllNotifications = async () => {
    const readAt = new Date().toISOString()
    setNotifications((items) =>
      items.map((item) => ({ ...item, readAt: item.readAt ?? readAt })),
    )
    setUnreadCount(0)
    try {
      await apiRequest("/notifications/read-all", { method: "POST" })
    } catch {
      await loadNotifications()
    }
  }

  const prepareAccount = async (expectedRole?: Role, signal?: AbortSignal) => {
    const readSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000)
    const result = await apiRequest<{
      profile: {
        role: Role
        name: string
        phone: string
        businessName?: string
      }
      state: {
        businesses?: Business[]
        claims?: Claim[]
        activities?: Activity[]
        customers?: Customer[]
      } | null
    }>("/me", { signal: readSignal })
    const role = result.profile.role
    if (expectedRole && role !== expectedRole) throw new Error(`This phone number belongs to a ${role} account.`)
    let connectedBusinesses = result.state?.businesses ?? []
    if (role === "customer") {
      const pending = await apiRequest<{ memberships: ServerMembership[] }>(
        "/pending-memberships", { signal: readSignal },
      )
      connectedBusinesses = mergeMembershipBusinesses(
        connectedBusinesses,
        pending.memberships,
      )
    }
    if (role === "business" && connectedBusinesses.length === 0) {
      connectedBusinesses = [
        {
          id: Date.now(),
          name: result.profile.businessName || "My Business",
          category: "New loyalty program",
          points: 0,
          color: cardColors[0].value,
          accent: "#e8c765",
          logo: "/perklyn-logo.svg",
          reward: "Create your first reward",
          rewards: [],
          progress: 0,
        },
      ]
    }
    connectedBusinesses = connectedBusinesses.map((business) => ({
      ...business,
      color: normalizeCardColor(business.color),
    }))
    return () => {
      setActiveRole(role)
      setProfile({ name: result.profile.name, phone: result.profile.phone, isNew: !result.state })
      setBusinessList(connectedBusinesses)
      setBusinessDirectory((directory) => [
        ...directory,
        ...connectedBusinesses.filter((item) => !directory.some((listed) => listed.id === item.id)),
      ])
      setClaims(result.state?.claims ?? [])
      setActivities(result.state?.activities ?? [])
      setCustomers(result.state?.customers ?? [])
      setPortal(role)
      setBackendReady(true)
    }
  }

  useEffect(() => {
    const controller = new AbortController()
    const { data: listener } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY") {
        setPasswordRecovery(true)
        setLoading(false)
      }
    })
    supabase.auth.getSession().then(async ({ data }) => {
      const isRecoveryLink =
        window.location.hash.includes("type=recovery") ||
        window.location.search.includes("type=recovery")
      if (data.session && !isRecoveryLink) {
        try {
          const commit = await prepareAccount(undefined, controller.signal)
          if (!controller.signal.aborted) commit()
        } catch (error) {
          if (!controller.signal.aborted) {
            console.error("Unable to restore Perklyn session", error)
            await supabase.auth.signOut()
          }
        }
      }
      if (!controller.signal.aborted) setLoading(false)
    })
    return () => { controller.abort(); listener.subscription.unsubscribe() }
  }, [])

  useEffect(() => {
    setBusinessDirectory((directory) =>
      directory.map(
        (listed) =>
          businessList.find((item) => item.id === listed.id) ?? listed,
      ),
    )
  }, [businessList])

  useEffect(() => {
    if (portal !== "signin" && getNfcToken()) setShowNfcClaim(true)
  }, [portal])

  useEffect(() => {
    if (!backendReady || portal === "signin") return
    let finish: ReturnType<typeof startLoading> | undefined
    let active = true
    const timer = window.setTimeout(() => {
      finish = startLoading("sync", "Saving changes")
      apiRequest("/state", {
        method: "PUT",
        body: JSON.stringify({
          businesses: businessList,
          claims,
          activities,
          customers,
        }),
      }).then(() => {
        if (!active) return
        finish?.("success")
        setSaveSyncError(false)
      }, (error) => {
        if (!active) return
        finish?.("failure")
        setSaveSyncError(true)
        console.error("Unable to save Perklyn data", error)
      })
    }, 500)
    return () => { active = false; window.clearTimeout(timer); finish?.("cancelled") }
  }, [activities, backendReady, businessList, claims, customers, portal, saveAttempt, startLoading])

  useEffect(() => {
    if (!backendReady || !activeRole) return
    let cancelled = false
    const initializeNotifications = async () => {
      try {
        const [preferences, inbox, subscribed] = await Promise.all([
          apiRequest<{ preferences: NotificationPreferences }>(
            "/notification-preferences",
          ),
          apiRequest<{
            notifications: PerklynNotification[]
            unreadCount: number
          }>("/notifications?limit=30"),
          currentDeviceIsSubscribed(),
        ])
        if (cancelled) return
        setNotificationPreferences({
          ...preferences.preferences,
          pushEnabled: subscribed,
        })
        setNotifications(inbox.notifications)
        setUnreadCount(inbox.unreadCount)
        setNotificationPermission(getNotificationPermission())
        const dismissedAt = Number(
          localStorage.getItem("perklyn-notification-prompt-dismissed") ?? 0,
        )
        if (
          isPushSupported() &&
          getNotificationPermission() === "default" &&
          Date.now() - dismissedAt > 7 * 24 * 60 * 60 * 1000
        )
          setShowNotificationPrompt(true)
        const notificationId = new URLSearchParams(window.location.search).get(
          "notification",
        )
        const linked = notificationId
          ? inbox.notifications.find((item) => item.id === notificationId)
          : null
        if (linked) {
          setShowNotifications(true)
          if (linked.businessId) setNotificationBusinessId(linked.businessId)
          if (!linked.readAt) {
            apiRequest(`/notifications/${linked.id}/read`, {
              method: "POST",
            }).catch(() => undefined)
            setNotifications((items) =>
              items.map((item) =>
                item.id === linked.id
                  ? { ...item, readAt: new Date().toISOString() }
                  : item,
              ),
            )
            setUnreadCount((count) => Math.max(0, count - 1))
          }
        }
      } catch (error) {
        if (!cancelled)
          console.error("Unable to initialize notifications", error)
      }
    }
    initializeNotifications()
    let notifyPending = false
    let finishRefresh: ReturnType<typeof startLoading> | undefined
    const refresh = async () => {
      if (notifyPending || cancelled) return
      notifyPending = true
      finishRefresh = startLoading("sync", "Syncing notifications")
      try {
        const { notifications: next, unreadCount: unread } = await apiRequest<{ notifications: PerklynNotification[]; unreadCount: number }>(
          "/notifications?limit=30", { signal: AbortSignal.timeout(20_000) },
        )
        if (cancelled) return
        setNotifications(next)
        setUnreadCount(unread)
        finishRefresh("success")
      } catch {
        finishRefresh("failure")
      } finally {
        notifyPending = false
        finishRefresh = undefined
      }
    }
    const timer = window.setInterval(refresh, 20_000)
    window.addEventListener("focus", refresh)
    return () => {
      cancelled = true
      finishRefresh?.("cancelled")
      window.clearInterval(timer)
      window.removeEventListener("focus", refresh)
    }
  }, [activeRole, backendReady, startLoading])

  useEffect(() => {
    if (!backendReady || activeRole !== "customer") return
    const controller = new AbortController()
    let finish: ReturnType<typeof startLoading> | undefined
    const syncMemberships = async () => {
      if (finish || controller.signal.aborted) return
      finish = startLoading("sync", "Syncing wallet")
      try {
        const pending = await apiRequest<{ memberships: ServerMembership[] }>(
          "/pending-memberships", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) },
        )
        if (controller.signal.aborted) return
        setBusinessList((current) =>
          mergeMembershipBusinesses(current, pending.memberships),
        )
        finish("success")
      } catch (error) {
        finish("failure")
        if (!controller.signal.aborted) console.error("Unable to refresh customer balances", error)
      } finally {
        finish = undefined
      }
    }
    const onFocus = () => syncMemberships()
    const timer = window.setInterval(syncMemberships, 5000)
    window.addEventListener("focus", onFocus)
    syncMemberships()
    return () => {
      controller.abort()
      finish?.("cancelled")
      window.clearInterval(timer)
      window.removeEventListener("focus", onFocus)
    }
  }, [activeRole, backendReady, startLoading])

  useEffect(() => {
    if (!backendReady || activeRole !== "business") return
    const controller = new AbortController()
    let finish: ReturnType<typeof startLoading> | undefined
    const syncBusinessActivity = async () => {
      if (finish || controller.signal.aborted) return
      finish = startLoading("sync", "Syncing business data")
      try {
        const result = await apiRequest<{
          state: {
            businesses?: Business[]
            customers?: Customer[]
            activities?: Activity[]
          } | null
        }>("/me", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) })
        if (controller.signal.aborted) return
        const nextBusinesses = result.state?.businesses ?? []
        const nextCustomers = result.state?.customers ?? []
        const nextActivities = result.state?.activities ?? []
        setBusinessList((current) =>
          current.map((business) => {
            const refreshed = nextBusinesses.find(
              (item) => item.id === business.id,
            )
            return refreshed
              ? {
                  ...business,
                  billingEnabled: refreshed.billingEnabled !== false,
                  accountsEnabled: refreshed.accountsEnabled !== false,
                  subscription: refreshed.subscription,
                  subscriptionRestricted: refreshed.subscriptionRestricted,
                }
              : business
          }),
        )
        setCustomers((current) =>
          JSON.stringify(current) === JSON.stringify(nextCustomers)
            ? current
            : nextCustomers,
        )
        setActivities((current) =>
          JSON.stringify(current) === JSON.stringify(nextActivities)
            ? current
            : nextActivities,
        )
        finish("success")
      } catch (error) {
        finish("failure")
        if (!controller.signal.aborted) console.error("Unable to refresh business activity", error)
      } finally {
        finish = undefined
      }
    }
    const onFocus = () => syncBusinessActivity()
    const timer = window.setInterval(syncBusinessActivity, 2000)
    window.addEventListener("focus", onFocus)
    syncBusinessActivity()
    return () => {
      controller.abort()
      finish?.("cancelled")
      window.clearInterval(timer)
      window.removeEventListener("focus", onFocus)
    }
  }, [activeRole, backendReady, startLoading])

  const registerPendingCustomer = (customer: Customer, businessId: number) => {
    const business = businessList.find((item) => item.id === businessId)
    if (!business) return
    apiRequest("/pending-membership", {
      method: "POST",
      body: JSON.stringify({ customer, business }),
    }).catch((error) =>
      console.error("Unable to save pending membership", error),
    )
  }

  const enterAccount = async (
    role: Role,
    creating: boolean,
    details: {
      name: string
      businessName: string
      phone: string
      email: string
      password: string
      authorizationCode: string
      emailChallengeId?: string
      emailCode?: string
    },
    afterSignup = false,
  ) => {
    const normalizedPhone = details.phone.replace(/\D/g, "")
    try {
      const success = await foreground.run(creating || afterSignup ? "Setting up your account" : "Signing in",
        creating || afterSignup ? 0 : SIGN_IN_MINIMUM_MS, async (signal) => {
      if (creating) {
        await apiRequest("/signup", {
          method: "POST",
          body: JSON.stringify({ role, ...details }),
          signal,
        })
      }
      const session = await apiRequest<{
        accessToken: string
        refreshToken: string
      }>("/login", {
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
        body: JSON.stringify({
          role,
          phone: normalizedPhone,
          password: details.password,
        }),
      })
      signal.throwIfAborted()
      const { error } = await supabase.auth.setSession({
        access_token: session.accessToken,
        refresh_token: session.refreshToken,
      })
      if (error) {
        throw new Error(error.message)
      }
      return prepareAccount(role, signal)
      }, (commit) => commit())
      return { ok: success }
    } catch (error) {
      await supabase.auth.signOut()
      setBackendReady(false)
      return {
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : "Unable to access this account.",
      }
    }
  }

  const logout = async () => {
    if (activeRole === "business" && businessList[0] && !businessList.some((business) => String(business.id) === readBusinessSignInHint()))
      rememberBusinessSignIn(businessList[0].id)
    await supabase.auth.signOut()
    setBackendReady(false)
    setSaveSyncError(false)
    setActiveRole(null)
    setBusinessList([])
    setBusinessDirectory([])
    setClaims([])
    setActivities([])
    setCustomers([])
    setNotifications([])
    setUnreadCount(0)
    setNotificationPreferences(null)
    setShowNotifications(false)
    setShowNotificationPrompt(false)
    setPortal("signin")
  }

  const completeNfcClaim = (
    result: Awaited<ReturnType<typeof claimNfcPoints>>,
  ) => {
    const claimedBusiness = result.business as unknown as Business
    setBusinessList((items) => {
      const next = {
        ...claimedBusiness,
        points: result.balance,
        progress: claimedBusiness.progress ?? 0,
      }
      return items.some((item) => item.id === claimedBusiness.id)
        ? items.map((item) =>
            item.id === claimedBusiness.id ? { ...item, ...next } : item,
          )
        : [...items, next]
    })
    setShowNfcClaim(false)
  }

  if (passwordRecovery)
    return (
      <PasswordReset
        onComplete={() => {
          setPasswordRecovery(false)
          setPortal("signin")
        }}
      />
    )
  if (loading) return null
  const dashboard =
    portal === "business" && activeRole === "business" ? (
      <BusinessDashboard
        businesses={businessList}
        setBusinesses={setBusinessList}
        customers={customers}
        setCustomers={setCustomers}
        activities={activities}
        setActivities={setActivities}
        profile={profile}
        onCustomerChanged={registerPendingCustomer}
        onLogout={logout}
        onNotifications={() => {
          setNotificationMessage("")
          setShowNotifications(true)
          loadNotifications().catch(() => undefined)
        }}
        unreadCount={unreadCount}
      />
    ) : portal === "customer" && activeRole === "customer" ? (
      <CustomerDashboard
        businesses={businessList}
        setBusinesses={setBusinessList}
        directory={businessDirectory}
        claims={claims}
        setClaims={setClaims}
        setActivities={setActivities}
        profile={profile}
        onLogout={logout}
        onNotifications={() => {
          setNotificationMessage("")
          setShowNotifications(true)
          loadNotifications().catch(() => undefined)
        }}
        unreadCount={unreadCount}
        notificationBusinessId={notificationBusinessId}
      />
    ) : (
      <SignIn onEnter={enterAccount} onWorker={async (details) => {
        await foreground.run("Starting your shift", SIGN_IN_MINIMUM_MS, async (signal) => {
          const result = await workerLogin(details, AbortSignal.any([signal, AbortSignal.timeout(25_000)]))
          const { error } = await supabase.auth.signOut({ scope: "local" })
          if (error) throw new Error("Unable to clear the existing account session. Sign out and try again.")
          signal.throwIfAborted()
          return result
        }, ({ token }) => {
          rememberBusinessSignIn(details.businessId)
          onWorkerSession(token)
        })
      }} />
    )
  return (
    <>
      {dashboard}
      {saveSyncError && portal !== "signin" && (
        <div role="status" className="fixed bottom-[calc(env(safe-area-inset-bottom)+6rem)] left-4 z-[139] flex max-w-[calc(100vw-2rem)] flex-wrap items-center gap-2 rounded-2xl bg-[#080808] px-4 py-2 text-sm text-white">
          Couldn’t confirm that changes synced.
          <button type="button" className="min-h-11 rounded-lg px-2 font-semibold underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            onClick={() => { setSaveSyncError(false); setSaveAttempt((count) => count + 1) }}>Retry sync</button>
        </div>
      )}
      {showNfcClaim && (
        <NfcClaimDialog
          portal={portal}
          onContinue={() => setShowNfcClaim(false)}
          onClaimed={completeNfcClaim}
          onSwitchAccount={logout}
        />
      )}
      {showNotifications && activeRole && (
        <NotificationCenter
          role={activeRole}
          notifications={notifications}
          unreadCount={unreadCount}
          preferences={notificationPreferences}
          permission={notificationPermission}
          busy={notificationBusy}
          message={notificationMessage}
          onClose={() => setShowNotifications(false)}
          onEnable={enableNotifications}
          onDisable={disableNotifications}
          onPreference={updateNotificationPreference}
          onOpenNotification={openNotification}
          onReadAll={readAllNotifications}
        />
      )}
      {showNotificationPrompt && activeRole && (
        <NotificationPrompt
          busy={notificationBusy}
          onEnable={enableNotifications}
          onDismiss={() => {
            localStorage.setItem(
              "perklyn-notification-prompt-dismissed",
              String(Date.now()),
            )
            setShowNotificationPrompt(false)
          }}
        />
      )}
    </>
  )
}

const staffFeatures = [
  { id: "billing", capability: "billing", title: "Billing & POS", description: "Checkout, invoices, returns, catalog and stock.", icon: "card" },
  { id: "points", capability: "points", title: "Add points", description: "Find or add a customer and issue loyalty points.", icon: "spark" },
  { id: "delivery", capability: "loyalty", title: "Time to Delivery", description: "Review reward deliveries and mark orders sent.", icon: "gift" },
  { id: "rfid", capability: "rfid", title: "Scan RFID card", description: "Use existing cards to add points or redeem rewards.", icon: "nfc" },
  { id: "nfc", capability: "nfc", title: "Issue points by NFC", description: "Start a one-time issue on the connected NFC card.", icon: "nfc" },
] as const
const noWorkerSync = () => {}

function WorkerDashboard({ token, onEnd }: { token: string; onEnd: () => void }) {
  const [session, setSession] = useState<WorkerSession | null>(null)
  const [view, setView] = useState<(typeof staffFeatures)[number]["id"] | null>(null)
  const [error, setError] = useState("")
  const [ending, setEnding] = useState(false)
  const [sessionEnded, setSessionEnded] = useState("")
  const ended = useRef(false)
  const markSessionEnded = useCallback((message: string) => {
    ended.current = true
    setWorkerToken("")
    setView(null)
    setSession(null)
    setSessionEnded(message)
  }, [])
  const request = useMemo(() => createWorkerRequest(token, markSessionEnded), [token, markSessionEnded])
  const refresh = useCallback(async () => {
    if (ended.current) return
    try {
      const next = await request<WorkerSession>("/worker/session")
      if (ended.current) return
      setSession(next); setError("")
      setView((current) => {
        const feature = staffFeatures.find((item) => item.id === current)
        return feature && !next.capabilities.includes(feature.capability) ? null : current
      })
    } catch (error) {
      if (!ended.current) setError(error instanceof Error ? error.message : "Unable to load your shift.")
    }
  }, [request])
  useEffect(() => {
    void refresh()
    const timer = window.setInterval(refresh, 30_000)
    window.addEventListener("focus", refresh)
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh) }
  }, [refresh])
  useEffect(() => {
    if (!session) return
    const timer = window.setTimeout(() => markSessionEnded("Your shift session expired. Sign in again to continue."), Math.max(0, Date.parse(session.expiresAt) - Date.now()))
    return () => window.clearTimeout(timer)
  }, [session?.expiresAt, markSessionEnded])
  const close = () => setView(null)
  const business = session?.business
  const endShift = async () => {
    setEnding(true)
    try { await request("/worker/session", { method: "DELETE" }); onEnd() }
    catch (error) { setError(error instanceof Error ? error.message : "Unable to end your shift."); setEnding(false) }
  }
  if (business && view === "billing") return <BillingWorkspace merchant={business} worker requestApi={request} onClose={close} onDataChanged={noWorkerSync} />
  if (business && view === "points") return <WorkerPoints businessId={business.id} request={request} onClose={close} />
  if (business && view === "rfid") return <RfidWorkspace business={business} worker requestApi={request} onClose={close} onDataChanged={noWorkerSync} />
  return <main className="min-h-dvh bg-[#f4edf8] px-4 pb-12 pt-5 text-[#261934] sm:px-8">
    <div className="mx-auto max-w-5xl">
      <header className="flex flex-wrap items-center justify-between gap-3"><Brand />{!sessionEnded && <button className={staffButton} disabled={ending} onClick={() => void endShift()}>{ending ? "Ending shift…" : "End shift"}</button>}</header>
      {sessionEnded ? <div className="mt-4 grid justify-items-start gap-3 rounded-xl bg-white p-4">
        <p role="alert" className="text-sm font-semibold">{sessionEnded}</p>
        <button className={staffPrimary} onClick={onEnd}>Back to sign-in</button>
      </div> : error && <div className="mt-4 grid justify-items-start gap-3 rounded-xl bg-white p-4">
        <p role="alert" className="text-sm font-semibold text-[#86203b]">{error}</p>
        <div className="flex flex-wrap gap-2"><button className={staffPrimary} onClick={() => void refresh()}>Retry dashboard</button>
          {!session && <button className={staffButton} onClick={onEnd}>Back to sign-in</button>}
        </div>
      </div>}
      {session ? <>
        <section className="my-6 rounded-3xl bg-[#352048] p-6 text-white sm:p-9">
          <p className="text-sm font-semibold text-[#eedaff]">WORKER DASHBOARD · BUSINESS {session.business.id}</p>
          <h1 className="my-2 break-words text-3xl font-extrabold tracking-tight sm:text-5xl">{session.business.name}</h1>
          <p className="break-words text-sm text-[#f1e4fa]">Shift: {session.displayName} · @{session.username}</p>
        </section>
        <h2 className="mb-3 text-xl font-extrabold">Shift tools</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {staffFeatures.filter((item) => session.capabilities.includes(item.capability)).map((item) =>
            <button className="flex min-h-28 items-start gap-4 rounded-2xl border border-[#decce9] bg-white p-5 text-left hover:border-[#512779] focus-visible:outline-2 focus-visible:outline-offset-2" key={item.id} onClick={() => setView(item.id)}>
              <span className="rounded-xl bg-[#f3e6fa] p-2 text-[#512779]"><Icon name={item.icon} size={22} /></span>
              <span><strong className="block">{item.title}{item.id === "delivery" && session.unreadDeliveries > 0 ? ` (${session.unreadDeliveries} unread)` : ""}</strong><span className="mt-1 block text-sm text-[#584467]">{item.description}</span></span>
            </button>)}
        </div>
        {!session.capabilities.length && <p className="rounded-xl bg-white p-4 text-sm">No worker tools are available for this business right now.</p>}
      </> : !error && !sessionEnded && <p className="mt-6 text-sm" role="status">Checking your worker session…</p>}
      {business && view === "delivery" && <RewardDeliveryInbox businessId={business.id} worker requestApi={request} onClose={close} onViewed={refresh} />}
      {business && view === "nfc" && <NfcManager businessId={business.id} worker requestApi={request} onClose={close} onClaimed={noWorkerSync} />}
    </div>
  </main>
}

function AccountRoot() {
  const [token, setToken] = useState(readWorkerToken)
  const setSession = useCallback((value: string) => { setWorkerToken(value); setToken(value) }, [])
  const end = useCallback(() => setSession(""), [setSession])
  return token ? <WorkerDashboard token={token} onEnd={end} /> : <PerklynApp onWorkerSession={setSession} />
}

export default function App() {
  const path = window.location.pathname.replace(/\/+$/, "") || "/"
  if (path === "/pricing") return <PricingPage />
  if (path === "/dowload" || path === "/download") return <DownloadPage />
  if (path === "/organization") return <OrganizationPage />
  if (path === "/delete-account-request")
    return <DeleteAccountRequestPage />
  return <AccountRoot />
}
