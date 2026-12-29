# Perklyn staging — preparation only

| Target | Staging | Production (do not change) |
| --- | --- | --- |
| Git branch | `perklyn-staging` | Existing production branch |
| Website | `https://staging.perklyn.in` | `https://www.perklyn.in` |
| Supabase project | `idkjzmtcqhruydkssuai` | `alndspqybhpvejbsnqnk` |
| Payments | Cashfree Sandbox functions only | Existing Dodo integration |

Do not use this branch to build or redeploy the production website. This runbook does not authorize deployment, migrations, business enrollment, DNS, or other infrastructure changes.

## Environment variables

| Name | Where | Meaning |
| --- | --- | --- |
| `VITE_STAGING_SUPABASE_ANON_KEY` | Staging build only, e.g. `.env.staging.local` (gitignored) or a protected build environment | Copy the **legacy anon/public JWT** from the new Supabase project's API Keys settings. The existing Edge gateway uses this format for anonymous calls. The build checks the `anon` role, exact project reference and expiry; Supabase still verifies the signature. No production or service-role key is accepted. |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Supabase managed Edge Function variables | Provided automatically by the **Sandbox** project. The Cashfree handlers stop before using credentials unless the project URL is the exact staging URL. Do not set these in Vercel. |
| `CASHFREE_ENV` | Sandbox Supabase Edge Functions | `sandbox`. The provider API is pinned to Cashfree's Sandbox host. |
| `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET` | Sandbox Supabase Edge Function secrets only | Use the existing Cashfree Sandbox credentials from your provider. Do not put either value in Vercel or a repository file. Do not read, move, or change any existing production secrets as part of this rollout. |
| `BUSINESS_AUTH_CODE`, `RESEND_API_KEY`, `RESEND_FROM_EMAIL` | Sandbox Supabase Edge Function secrets only, if testing the existing signup flow | Use a distinct test authorization code and an approved test sending configuration. `RESEND_FROM_EMAIL` is the verified test sender. Do not reuse production credentials. |
| `DODO_CHECKOUT_ENABLED` | Sandbox Supabase only | Leave unset or `false`. Do not set any Dodo keys or copy product mappings. The staging backend ignores Dodo credentials even if accidentally supplied. |

Set the **Sandbox Supabase Auth Site URL** to `https://staging.perklyn.in` and allow only necessary staging redirect URLs. Disable public Supabase Auth registration if using Perklyn's server-side, verified signup. The staging main Edge Function accepts browser requests from the exact staging origin, not production or Vercel preview aliases. Supabase and Cashfree service-to-service requests do not require a browser Origin header.

## Database plan — Sandbox only, after separate approval

1. Confirm the SQL Editor project reference is **`idkjzmtcqhruydkssuai`** and the project is empty of application data. Take a schema checkpoint if it already has anything installed. Do not link from a production CLI workdir or apply a production backup.
2. Create the empty `public.kv_store_3a123995` table (`key text primary key, value jsonb not null`) before applying the repository migrations. Enable RLS, revoke access from `public`, `anon` and `authenticated`, and grant the application access to `service_role` only. Supabase supplies `auth` and `storage`; the storefront migration creates its bucket. Do not copy KV rows or storage objects.
3. On an empty staging database, apply the versioned migrations in ascending order through `20260413000000_cashfree_sandbox.sql`. This includes the existing subscription schema and empty Dodo tables that the Sandbox isolation guard references. Keep the history in this project only. If it is not empty, inspect its history before applying anything; don't repair or replay migrations blindly.
4. For the exact catalog, use a read-only export of **only** published, non-archived `subscription_tiers` and active INR `subscription_tier_prices` (`published_at <= now()` and `retired_at is null`). Treat that snapshot—not repository defaults—as authoritative. Import reviewed catalog fields only: tier slug/name/description, entitlements, sort order, published status, monthly support limit and billing metadata; price interval, integer `amount_paise`, `currency`, `tax_inclusive`, and publication timestamp. In staging, map the tier relationship by slug and retain its staging ID. Replace only mismatching or extra default *staging catalog* rows before there are any checkout records. Leave provider IDs empty and create **no** Dodo mappings. Compare the resulting rows by slug, billing interval, currency, paise, and tax flag before accepting a test payment. No snapshot has been read or imported by this preparation.
5. Do not copy `auth.users`, KV rows, business records, payment history, provider mappings, or Dodo subscriptions. After staging is protected and working, register a fresh business there. Its ID is a new staging ID. Enrollment is a separate approval and must never use the production test business ID.

The existing pricing UI's Dodo-eligible checkout list can be empty with Dodo disabled. Use the independent Cashfree Sandbox function tests with an ID read from the staging price table; don't create fake Dodo mappings or switch the existing checkout.

## Hosting outline — do not execute until deployment is separately approved

1. Create a **separate Vercel project** from `perklyn-staging`, or use a clean, separately linked Vercel CLI workspace for a prebuilt deployment. Never link the artifact to the production project. Do not enable automatic Git deployment from this branch until the staging project is correctly protected.
2. Turn on Deployment Protection for deployments **including the custom domain** (team authentication, password protection, or an equivalent authenticated access layer). Give access only to named testers. If the plan can't protect `staging.perklyn.in`, keep it unpublished or use a host that can restrict the custom domain. Robots rules are not access control.
3. The reviewed local command is `pnpm build:staging`. It emits `dist-staging/.vercel/output` in Vercel Build Output v3 format. The artifact includes a staging-only CSP, `X-Robots-Tag: noindex, nofollow, noarchive`, a noindex HTML tag, and a disallow-all `robots.txt`. Production `vercel.json` and the `pnpm build` output remain separate. For a future prebuilt deploy, use `dist-staging` as the Vercel project directory and verify that its `.vercel/project.json` points to the **staging Vercel project**, not the repository's production link.
4. Add `staging.perklyn.in` only to the **separate** Vercel project, then add only the DNS record Vercel supplies for the staging subdomain. Do not change apex or `www`. Verify HTTPS and tester access before using it for provider returns.
5. Deploy the main Perklyn Edge Function and the four Cashfree functions **only** to Sandbox Supabase after approval. The new staging main and three checkout/verify endpoints should keep their gateway JWT verification; the Cashfree webhook must accept a provider request without a JWT and checks Cashfree's signature. Keep both `supabase/functions/_shared` and `supabase/functions/server` available when staging source files for the CLI. If the main function is staged under `make-server-3a123995`, keep the original `server` folder too: Cashfree imports the shared staging target from it.
6. Follow the [Cashfree Sandbox verification runbook](../supabase/CASHFREE_SANDBOX.md). Inspect browser requests for the Sandbox Supabase reference and verify both Cashfree return URLs. The normal Perklyn frontend has not been given permission to load the Cashfree checkout SDK; use a separate, protected checkout harness on a domain Cashfree approves, if needed, rather than weakening the main app's CSP. Confirm a signed webhook activates only the staging business and that duplicate deliveries do not extend paid access twice.
