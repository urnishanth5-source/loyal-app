# Perklyn Cashfree production rollout

**Code review is not deployment approval.** This integration is for `https://www.perklyn.in` and Supabase project `alndspqybhpvejbsnqnk`. It does not use the older Cashfree Sandbox functions or their tables. Do not connect a new GitHub repository, push `main`, publish a review branch, deploy the site/functions, apply SQL, or move money without approval for that step.

## Before deploying

1. Identify the existing Perklyn repository and verify the actual production base against GitHub `main`. Stop if it differs unexpectedly. Review the live Cashfree branch and retain the existing `perklyn-staging` branch and commit.
2. Verify live Payment Gateway **and** Subscriptions merchant activation, approved `www.perklyn.in`, API version `2026-01-01`, INR limits, UPI/card mandate readiness, refunds/disputes access, and automatic monthly billing. Confirm that the first periodic charge can be scheduled 26 hours after checkout creation and that merchant-side webhook signing uses the API secret. If the merchant capabilities or exact totals differ, stop rather than changing the product behavior.
3. Review Dodo **and** Razorpay live dashboards: mandates, open payment intents, captured but unfinished signups, refunds, disputes, unsettled funds, and outstanding charges. Reconcile to production database rows. Different IDs/statuses or anything unresolved are stop conditions, not a reason to clear legacy rows or cancel customer mandates.

Read-only production queries; keep outputs private:

```sql
select id, business_id, signup_method, status, current_period_end, cancel_at_period_end,
       razorpay_subscription_id, dodo_subscription_id
from public.business_subscriptions
where dodo_subscription_id is not null or razorpay_subscription_id is not null;

select mode, status, count(*)
from public.dodo_checkout_attempts
where status in ('creating','pending','paid')
group by mode, status;

select payment_status, count(*)
from public.pending_business_signups
where consumed_user_id is null and razorpay_subscription_id is not null
group by payment_status;

select t.slug, t.published, t.archived_at, p.interval, p.currency,
       p.amount_paise, p.tax_inclusive, p.published_at, p.retired_at
from public.subscription_tiers t
left join public.subscription_tier_prices p on p.tier_id = t.id
order by t.slug, p.interval, p.published_at desc;
```

Only already published, effective, non-retired, **tax-inclusive** INR prices matching the current plan are offered. Neither the application nor the migration changes prices or creates missing catalog rows. If any expected price is absent (for example, because the old provider catalog was never published), stop and obtain approval for a separate price publication. Cashfree charges the exact stored amount and does not add a checkout surcharge.

## Approved rollout

