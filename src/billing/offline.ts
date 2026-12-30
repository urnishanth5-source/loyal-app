import { ApiRequestError, apiRequest } from "../supabase"
import type {
  BillingCustomer,
  BillingInvoiceSummary,
  BillingPayment,
  BillingSettings,
  CartLine,
  CatalogItem,
} from "./types"

const DATABASE_NAME = "perklyn-offline-billing"
const DATABASE_VERSION = 1
const SNAPSHOTS = "snapshots"
const OPERATIONS = "operations"
const ACCOUNT_SHELLS = "account-shells"

export type OfflineInvoice = BillingInvoiceSummary & {
  occurredAt?: string
  provisionalReference?: string
  syncStatus?: "pending" | "synced" | "conflict" | "failed"
  businessId: number
  lines: CartLine[]
  payments: BillingPayment[]
  cartDiscountPaise: number
  placeOfSupplyCode: string
  sellerSnapshot: BillingSettings
  customer?: BillingCustomer | null
  idempotencyKey: string
}

export type BillingSnapshot = {
  ownerUserId: string
  businessId: number
  settings: BillingSettings | null
  catalog: CatalogItem[]
  customers: BillingCustomer[]
  invoices: OfflineInvoice[]
  ready: boolean
  lastSyncedAt?: string
}

export type BillingOperationType =
  | "settings.upsert"
  | "catalog.create"
  | "catalog.update"
  | "customer.create"
  | "invoice.create"

export type BillingOperation = {
  id: string
  ownerUserId: string
  businessId: number
  type: BillingOperationType
  entityId: string
  payload: any
  createdAt: string
  status: "pending" | "syncing" | "conflict" | "failed"
  attempts: number
  error?: string
  serverEntity?: any
}

export type CachedAccountShell = {
  ownerUserId: string
  profile: any
  businesses: any[]
  savedAt: string
}

const snapshotKey = (ownerUserId: string, businessId: number) =>
  `${ownerUserId}:${businessId}`

const requestValue = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error("Offline storage failed."))
  })

const transactionDone = (transaction: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("Offline storage failed."))
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("Offline storage was interrupted."))
  })

let databasePromise: Promise<IDBDatabase> | null = null

const database = () => {
  if (!("indexedDB" in globalThis))
    return Promise.reject(new Error("This device does not support offline billing storage."))
  if (databasePromise) return databasePromise
  databasePromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(SNAPSHOTS)) db.createObjectStore(SNAPSHOTS)
      if (!db.objectStoreNames.contains(OPERATIONS)) {
        const store = db.createObjectStore(OPERATIONS, { keyPath: "id" })
        store.createIndex("ownerBusiness", ["ownerUserId", "businessId"])
      }
      if (!db.objectStoreNames.contains(ACCOUNT_SHELLS))
        db.createObjectStore(ACCOUNT_SHELLS, { keyPath: "ownerUserId" })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error("Unable to open offline storage."))
  })
  return databasePromise
}

export const emptyBillingSnapshot = (
  ownerUserId: string,
  businessId: number,
): BillingSnapshot => ({
  ownerUserId,
  businessId,
  settings: null,
  catalog: [],
  customers: [],
  invoices: [],
  ready: false,
})

export async function readBillingSnapshot(ownerUserId: string, businessId: number) {
  const db = await database()
  const transaction = db.transaction(SNAPSHOTS, "readonly")
  const value = await requestValue<BillingSnapshot | undefined>(
    transaction.objectStore(SNAPSHOTS).get(snapshotKey(ownerUserId, businessId)),
  )
  return value ?? emptyBillingSnapshot(ownerUserId, businessId)
}

export async function writeBillingSnapshot(snapshot: BillingSnapshot) {
  const db = await database()
  const transaction = db.transaction(SNAPSHOTS, "readwrite")
  transaction
    .objectStore(SNAPSHOTS)
    .put(snapshot, snapshotKey(snapshot.ownerUserId, snapshot.businessId))
  await transactionDone(transaction)
}

export async function mutateBillingSnapshot(
  ownerUserId: string,
  businessId: number,
  operation: Omit<BillingOperation, "id" | "ownerUserId" | "businessId" | "createdAt" | "status" | "attempts">,
  update: (snapshot: BillingSnapshot) => BillingSnapshot,
) {
  const db = await database()
  const transaction = db.transaction([SNAPSHOTS, OPERATIONS], "readwrite")
  const snapshots = transaction.objectStore(SNAPSHOTS)
  const current =
    (await requestValue<BillingSnapshot | undefined>(
      snapshots.get(snapshotKey(ownerUserId, businessId)),
    )) ?? emptyBillingSnapshot(ownerUserId, businessId)
  const queued: BillingOperation = {
    ...operation,
    id: crypto.randomUUID(),
    ownerUserId,
    businessId,
    createdAt: new Date().toISOString(),
    status: "pending",
    attempts: 0,
  }
  snapshots.put(update(current), snapshotKey(ownerUserId, businessId))
  transaction.objectStore(OPERATIONS).put(queued)
  await transactionDone(transaction)
  return queued
}

