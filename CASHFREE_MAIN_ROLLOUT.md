# Cashfree Sandbox on the main Perklyn site

The main website uses Supabase project `alndspqybhpvejbsnqnk` and `https://www.perklyn.in`. The database migration was applied on this project as version `20261230000000`. Both Edge Functions have been deployed: `make-server-3a123995` keeps JWT verification enabled; `cashfree-webhook` accepts only signed Cashfree webhooks. Cashfree Sandbox checkout remains disabled until dashboard setup and a test are complete.

## Finish setup

1. In the Cashfree **Sandbox** dashboard, approve `https://www.perklyn.in` for checkout. Keep the Sandbox credentials already configured in the main Supabase Edge Function secrets.
2. Register a Sandbox webhook at `https://alndspqybhpvejbsnqnk.supabase.co/functions/v1/cashfree-webhook`. Select the current webhook version and payment success, subscription charge success/failure, and subscription status events. An unsigned dashboard test request will receive HTTP 401. Until checkout is enabled, the webhook returns HTTP 503.
3. In main Supabase Auth URL Configuration, use `https://www.perklyn.in` as the Site URL and allow the same URL as a redirect. Keep any other legitimate existing redirect URLs.
4. In Admin → Payments, save Base, Pro, and Max to publish the INR prices and features. Existing businesses keep their current access. Businesses created with the private code stay manually controlled in Admin.
5. When the webhook and domain are ready, set `CASHFREE_CHECKOUT_ENABLED=true` in the **main** project's Edge Function secrets. `CASHFREE_ENV` must remain `sandbox`. The server also requires `CASHFREE_SANDBOX_TEST_PHONE`; only that phone may start checkout. Do not put the Cashfree client secret in Vercel or the browser.
6. Test an annual Sandbox signup first, then a monthly mandate. Annual payment should grant one year after the server verifies payment. Monthly authorization alone does not grant access; the first scheduled plan charge must complete. Check webhook delivery, Admin access, and period expiry before admitting more businesses.

Do not run `supabase db push` from this repository against the main project without reconciling migration history. This repository carries the original staging migration timestamp `20260414000000`, while the equivalent migration on the main project is recorded as `20261230000000` after its existing baseline version `20261227074545`.

Old Dodo database columns and migrations remain for historical compatibility. The runtime no longer calls Dodo. No rows with a Dodo subscription ID were found in the main database audit; confirm in the Dodo dashboard before deleting any provider account or key.