1. Record a recovery point, current website/function versions and production migration history. Apply only the reviewed, additive `supabase/migrations/20260414000000_cashfree_live.sql` to production under the approved migration procedure. Do **not** run a bulk `db push`, repair unrelated history or apply `20260413000000_cashfree_sandbox.sql` to production for this rollout. Keep the existing account-email sender operational for signup OTP.
2. In **production Supabase → Edge Function Secrets**, enter `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET`, and `CASHFREE_ENV=production`. Set `CASHFREE_CHECKOUT_ENABLED=false`; leave `CASHFREE_PILOT_BUSINESS_IDS` unset. Keep credentials out of Vercel, browser builds, Git, screenshots and chat.
3. Stage just the reviewed Edge Function sources: `supabase/functions/server/` as `functions/make-server-3a123995/` (entrypoint `index.tsx`, `verify_jwt=true`), and `supabase/functions/cashfree-live-webhook/` as `functions/cashfree-live-webhook/` (entrypoint `index.ts`, `verify_jwt=false`). For a staging directory that renames `server`, retain the webhook's relative import by copying `server/cashfree_live.ts` to `functions/server/cashfree_live.ts` as well. Deploy only `make-server-3a123995` and `cashfree-live-webhook`, both explicitly to `alndspqybhpvejbsnqnk`. Do not overwrite the old standalone Sandbox endpoints. Order creation, mandate creation, owner verification and cancellation, and paid signup preflight/status/complete are served under the existing JWT-protected Edge Function at `/cashfree/…`. Owner actions also require an authenticated owner session and ownership; signup is bound to a device and opaque resume token.
4. Register `https://alndspqybhpvejbsnqnk.supabase.co/functions/v1/cashfree-live-webhook` in the live Cashfree dashboard for successful orders, order/automatic refunds, dispute/chargeback notifications, and Subscription status, authorisation, successful/failed/cancelled charges and refunds. The public webhook independently verifies the raw-body signature, rejects timestamps outside the permitted window, and checks confirmed results against the Cashfree API before recording a paid period. A webhook received after the window requires dashboard reconciliation, not bypassing signature verification. Check an unsigned POST returns `401`; verify unauthorised owner actions fail; check the admin status and DB grants without moving money.
5. Coordinate the approved website publish with the new Edge Function. While checkout is disabled, paid plans are unavailable for purchase; continue to test sign-in, code signup, customer signup, and POS. Review the production-only SDK origins in CSP and confirm that your deployed frontend uses production Supabase. Retired customer Dodo and Razorpay checkout must not be visible. Prior verified entitlements and legacy history remain intact.
6. Only after **separate real-money approval**, enable `CASHFREE_CHECKOUT_ENABLED=pilot` and set `CASHFREE_PILOT_BUSINESS_IDS` to a comma-separated list of eligible existing businesses owned by the approver. Only an authenticated owner of a listed business can create or resume a pilot checkout. Public checkout and paid signup remain off in pilot mode. Confirm non-pilot access is denied. Use separate eligible businesses for prepaid and monthly-authorisation scenarios. Verify exact tax-inclusive total, the return and resume flows, that mandate authorisation cannot grant access, that the captured first periodic charge and the prepaid purchase each create one payment record and the expected IST paid-through date, that a replay cannot extend access, and that cancellation stops future automatic charges without ending the period already paid. Verify the first subsequent renewal at its scheduled time before calling renewals end-to-end verified. Never use an unsuspecting customer for these checks.
7. After the owner explicitly approves public checkout, set `CASHFREE_CHECKOUT_ENABLED=true` and remove the pilot IDs. Verify the paid signup flow with the existing email OTP and keep an eye on unfinished payments, review flags, webhook failures and pricing exceptions. Do not claim real payments, refunds or renewals were verified until actually checked with approval.

## Incident handling

- If pricing, checkout or reconciliation differs from expected, immediately set the creation gate to `false`. Do not fall back to Dodo or Razorpay, roll back the payment migration, or revoke verification credentials while a payment or mandate is still outstanding. Current hosted sessions and scheduled debits may still complete. Keep the webhook, owner/paid-signup status, cancellation and completion routes available.
- Use the non-secret `pkcfl_…` reference from Cashfree, the app or the receipt. Check `cashfree_live_checkouts`, `cashfree_live_payments`, `cashfree_live_webhooks` and provider history. Keep tokens, PII and keys out of tickets. If payment succeeded but a device/browser lost its signup token or verification email did not arrive, recover ownership through approved support procedures; do not create a second checkout or share the token. Same-device retries retain the billing attempt and only finish signup once OTP and a captured payment exist. If the upstream creation outcome is unknown, reconcile the same reference and idempotency key. Never mark it closed based only on browser or network failure.
- A provider-confirmed full refund or dispute is flagged for billing review. Use the Cashfree dashboard for approved refunds; for recurring payments verify and independently cancel the mandate if needed. Do not reverse access just because a refund was requested or a webhook claims success without a matching provider record. Review the captured charge, paid-through state and any scheduled debits; document and obtain approval for entitlement adjustments. Preserve the ledger and review history. Billing support must reconcile any dashboard-only dispute not delivered as a matching webhook.

## Local verification

Run `pnpm exec tsc --noEmit && pnpm build && pnpm test`. Run `deno check --no-lock --node-modules-dir=none supabase/functions/server/cashfree_routes.ts supabase/functions/cashfree-live-webhook/index.ts` and `deno test --no-lock --node-modules-dir=none --allow-env supabase/functions/server/cashfree_live_test.ts`. Run `supabase/tests/cashfree_live.sql` against a disposable PostgreSQL database with the relevant billing schema (not a live database). These use fixtures and do not validate merchant credentials or make a real payment.
