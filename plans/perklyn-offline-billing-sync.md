# Perklyn Offline Billing and Deferred Sync Plan

## Goal

Make the business billing workspace usable without internet after one successful online sign-in and initial data download on that device. Billing data must be stored durably on-device, reflected immediately in the UI, and synchronized to Supabase automatically when connectivity returns while Perklyn is open or when the app is next launched.

The rest of the business portal and the customer portal remain online-only.

## Confirmed Product Decisions

- Offline coverage includes all **non-destructive** billing work:
  - Load and search the cached catalog.
  - Scan barcodes and build carts.
  - Create bills, capture payments, calculate GST, print thermal receipts, and download PDFs.
  - View cached sales, stock, and sold-item reports.
  - Create and edit catalog items, including Excel create/edit imports.
  - Save billing settings and barcode-label settings.
  - Search cached loyalty customers and add customers.
- Destructive or reversal operations remain online-only:
  - Editing a finalized invoice.
  - Deleting an invoice.
  - Creating a credit note/refund.
  - Deleting individual catalog records if such an action is added.
  - Deleting the entire catalog with the protected PIN.
- An invoice finalized offline receives a visible provisional reference. The official sequential GST invoice number is assigned only by the server during synchronization. Offline prints/PDFs must be marked **“Offline provisional receipt — official GST invoice pending sync”** and must not present the provisional reference as a final tax-invoice number.
- Conflicts are detected, not silently overwritten. A Sync Issues panel lets the owner choose the local version or the server version.
- Synchronization occurs on reconnect while the app is open, on app resume/focus, and on the next launch. No Supabase refresh/access token is copied into the service worker, and closed-app background sync is not promised.
- Offline mode is available only on a device that has previously completed an online business login and downloaded a billing snapshot.

## Existing Constraints to Preserve

- Continue using `apiRequest` and the authenticated Supabase Edge Function; do not expose direct table access.
- Preserve the database transaction that assigns official invoice numbers, writes invoice lines/payments, adjusts stock, and awards loyalty points.
- Preserve the existing invoice idempotency key behavior and extend it so retries cannot duplicate invoices.
- Keep negative stock behavior supported by the pending `20260323000000_allow_negative_catalog_stock.sql` migration.
- Do not cache Edge Function responses in the service worker.
- Keep the customer and non-billing business experiences online-only.

## Architecture

### 1. IndexedDB billing repository

Add a small typed IndexedDB layer under `src/billing/offline/` using browser APIs directly rather than adding a large dependency. Use one database, versioned for future migrations, with data partitioned by authenticated owner user ID and business ID.

Stores:

1. `businessSnapshots`
   - Key: `[ownerUserId, businessId]`
   - Cached business identity, last successful sync time, snapshot schema version, and server snapshot cursor/version.
2. `settings`
   - Key: `[ownerUserId, businessId]`
   - Normalized `BillingSettings`, `serverUpdatedAt`, and local sync state.
3. `catalog`
   - Key: `[ownerUserId, businessId, itemId]`
   - Full normalized catalog item, `serverUpdatedAt`, and local sync state.
4. `customers`
   - Key: `[ownerUserId, businessId, customerId]`
   - Minimum billing customer fields already needed by the workspace: ID, name, phone, masked phone, and current known points.
5. `invoices`
   - Key: `[ownerUserId, businessId, invoiceId]`
   - Full invoice snapshot including lines, payments, seller snapshot, totals, customer snapshot, provisional/official number, local creation time, server creation time, and sync status.
6. `operations`
   - Key: operation UUID.
   - Indexed by owner/business/status/created time.
   - Contains operation type, stable entity ID, payload, idempotency key, base server version where applicable, dependency IDs, attempt count, last error, and status (`pending`, `syncing`, `conflict`, `failed`).
7. `accountShell`
   - Key: owner user ID.
   - Minimal cached business-role profile and business list required to enter the business portal and open billing during a network outage.

Repository rules:

