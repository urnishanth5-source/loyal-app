# Signup email verification

New customer and authorization-code business accounts verify their email before account creation. Subscription customers verify their email when they return from checkout to finish the business account. Existing accounts still use phone and password; password recovery is unchanged.

## Deploy

1. Apply `20260412000000_signup_email_otp.sql` in the target database. If the CLI reports a migration-history mismatch, do not repair another migration just to apply this file. An authorized operator can apply this file in the Supabase SQL Editor in a transaction.
2. Ensure the Edge Function has the existing `RESEND_API_KEY` secret and that its `RESEND_FROM_EMAIL` address (or `welcome@perklyn.in` by default) is on a verified Resend domain. Do not put credentials in frontend configuration.
3. In Supabase Authentication settings, turn off **Allow new users to sign up** to prevent direct public Auth registration from bypassing the Perklyn signup endpoints. Keep existing sign-in methods and recovery enabled. Perklyn creates users through the server-side Admin API.
4. Coordinate deploying the updated Edge Function and publishing the updated frontend so visitors do not see the old form once the server requires a code.

Test with an email you control: check customer signup, business authorization-code signup, and paid business signup on checkout return. Verify that wrong codes fail, resending invalidates the old code, and existing accounts still sign in without an email code. Codes expire after ten minutes, with a one-minute resend cooldown and five guesses per code.
