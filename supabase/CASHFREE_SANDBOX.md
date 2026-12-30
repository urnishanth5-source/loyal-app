# Cashfree Sandbox rollout — approval required

The four deployable entry points are under `supabase/functions/`; they import `_shared/cashfree.ts`. They only use `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET` and `CASHFREE_ENV=sandbox` from Edge Function secrets. Sandbox mode is hardcoded on the provider endpoint as a second safeguard. No UI or pricing changes are required. Don't share credentials or use real financial instruments.

## Identify a dedicated business (read-only)

Use the Supabase SQL Editor for project `alndspqybhpvejbsnqnk`. This only lists *candidates*. An exempt account can still be a real customer: select a business you created and control, never an existing customer's business. Don't share the full result publicly.

```sql
select s.business_id, b.value->>'name' as business_name, s.created_at
from public.business_subscriptions s
join public.kv_store_3a123995 b
  on b.key = 'business:' || s.business_id
 and b.value->>'_ownerId' = s.owner_user_id::text
where s.signup_method = 'code' and s.status = 'exempt'
  and not s.payment_required and s.current_period_end is null
  and s.access_override = 'none'
  and s.razorpay_subscription_id is null and s.dodo_subscription_id is null
  and not exists (select 1 from public.dodo_checkout_attempts a where a.business_subscription_id = s.id)
  and not exists (select 1 from public.business_subscriptions other where other.owner_user_id = s.owner_user_id and other.id <> s.id)
order by s.created_at desc;
```

If you can't confirm any row is yours and used only for tests, use Perklyn's **Business → Create an account → Authorization code** path with an email and Indian mobile number you control that aren't used by another business account. Use the existing authorization code privately, complete email verification if prompted, and name the business clearly (for example, `Cashfree Sandbox Test`). Don't go through Dodo checkout. Complete the business setup, rerun the query, and match the exact name. Send just the test business ID and explicit approval before enrollment or deployment. A second separately owned test business is useful to exercise both checkout types without replacing the first test business's paid period or mandate.

## Deploy after approval, not before

1. From Windows PowerShell in the latest export, run `npx.cmd --yes supabase@latest login` and `npx.cmd --yes supabase@latest functions list --remote=alndspqybhpvejbsnqnk`. If any of the four names already exist remotely, first compare/back up their sources. Don't deploy over an unknown integration. Record the current JWT verification setting of `make-server-3a123995` in the Supabase dashboard so it stays unchanged.
2. Apply the new `supabase/migrations/20260413000000_cashfree_sandbox.sql` in a transaction in the SQL Editor, after verifying that it has not already been applied. Don't use `db push` or `migration repair` to work around the project's unrelated history mismatch. This migration creates no enrollment, prices or payments.
3. Stage the source and deploy the exact function names. The business endpoints keep gateway verification and independently verify the owner token via Supabase Auth. The webhook intentionally skips the gateway JWT check and independently verifies Cashfree's signature.

```powershell
& {
  $project = 'alndspqybhpvejbsnqnk'
  $names = @('create-cashfree-order','create-cashfree-subscription','verify-cashfree-payment','cashfree-webhook')
  $stage = Join-Path $env:TEMP ('perklyn-cashfree-' + [guid]::NewGuid().ToString('N'))
  $dest = Join-Path $stage 'supabase\functions'
  New-Item -ItemType Directory -Path $dest -Force -ErrorAction Stop | Out-Null
  foreach ($name in ($names + '_shared')) {
    Copy-Item -LiteralPath "supabase\functions\$name" -Destination $dest -Recurse -ErrorAction Stop
  }
  Copy-Item -LiteralPath 'supabase\functions\server' -Destination (Join-Path $dest 'make-server-3a123995') -Recurse -ErrorAction Stop
  $mainJwt = (Read-Host 'Enter the CURRENT gateway JWT setting of make-server-3a123995 (true or false)').Trim().ToLowerInvariant()
  if ($mainJwt -notin @('true','false')) { throw 'No deployment: expected true or false.' }
  @"
project_id = "perklyn-cashfree-sandbox"

[functions.make-server-3a123995]
entrypoint = "./functions/make-server-3a123995/index.tsx"
verify_jwt = $mainJwt

[functions.cashfree-webhook]
verify_jwt = false
"@ | Set-Content (Join-Path $stage 'supabase\config.toml') -Encoding ascii -ErrorAction Stop
  foreach ($name in $names) {
    $jwtFlags = @()
    if ($name -eq 'cashfree-webhook') { $jwtFlags = @('--no-verify-jwt') }
    npx.cmd --yes supabase@latest functions deploy $name "--remote=$project" --use-api --workdir "$stage" @jwtFlags
    if ($LASTEXITCODE -ne 0) { throw "Deployment stopped at $name." }
  }
  $mainFlags = @()
  if ($mainJwt -eq 'false') { $mainFlags = @('--no-verify-jwt') }
  npx.cmd --yes supabase@latest functions deploy make-server-3a123995 "--remote=$project" --use-api --workdir "$stage" @mainFlags
  if ($LASTEXITCODE -ne 0) { throw 'Main server deploy failed; do not enroll the test business yet.' }
  npx.cmd --yes supabase@latest functions list "--remote=$project"
}
```

The main server deployment is needed for paid-period expiry on enrolled test businesses. It does not switch Dodo traffic to Cashfree. No frontend deployment is necessary for this step.

