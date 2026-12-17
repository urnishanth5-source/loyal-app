# Dodo Payments rollout

Perklyn uses Dodo for business subscriptions and the one-time $0 business signup. POS payments, refunds, loyalty and other business workflows are unchanged.

1. Verify in the Razorpay dashboard and Supabase that no Razorpay payments, mandates or settlements are outstanding. Stop if the audit finds any; removing Razorpay code does not cancel a mandate. Do not delete the old subscription or webhook tables.
2. Use a separate Supabase project/branch and Vercel staging frontend for Dodo test mode. Point the staging frontend at that Supabase backend using the project’s existing Supabase connection workflow. Test checkout is intentionally blocked against the production project and domain. Apply the existing subscription migrations if needed, then apply `20260401000000_dodo_business_subscriptions.sql` and `20260402000000_dodo_free_business_signup.sql`. Do not apply unrelated pending migrations as part of this cutover.
3. Configure these **Supabase Edge Function secrets**, not Vite variables:

   | Name | Purpose |
   | --- | --- |
   | `DODO_API_KEY` | API key for the current Dodo environment |
   | `DODO_PAYMENTS_WEBHOOK_SECRET` | Signing key from the webhook endpoint in that environment |
   | `DODO_PAYMENTS_MODE` | `test` (default) or `live` |
   | `DODO_APP_ORIGIN` | Trusted HTTPS staging origin or `https://www.perklyn.in` |
   | `DODO_CHECKOUT_ENABLED` | Leave unset/false until ready; set `true` to accept new checkouts |
   | `DODO_FREE_PRODUCT_ID` | One-time fixed $0 USD Dodo product for staging; live defaults to `pdt_0NuFwrnIrhVTFfaqJBtOO` |

   Add the staging web origin to `ALLOWED_ORIGINS` if it is not already allowed.
4. Deploy `make-server-3a123995` from `supabase/functions/server`. Configure Dodo to send webhooks to `https://<project-ref>.supabase.co/functions/v1/make-server-3a123995/payments/dodo/webhook`. Dodo does not send a Supabase JWT. Use the deployment configuration that lets the existing Edge Function receive external signed webhooks; if using CLI, deploy `make-server-3a123995` with `--no-verify-jwt`. Confirm the webhook returns 401 without a valid Dodo signature, and confirm user and admin routes still reject unauthenticated requests. Subscribe to payment succeeded/failed and the subscription lifecycle events listed in `dodo.ts`.
5. Configure six USD recurring products in Dodo with no trial or discount and no adaptive currency conversion. Add the product metadata `perklyn_plan` (`starter`, `pro`, or `max`) and `perklyn_interval` (`monthly` or `annual`) to each product; use exactly one non-archived product per pair. The fixed amounts on `/pricing` are Starter $20/$200, Pro $40/$400, and Max $70/$700 (monthly/annual). In `/admin` → **Payments**, click **Link Dodo products** to verify all six against the fixed catalog and register their mappings. There is no price editor. Check connection status and test the Dodo tax presentation before launch. Configure the portal for receipts and payment methods; disable portal plan changes so Perklyn can schedule those for the next renewal.
6. Enable staging checkout and run monthly and annual paid signup, existing-business checkout, return without payment, failed payment, delayed/replayed webhook, plan change, period-end cancellation, and payment-method recovery. Complete a $0 checkout, set a password on return, and confirm that the resulting account can use billing, accounts, loyalty and the other business features without a recurring subscription. Check code signup, grandfathered and admin override access, and POS/loyalty smoke tests. For a signup that did not finish after a successful checkout, use the paid-unfinished list in `/admin` to correlate the Dodo receipt; never ask the buyer to pay again.
7. Repeat product mapping and webhook configuration in live mode on `alndspqybhpvejbsnqnk`. Apply the Dodo migration and deploy the updated Edge Function and Vercel frontend in the same cutover window. Enable live checkout only after readiness checks and perform an approved live smoke test. Disable the obsolete Razorpay webhook and remove its secrets from settings after the audit. If new checkout needs to stop, set `DODO_CHECKOUT_ENABLED=false` but keep the Dodo webhook and verification endpoints running to fulfill in-flight payments.

An ambiguous provider error during checkout creation remains blocked until support verifies whether Dodo created a session, using the attempt ID and provider metadata. Do not clear an ambiguous attempt or a paid attempt to allow another purchase until that check is complete.