export async function queueBillingOperations(
  ownerUserId: string,
  businessId: number,
  operations: Array<
    Omit<
      BillingOperation,
      "id" | "ownerUserId" | "businessId" | "createdAt" | "status" | "attempts"
    >
  >,
  update: (snapshot: BillingSnapshot) => BillingSnapshot,
) {
  const db = await database()
  const transaction = db.transaction([SNAPSHOTS, OPERATIONS], "readwrite")
  const snapshots = transaction.objectStore(SNAPSHOTS)
  const current =
    (await requestValue<BillingSnapshot | undefined>(
      snapshots.get(snapshotKey(ownerUserId, businessId)),
    )) ?? emptyBillingSnapshot(ownerUserId, businessId)
  const operationStore = transaction.objectStore(OPERATIONS)
  const createdAt = new Date().toISOString()
  operations.forEach((operation, index) =>
    operationStore.put({
      ...operation,
      id: crypto.randomUUID(),
      ownerUserId,
      businessId,
      createdAt: new Date(new Date(createdAt).getTime() + index).toISOString(),
      status: "pending",
      attempts: 0,
    } satisfies BillingOperation),
  )
  snapshots.put(update(current), snapshotKey(ownerUserId, businessId))
  await transactionDone(transaction)
}

export async function listBillingOperations(ownerUserId: string, businessId: number) {
  const db = await database()
  const transaction = db.transaction(OPERATIONS, "readonly")
  const values = await requestValue<BillingOperation[]>(
    transaction.objectStore(OPERATIONS).index("ownerBusiness").getAll([ownerUserId, businessId]),
  )
  return values.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

async function saveOperation(operation: BillingOperation) {
  const db = await database()
  const transaction = db.transaction(OPERATIONS, "readwrite")
  transaction.objectStore(OPERATIONS).put(operation)
  await transactionDone(transaction)
}

async function removeOperation(id: string) {
  const db = await database()
  const transaction = db.transaction(OPERATIONS, "readwrite")
  transaction.objectStore(OPERATIONS).delete(id)
  await transactionDone(transaction)
}

const operationRequest = (operation: BillingOperation) => {
  if (operation.type === "settings.upsert")
    return apiRequest<{ settings: BillingSettings }>("/billing/settings", {
      method: "PUT",
      body: JSON.stringify(operation.payload),
    })
  if (operation.type === "catalog.create")
    return apiRequest<{ item: CatalogItem }>("/billing/catalog", {
      method: "POST",
      body: JSON.stringify(operation.payload),
    })
  if (operation.type === "catalog.update")
    return apiRequest<{ item: CatalogItem }>(`/billing/catalog/${operation.entityId}`, {
      method: "PUT",
      body: JSON.stringify(operation.payload),
    })
  if (operation.type === "customer.create")
    return apiRequest<{ customer: BillingCustomer }>("/billing/customers", {
      method: "POST",
      body: JSON.stringify(operation.payload),
    })
  return apiRequest<{ invoice: BillingInvoiceSummary; pointsAwarded: number }>(
    "/billing/invoices",
    { method: "POST", body: JSON.stringify(operation.payload) },
  )
}

const applyCanonicalResult = async (
  ownerUserId: string,
  businessId: number,
  operation: BillingOperation,
  result: any,
) => {
  const snapshot = await readBillingSnapshot(ownerUserId, businessId)
  if (operation.type === "settings.upsert") snapshot.settings = result.settings
  if (operation.type.startsWith("catalog.")) {
    snapshot.catalog = snapshot.catalog.filter((item) => item.id !== operation.entityId)
    snapshot.catalog.push(result.item)
  }
  if (operation.type === "customer.create") {
    snapshot.customers = snapshot.customers.filter(
      (customer) => customer.id !== operation.entityId,
    )
    snapshot.customers.push(result.customer)
  }
  if (operation.type === "invoice.create") {
    snapshot.invoices = snapshot.invoices.map((invoice) =>
      invoice.id === operation.entityId
        ? {
            ...invoice,
            ...result.invoice,
            occurredAt: result.invoice.createdAt ?? invoice.occurredAt,
            provisionalReference: invoice.provisionalReference,
            syncStatus: "synced",
          }
        : invoice,
    )
  }
  snapshot.lastSyncedAt = new Date().toISOString()
  await writeBillingSnapshot(snapshot)
}

export async function syncBillingOperations(
  ownerUserId: string,
  businessId: number,
  onProgress?: () => void,
) {
  if (!navigator.onLine) return
  const operations = await listBillingOperations(ownerUserId, businessId)
  for (const operation of operations) {
    if (operation.status === "conflict" || operation.status === "failed") continue
    const syncing = {
      ...operation,
      status: "syncing" as const,
      attempts: operation.attempts + 1,
      error: undefined,
    }
    await saveOperation(syncing)
    onProgress?.()
    try {
      const result = await operationRequest(syncing)
      await applyCanonicalResult(ownerUserId, businessId, syncing, result)
      await removeOperation(syncing.id)
    } catch (error) {
      const apiError = error instanceof ApiRequestError ? error : null
      const next: BillingOperation = {
        ...syncing,
        status:
          apiError?.network || (apiError?.status ?? 0) >= 500
            ? "pending"
            : apiError?.status === 409
              ? "conflict"
              : "failed",
        error: error instanceof Error ? error.message : "Unable to sync this change.",
        serverEntity: (apiError?.details as any)?.serverEntity,
      }
      await saveOperation(next)
      if (next.status === "pending") break
    }
    onProgress?.()
  }
}

export async function retryBillingOperation(id: string) {
  const db = await database()
  const transaction = db.transaction(OPERATIONS, "readwrite")
  const store = transaction.objectStore(OPERATIONS)
  const operation = await requestValue<BillingOperation | undefined>(store.get(id))
  if (operation) {
    const serverUpdatedAt = operation.serverEntity?.updatedAt
    store.put({
      ...operation,
      payload: serverUpdatedAt
        ? { ...operation.payload, baseUpdatedAt: serverUpdatedAt }
        : operation.payload,
      status: "pending",
      error: undefined,
    })
  }
  await transactionDone(transaction)
}

export async function useServerBillingOperation(
  ownerUserId: string,
  businessId: number,
  operation: BillingOperation,
) {
  const snapshot = await readBillingSnapshot(ownerUserId, businessId)
  if (operation.type === "settings.upsert" && operation.serverEntity)
    snapshot.settings = operation.serverEntity
  if (operation.type.startsWith("catalog.") && operation.serverEntity) {
    snapshot.catalog = [
      ...snapshot.catalog.filter((item) => item.id !== operation.entityId),
      operation.serverEntity,
    ]
  }
  await writeBillingSnapshot(snapshot)
  await removeOperation(operation.id)
}

export async function saveAccountShell(shell: CachedAccountShell) {
  const db = await database()
  const transaction = db.transaction(ACCOUNT_SHELLS, "readwrite")
  transaction.objectStore(ACCOUNT_SHELLS).put(shell)
  await transactionDone(transaction)
}

export async function readAccountShell(ownerUserId: string) {
  const db = await database()
  const transaction = db.transaction(ACCOUNT_SHELLS, "readonly")
  return (
    (await requestValue<CachedAccountShell | undefined>(
      transaction.objectStore(ACCOUNT_SHELLS).get(ownerUserId),
    )) ?? null
  )
}

export async function clearAccountOfflineData(ownerUserId: string) {
  const db = await database()
  const transaction = db.transaction([SNAPSHOTS, OPERATIONS, ACCOUNT_SHELLS], "readwrite")
  transaction.objectStore(ACCOUNT_SHELLS).delete(ownerUserId)
  const operations = transaction.objectStore(OPERATIONS)
  const queued = await requestValue<BillingOperation[]>(
    operations.index("ownerBusiness").getAll(),
  )
  queued
    .filter((operation) => operation.ownerUserId === ownerUserId)
    .forEach((operation) => operations.delete(operation.id))
  const snapshots = transaction.objectStore(SNAPSHOTS)
  const keys = await requestValue<IDBValidKey[]>(snapshots.getAllKeys())
  keys
    .filter((key) => String(key).startsWith(`${ownerUserId}:`))
    .forEach((key) => snapshots.delete(key))
  await transactionDone(transaction)
}

export const provisionalReference = () => {
  const date = new Date()
  const stamp = `${String(date.getDate()).padStart(2, "0")}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getFullYear()).slice(-2)}`
  return `OFF-${stamp}-${crypto.randomUUID().slice(0, 4).toUpperCase()}`
}