- Every local mutation and its queued operation must be written in one IndexedDB transaction.
- Client-generated UUIDs are the permanent IDs for new catalog items and invoices; server records keep those IDs.
- Never use `localStorage` for invoice, customer, catalog, queue, or auth-derived business data.
- Clear all cached records for the signed-out owner on explicit sign-out. Do not expose one owner’s cache when a different account signs in.
- If IndexedDB is unavailable or quota writes fail, block offline finalization and show a durable-storage error rather than claiming a bill was saved.
- Request persistent storage with `navigator.storage.persist()` after the first successful billing snapshot; failure is non-fatal but should be communicated in settings/help text.

### 2. Billing snapshot and sync API

Add authenticated Edge Function endpoints. All endpoints must verify the current user owns `businessId`.

#### `GET /billing/offline-snapshot?businessId=...`

Return a coherent bootstrap payload:

- Billing settings including `updatedAt`.
- Complete catalog including `updatedAt`.
- Billing customer index needed for offline search.
- The latest 100 invoices with full lines and payments, not only summaries.
- A server-generated snapshot timestamp/cursor.

Use bounded payloads and explicit limits. Catalog may be paginated if the serialized payload exceeds a safe response size; the frontend must complete all pages before marking the snapshot ready. Customer data should contain only billing-required fields.

#### `POST /billing/sync`

Accept an ordered batch of a limited number of queued operations. Supported operation types:

- `settings.upsert`
- `catalog.create`
- `catalog.update`
- `customer.create`
- `invoice.create`

Process operations in submitted order so a new catalog item/customer can precede an invoice that references it. Return one result per operation:

- `applied`: canonical server entity and new version.
- `duplicate`: canonical entity for an already-applied idempotency key.
- `conflict`: canonical server entity/version and a machine-readable reason.
- `rejected`: validation/authorization reason; do not retry automatically.
- `retryable`: temporary server failure; leave queued.

Do not make a whole batch all-or-nothing. Each operation must be independently idempotent, while each invoice continues to use the existing database transaction.

Validation and version behavior:

- Add `updatedAt` to settings and catalog API response types.
- `catalog.create` accepts the client-generated catalog UUID and an operation idempotency key.
- `catalog.update` and `settings.upsert` include `baseUpdatedAt`. Apply only when it matches the current server version. Return HTTP/result conflict with canonical server data when it does not.
- `customer.create` uses a stable operation idempotency key. If the phone is already connected, return the canonical existing customer instead of creating a duplicate.
- `invoice.create` accepts:
  - Client-generated invoice UUID.
  - Existing stable idempotency key.
  - Device-created timestamp.
  - Lines, payments, discounts, place of supply, and customer snapshot.
- Validate the device-created timestamp as a reasonable past timestamp. Store it separately as `occurred_at`; keep database `created_at` as the server receipt time. Reports and receipts should use `occurred_at`.
- The official invoice sequence is assigned at sync time by the existing database counter transaction. Consequently, official invoice number order follows successful server synchronization, while sale/report chronology follows `occurred_at`.
- Loyalty points are only awarded after the server accepts the invoice. The provisional receipt must state that loyalty points are pending sync.
- Keep the current invoice idempotency uniqueness and invoice transaction. A repeated operation must return the previously created official invoice.

#### Snapshot refresh after sync

After all currently applicable operations finish, fetch a fresh snapshot (or equivalent canonical delta) and reconcile local state. The first implementation may use a bounded full refresh for correctness. Do not introduce deletion tombstones because deletions are online-only; an online destructive action must immediately refresh the local snapshot on that device.

### 3. Database migration

Add a new timestamped migration after the existing migrations:

- Add `occurred_at timestamptz not null default now()` to `billing_invoices`.
- Backfill existing invoices from `created_at`.
- Add an index on `(business_id, occurred_at desc)`.
- If needed for idempotent non-invoice operations, add a private `billing_sync_operations` table keyed by owner/business/operation ID, inaccessible to `anon` and `authenticated`, with forced RLS/revoked privileges matching the existing security-hardening approach.
- Update `perklyn_finalize_billing_invoice` to accept and persist the client invoice UUID and `occurred_at` without weakening owner checks or transactionality.
- Keep official document counters and uniqueness constraints unchanged.
- Update report queries to filter/order by `occurred_at`.

### 4. Frontend sync coordinator

