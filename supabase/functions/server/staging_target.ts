export const STAGING_PROJECT_REF = "idkjzmtcqhruydkssuai"
export const STAGING_SUPABASE_URL = `https://${STAGING_PROJECT_REF}.supabase.co`
export const STAGING_SITE_ORIGIN = "https://staging.perklyn.in"

export const isStagingSupabaseUrl = (url: string | undefined) =>
  url === STAGING_SUPABASE_URL || url === `${STAGING_SUPABASE_URL}/`
