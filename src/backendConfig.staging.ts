import { STAGING_PROJECT_REF } from "../supabase/functions/server/staging_target"

declare const __PERKLYN_STAGING_ANON_KEY__: string

export const projectId = STAGING_PROJECT_REF
export const publicAnonKey = __PERKLYN_STAGING_ANON_KEY__