Add `src/billing/offline/sync.ts` with a single-flight sync coordinator:

1. Confirm the browser reports online.
2. Confirm a valid authenticated session can be obtained.
3. Read pending operations in deterministic creation order.
4. Exclude operations blocked behind a conflict dependency.
5. Send small batches to `/billing/sync`.
6. Apply canonical responses and remove successfully applied queue items atomically.
7. Mark validation failures as `failed` and version mismatches as `conflict`.
8. Back off retryable failures; do not busy-loop.
9. Refresh the canonical snapshot after the queue drains as far as possible.

Triggers:

- `window` `online`.
- App launch after session restoration.
- `visibilitychange` when returning to visible.
- Window focus, debounced.
- Manual “Sync now” button.
- Immediately after an online local mutation, so online and offline paths use the same queue and idempotency behavior.

All non-destructive writes should follow **local-first + queue**, even while online. This removes separate online/offline mutation logic and ensures a request interrupted mid-flight can be retried safely.

Connectivity rules:

- `navigator.onLine` is only a hint. A failed authenticated request with a network/timeout error moves the operation back to pending.
- Server validation, authorization, and conflict responses are not labeled “offline.”
- Extend `apiRequest` with distinguishable error categories/status metadata while preserving existing user-facing messages for other app features.

### 5. Offline account restoration

Change the startup behavior in `src/App.tsx`:

- After a successful online `loadAccount`, cache the minimal business `accountShell`.
- If `supabase.auth.getSession()` returns a prior session and `loadAccount` fails specifically because the network/server is unreachable, do **not** sign out.
- If the cached shell belongs to that session’s user and has a completed billing snapshot, restore the business portal in offline-restricted mode.
- Do not use cached restoration for server 401/403 responses, malformed cache, a customer-role account, or a different user.
- Offline sign-in, signup, password recovery, profile editing, loyalty/NFC/RFID, broadcasts, and notifications remain unavailable.
- Show an offline portal banner and keep only the Billing entry enabled. Other actions explain that internet is required.

### 6. Billing workspace data flow

Refactor `BillingWorkspace` to consume a billing repository/service instead of calling `apiRequest` directly for every operation.

On open:

1. Render the cached snapshot immediately.
2. If online, run sync and refresh in the background.
3. If no cache exists and the network request fails, show “Connect once to prepare offline billing”; do not initialize an empty production catalog/settings state.

Local behavior:

- Settings/catalog/customer/invoice writes update IndexedDB and React state immediately.
- Catalog stock is decremented locally in the same transaction that saves a provisional invoice.
- Pending catalog/settings edits are included in subsequent offline invoices.
- Bulk Excel imports are validated exactly as today, then translated to stable per-row create/update operations. Keep source-row errors available locally. Chunk queue insertion to avoid blocking the UI.
- Cached customer search works by normalized name/phone. New offline customers appear immediately and sync before dependent invoices.
- Sales, stock, and sold-item reports merge synced and provisional local invoices without double counting.
- Invoice details, receipt printing, and PDF generation use the full locally stored invoice.
- Online-only destructive controls are disabled while offline and explain why.
- Do not allow editing/refunding/deleting a provisional invoice. A mistaken provisional bill remains queued and should be handled through an explicit pre-sync “Discard provisional sale” action only if it has not begun syncing; this is a local cancellation, not a server deletion.

### 7. Provisional invoice representation

Extend invoice types with:

- `syncStatus`: `synced | pending | syncing | conflict | failed`.
- `provisionalReference`.
- Optional official `invoiceNumber`.
- `occurredAt`.
- Full line/payment/seller snapshots for offline rendering.

Generate a human-readable provisional reference from the device ID suffix plus local date/time and a short random component, while keeping the UUID/idempotency key as the real identity. Example display only: `OFF-240326-A1B2`.

Receipt/PDF rules:

- Synced invoice: existing official invoice presentation.
- Provisional invoice:
  - Heading says “Offline provisional receipt.”
  - Displays the provisional reference, not in the official invoice-number field.
  - States the official GST invoice and loyalty points are pending synchronization.
  - Includes local sale time and full GST calculation/seller snapshot.