4. On the **Cashfree Sandbox** dashboard, configure Payment Gateway payment successes and Subscriptions `SUBSCRIPTION_PAYMENT_SUCCESS` and `SUBSCRIPTION_STATUS_CHANGED` to this URL, selecting webhook format `2026-01-01` where supported:

```
https://alndspqybhpvejbsnqnk.supabase.co/functions/v1/cashfree-webhook
```

5. Only after all deploys succeed and the test owner is approved, run `select public.perklyn_allow_cashfree_sandbox_business(<approved_business_id>);` in the SQL Editor, replacing the placeholder with the numeric ID. The function verifies that the account is code-created and never billed, places only that test account in payment-required status, and blocks Dodo checkout on that row. Do **not** enroll a real business.

## Verify in Sandbox

List the published INR prices without changing them:

```sql
select p.id, t.name, p.interval, p.amount_paise, p.currency
from public.subscription_tier_prices p
join public.subscription_tiers t on t.id = p.tier_id
where t.published and t.archived_at is null
  and p.published_at <= now() and p.retired_at is null and p.currency = 'INR'
order by t.name, p.interval;
```

Use a dedicated business owner's **access token**, not a service-role token. The JWT keeps its normal short lifetime; use a new test login if it expires. From PowerShell:

```powershell
$base = 'https://alndspqybhpvejbsnqnk.supabase.co/functions/v1'
$businessId = [long](Read-Host 'Approved test business ID')
$priceId = Read-Host 'Published INR price ID (monthly is required for recurring)'
$anonKey = Read-Host 'Supabase public anon API key (not the service-role key)'
$phone = Read-Host 'Test owner phone including country code'
$password = [System.Net.NetworkCredential]::new('', (Read-Host 'Test owner password' -AsSecureString)).Password
try {
  $loginBody = @{ role = 'business'; phone = ($phone -replace '\D',''); password = $password } | ConvertTo-Json
  $login = Invoke-RestMethod -Method Post -Uri "$base/make-server-3a123995/login" `
    -Headers @{ apikey = $anonKey; Authorization = "Bearer $anonKey" } -ContentType 'application/json' -Body $loginBody
  $jwt = $login.accessToken
  if (-not $jwt) { throw 'Perklyn did not return a test owner access token.' }
} finally {
  Remove-Variable password,loginBody,login -ErrorAction SilentlyContinue
}
$headers = @{ apikey = $anonKey; Authorization = "Bearer $jwt" }
$requestId = [guid]::NewGuid().ToString()
$body = @{ businessId = $businessId; tierPriceId = $priceId; requestId = $requestId } | ConvertTo-Json
$endpoint = 'create-cashfree-order' # use 'create-cashfree-subscription' for the separate recurring test
$checkout = Invoke-RestMethod -Method Post -Uri "$base/$endpoint" -Headers $headers -ContentType 'application/json' -Body $body
$checkout | Select-Object environment,checkoutId,merchantId,kind,amountPaise,currency,interval,status
```

Use the returned `$checkout.sessionId` only in a private test page on an approved Sandbox checkout domain with Cashfree JS v3 (`https://sdk.cashfree.com/js/v3/cashfree.js`). Never put the owner token or API secrets into this page. Initialize `Cashfree({ mode: "sandbox" })` and from a user-click handler invoke `cashfree.checkout({ paymentSessionId: session, redirectTarget: "_self" })` for an order or `cashfree.subscriptionsCheckout({ subsSessionId: session, redirectTarget: "_self" })` for a mandate. Use Cashfree's documented Sandbox simulator. The ₹1 temporary refundable test mandate authorization is not a Perklyn price or a paid subscription period. The first automatic monthly charge is scheduled one day after checkout creation; mandate approval alone grants no access.

After payment (or a successful scheduled test charge), run:

```powershell
$verify = @{ businessId = $businessId; checkoutId = $checkout.checkoutId } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$base/verify-cashfree-payment" -Headers $headers -ContentType 'application/json' -Body $verify
```

- Before payment, verification must not create a paid period. Confirm repeated identical creates use the same `$requestId` and checkout, unauthorized/non-enrolled calls fail, monthly recurring rejects annual, and an unsigned webhook POST is rejected.
- After a prepaid payment, verify `status: paid` and the calendar month/year expiry. There must be no mandate. After the recurring charge, verify one paid month, request a Sandbox webhook redelivery, and confirm expiry is unchanged. Test at least one more scheduled successful recurring charge to confirm the expiry advances. Authorizations, failed payments and unsigned payloads must never grant access.
- Confirm the `business_subscriptions` row of only the designated test business is updated; do not perform a payment on any real account. Inspect `cashfree_sandbox_payments` and `cashfree_sandbox_webhooks` in SQL Editor for one payment record per Cashfree payment ID. Clear the test owner token from your shell when finished: `Remove-Variable jwt,headers`.
- Cancel the test mandate from the **Cashfree Sandbox** dashboard after verification. Closing the mandate keeps already-paid test access only until its expiry. Refunds and disputes are not automated by this Sandbox step.

If provider creation times out, retry with the same request ID within the checkout creation window. For an unresolved checkout, compare the stored merchant ID with the Cashfree Sandbox dashboard. Never clear it or start another charge until its provider state is known. A missing or refused physical test charge is not evidence of a successful live integration.
