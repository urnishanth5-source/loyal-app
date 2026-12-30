import { Buffer } from "node:buffer"
import { STAGING_PROJECT_REF, STAGING_SUPABASE_URL } from "../supabase/functions/server/staging_target"

export const STAGING_OUTPUT = "dist-staging/.vercel/output"
export const STAGING_KEY_NAME = "VITE_STAGING_SUPABASE_ANON_KEY"

// Anonymous calls to the existing JWT gateway need the project's legacy anon JWT.
// Check its claims without treating client-side decoding as signature verification.
export function requireStagingAnonKey(candidate: string | undefined, now = Date.now() / 1000) {
  if (!candidate) throw new Error(`${STAGING_KEY_NAME} is required for a staging build.`)
  try {
    const token = candidate.trim()
    const [header, payload] = token.split(".")
    if (!/^[\w-]+\.[\w-]+\.[\w-]{43}$/.test(token)) throw new Error()
    const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"))
    const claims = decode(payload)
    if (decode(header).alg !== "HS256" || claims.ref !== STAGING_PROJECT_REF || claims.role !== "anon" ||
        !Number.isSafeInteger(claims.exp) || claims.exp <= now) throw new Error()
    return token
  } catch {
    throw new Error(`${STAGING_KEY_NAME} must be the unexpired legacy anon key for ${STAGING_PROJECT_REF}.`)
  }
}

export function stagingVercelOutput(existingHeaders: Record<string, string>, spaPaths: string[]) {
  const stageSocket = STAGING_SUPABASE_URL.replace("https:", "wss:")
  const headers = {
    ...existingHeaders,
    "Content-Security-Policy": [
      "default-src 'self'", "script-src 'self' https://sdk.cashfree.com", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
      "font-src 'self' data: https://fonts.gstatic.com", `img-src 'self' data: blob: ${STAGING_SUPABASE_URL}`,
      `connect-src 'self' ${STAGING_SUPABASE_URL} ${stageSocket} https://sandbox.cashfree.com https://sdk.cashfree.com`, "worker-src 'self' blob:", "media-src 'self' blob:",
      "frame-src https://sdk.cashfree.com https://sandbox.cashfree.com https://payments-test.cashfree.com", "object-src 'none'", "base-uri 'self'", "frame-ancestors 'none'", "form-action 'self'", "upgrade-insecure-requests",
    ].join("; "),
    "X-Robots-Tag": "noindex, nofollow, noarchive",
  }
  return {
    version: 3,
    routes: [
      { src: "/(.*)", headers, continue: true },
      { handle: "filesystem" },
      { src: "/", dest: "/index.html" },
      { src: "/privacy-policy/?", dest: "/privacy-policy/index.html" },
      ...spaPaths.map((route) => ({ src: `${route}/?`, dest: "/index.html" })),
      { src: "/(?:api|assets|icons|delete-account)/?", status: 404 },
      { src: "/[a-z0-9][a-z0-9-]{1,38}[a-z0-9]/?", dest: "/index.html" },
    ],
  }
}