- After sync, update the local invoice with the official number and provide “Print official invoice” / “Download official PDF.”

### 8. Sync and conflict UX

Add a persistent compact status area in billing:

- Online and synced.
- Offline — changes saved on this device.
- Syncing N changes.
- N pending changes.
- N sync issues.
- Last successful sync timestamp.

Add a Sync Center panel:

- Lists pending, failed, and conflicting operations with entity name, operation type, local time, attempt/error state, and dependencies.
- “Sync now.”
- For version conflicts:
  - Show field-level local vs server values for settings/catalog.
  - “Keep mine” resubmits against the latest server version.
  - “Use server” discards that local mutation and replaces local data.
- For validation failures such as duplicate SKU/barcode:
  - Open the relevant local editor with the server message.
  - Allow correction and replacement of the failed operation.
- Never silently discard an invoice. A rejected invoice remains visible with a clear action/error until fixed.

### 9. Service worker/app-shell behavior

Update `public/sw.js`:

- Bump the cache version.
- Keep navigation network-first with `/` fallback.
- Cache same-origin built JS/CSS/font/image assets as they are requested so the previously loaded app can cold-start offline.
- Use cache-first or stale-while-revalidate for immutable same-origin assets.
- Never intercept/cache Supabase API or Edge Function traffic.
- Do not attempt authenticated queue processing in the service worker.

The Vite production build produces hashed assets, so verify that a prior online load populates all chunks needed by billing, including lazily imported Excel/PDF modules. Proactively import or prefetch billing-only chunks after the first successful billing snapshot so Excel import/export and PDF generation do not fail offline.

## File-Level Implementation Outline

- `src/billing/types.ts`
  - Add version metadata and local/full invoice types.
- `src/billing/offline/db.ts`
  - IndexedDB schema, migrations, typed transactions, quota/error handling.
- `src/billing/offline/repository.ts`
  - Snapshot reads/writes and local mutation methods.
- `src/billing/offline/operations.ts`
  - Operation types, dependency handling, and deterministic queue helpers.
- `src/billing/offline/sync.ts`
  - Single-flight coordinator, triggers, backoff, and response reconciliation.
- `src/billing/offline/__tests__/...`
  - Repository, queue, replay, conflict, idempotency, and report-merge tests using a test IndexedDB implementation added only as a dev dependency if necessary.
- `src/BillingWorkspace.tsx`
  - Replace direct non-destructive API writes with repository calls; render cached data, provisional invoices, Sync Center, and offline restrictions.
- `src/billing/receiptPrint.ts`
  - Provisional receipt labeling and official-number-optional data shape.
- `src/billing/invoicePdf.ts`
  - Matching provisional labeling.
- `src/App.tsx`
  - Cache/restore business account shell, offline-restricted portal, connectivity banner, and safe startup error classification.
- `src/supabase.ts`
  - Structured API error/status/network classification without breaking existing callers.
- `src/main.tsx`
  - Initialize global connectivity/sync triggers if they are not scoped within the billing provider.
- `public/sw.js`
  - App-shell/static asset offline strategy and cache version bump.
- `supabase/functions/server/index.tsx`
  - Snapshot endpoint, sync endpoint, version-aware writes, client IDs, `occurredAt`, and canonical response metadata.
- `supabase/migrations/<new_timestamp>_offline_billing_sync.sql`
  - Invoice occurrence time, optional operation idempotency ledger, indexes, function update, grants/revocations.

## Edge Cases and Failure Handling

