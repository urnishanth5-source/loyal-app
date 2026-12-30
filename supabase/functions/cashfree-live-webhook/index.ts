import { createClient } from "jsr:@supabase/supabase-js@2.49.8"
import { cashfreeLiveWebhook } from "../server/cashfree_live.ts"

Deno.serve((request) => cashfreeLiveWebhook(request, () => createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { autoRefreshToken: false, persistSession: false } },
)))
