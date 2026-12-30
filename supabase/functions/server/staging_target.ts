export const STAGING_PROJECT_REF = "idkjzmtcqhruydkssuai"
export const STAGING_SUPABASE_URL = `https://${STAGING_PROJECT_REF}.supabase.co`
export const STAGING_SITE_ORIGIN = "https://staging.perklyn.in"
export const MAIN_PROJECT_REF = "alndspqybhpvejbsnqnk"
export const MAIN_SUPABASE_URL = `https://${MAIN_PROJECT_REF}.supabase.co`
export const MAIN_SITE_ORIGIN = "https://www.perklyn.in"

export const isStagingSupabaseUrl = (url: string | undefined) =>
  url === STAGING_SUPABASE_URL || url === `${STAGING_SUPABASE_URL}/`

export const isMainSupabaseUrl = (url: string | undefined) =>
  url === MAIN_SUPABASE_URL || url === `${MAIN_SUPABASE_URL}/`

export const billingSiteOrigin = (url: string | undefined) =>
  isStagingSupabaseUrl(url) ? STAGING_SITE_ORIGIN : isMainSupabaseUrl(url) ? MAIN_SITE_ORIGIN : null