- **Connection drops after server commit but before response:** idempotency returns the canonical entity on retry.
- **Multiple offline invoices use the same catalog item:** local stock updates immediately; server replay processes invoices in queue order and negative stock remains allowed.
- **New offline catalog item is sold before sync:** preserve the client item UUID and process catalog creation before dependent invoice creation.
- **New offline customer is billed before sync:** process customer creation first; invoice sync uses the canonical connected customer returned by the server.
- **Settings/catalog changed on another device:** pause only the affected operation and its dependents; continue unrelated operations.
- **Duplicate SKU/barcode from another device:** mark the catalog operation failed; do not silently rename it.
- **Invoice rejected because loyalty membership changed:** keep the sale locally and offer to resubmit it without loyalty linkage or after selecting a valid customer; do not award points locally.
- **Expired/revoked auth while offline:** local records remain on-device, but sync pauses and requests online sign-in. A definitive online 401/403 must not be treated as a connectivity outage.
- **Fiscal year changes while offline:** server assigns the official fiscal year/sequence based on validated `occurredAt`, using the applicable invoice-prefix snapshot policy defined server-side. Test March 31/April 1 boundaries in Indian local time.
- **Device clock is substantially wrong:** server rejects unreasonable `occurredAt`; the invoice stays visible as a sync issue for correction/support.
- **Storage quota/IndexedDB failure:** prevent completion before accepting payment where possible and display a blocking message.
- **App update changes IndexedDB schema:** use additive versioned migrations; never delete unsynced operations during upgrade.
- **Cache eviction:** the app shell may be evicted by the browser, but persisted IndexedDB data must not be intentionally cleared. Explain that users should open/sync regularly and keep device storage available.

## Verification Strategy

### Automated tests

Run the repository-prescribed commands:

- `pnpm test`
- `pnpm build`

Add focused tests for:

1. IndexedDB atomic write of local entity plus queue item.
2. Queue order and dependency blocking.
3. Retry after response loss without duplicate invoice/catalog/customer.
4. Catalog/settings version conflict creation and both resolution choices.
5. Duplicate SKU/barcode validation failure.
6. Local stock decrement across multiple provisional invoices.
7. Merge of provisional and synced invoices without double counting.
8. Provisional receipt/PDF labels and official-number replacement.
9. Customer creation before dependent invoice replay.
10. Migration of IndexedDB schema with pending operations retained.
11. Startup distinction between network failure and 401/403.
12. Indian fiscal-year boundary and offline `occurredAt`.

### Manual offline scenarios

Use browser offline simulation only during implementation debugging/acceptance:

1. Sign in online, open billing, wait for “Ready offline,” close and reopen the PWA offline.
2. Confirm only Billing is available in the business portal.
3. Scan/search cached products, create a cash/UPI/card sale, print a provisional receipt, and download a provisional PDF.
4. Reload while still offline and confirm the invoice, queue, catalog stock, and reports persist.
5. Create/edit catalog items, run an Excel import/edit, save settings, add a customer, and bill that customer offline.
6. Confirm invoice edit/delete/refund and full catalog deletion clearly require internet.
7. Restore internet while the app is open; confirm automatic sync, official invoice number, stock reconciliation, customer creation, loyalty award, and official reprint.
8. Drop the connection immediately after submission and confirm retry creates no duplicate.
9. Modify the same catalog item from a second device, reconnect the first, and verify the conflict UI supports both resolution choices.
10. Close the app while pending, restore internet, reopen, and confirm sync starts on launch.
11. Sign out and sign in as another account; confirm the previous account’s cached billing data is not shown.

## Rollout and Deployment

1. Implement and test the migration, Edge Function API, local repository/sync engine, and UI together; the frontend must feature-detect the new API and must not mark a device offline-ready against an old server.
2. Apply all currently pending billing/security migrations first, then the new offline-sync migration.
3. Redeploy `supabase/functions/server/index.tsx`.
4. Deploy the frontend/service-worker update.
5. Perform one online billing open per device to download the initial snapshot before relying on offline mode.
6. Monitor sync rejection/conflict counts without logging invoice/customer payloads or phone numbers.

## Acceptance Criteria

- A previously prepared business device can cold-start Perklyn without internet and enter Billing.
- Non-destructive billing data survives reloads/browser restarts and remains separated by account/business.
- Offline checkout produces a clearly provisional receipt/PDF and updates local stock/reports immediately.
- Reconnect or next launch automatically transfers every queued supported operation exactly once.
- Synced invoices receive official sequential numbers and award loyalty points only once.
- Catalog/settings conflicts never silently overwrite another device’s changes.
- Destructive/reversal operations cannot run offline.
- No Supabase credential is stored in or processed by the service worker.
- Existing online billing, GST calculations, printing, PDFs, Excel workflows, security controls, and non-billing portals continue to work.
