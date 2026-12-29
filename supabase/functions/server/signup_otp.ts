const encoder = new TextEncoder()
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i

export class SignupOtpError extends Error {
  constructor(message: string, readonly status: 400 | 429 | 503 = 400) {
    super(message)
  }
}

export function signupOtpIdentity(roleValue: unknown, phoneValue: unknown, emailValue: unknown, device: string) {
  const role = String(roleValue ?? "")
  const phone = String(phoneValue ?? "").replace(/\D/g, "")
  const email = String(emailValue ?? "").trim().toLowerCase()
  if ((role !== "customer" && role !== "business") || !/^\d{10,15}$/.test(phone) ||
    email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !uuid.test(device))
    throw new SignupOtpError("Enter a valid email address and phone number before requesting a code.")
  return { role, phone, email, device }
}

type Identity = ReturnType<typeof signupOtpIdentity>

async function digest(label: string, ...parts: string[]) {
  const secret = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
  if (!secret) throw new SignupOtpError("Signup verification is temporarily unavailable.", 503)
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(["perklyn-signup-code-v1", label, ...parts])))
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("")
}

async function challengeParams(identity: Identity, challenge: string, code: string) {
  const { role, phone, email, device } = identity
  const [emailKey, scope, codeDigest] = await Promise.all([
    digest("email", email),
    digest("scope", role, phone, email, device),
    digest("code", challenge, code),
  ])
  return { p_email_key: emailKey, p_challenge: challenge, p_scope: scope, p_digest: codeDigest }
}

function randomCode() {
  const value = new Uint32Array(1)
  do crypto.getRandomValues(value)
  while (value[0] >= 4_294_000_000)
  return String(value[0] % 1_000_000).padStart(6, "0")
}

type RpcClient = { rpc: (name: string, args: Record<string, string>) => PromiseLike<{ data: unknown; error: unknown }> }

export async function sendSignupOtp(db: RpcClient, identity: Identity) {
  const apiKey = Deno.env.get("RESEND_API_KEY")?.trim()
  if (!apiKey) throw new SignupOtpError("Signup email delivery is temporarily unavailable.", 503)
  const from = Deno.env.get("RESEND_FROM_EMAIL")?.trim() || "Perklyn <welcome@perklyn.in>"
  const challengeId = crypto.randomUUID()
  const code = randomCode()
  const { data, error } = await db.rpc("perklyn_issue_signup_email_code", await challengeParams(identity, challengeId, code))
  if (error) throw new SignupOtpError("Signup verification is temporarily unavailable.", 503)
  if (data !== true) throw new SignupOtpError("Wait a minute before requesting another code.", 429)

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      from,
      to: [identity.email],
      subject: "Your Perklyn signup code",
      text: `Your Perklyn signup code is ${code}. It expires in 10 minutes. If you didn't request this code, ignore this email.`,
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => null)
  if (!response?.ok) {
    console.error("Signup email delivery failed", response?.status ?? "network")
    throw new SignupOtpError("Could not send the email code. Try again in a minute.", 503)
  }
  return { challengeId, resendAfterSeconds: 60 }
}

export async function requireSignupOtp(db: RpcClient, identity: Identity, id: unknown, token: unknown) {
  if (typeof id !== "string" || !uuid.test(id) || typeof token !== "string" || !/^\d{6}$/.test(token))
    throw new SignupOtpError("Request and enter your 6-digit email code to create an account.")
  const { data, error } = await db.rpc("perklyn_consume_signup_email_code", await challengeParams(identity, id, token))
  if (error) throw new SignupOtpError("Signup verification is temporarily unavailable.", 503)
  if (data === "ok") return
  if (data === "invalid") throw new SignupOtpError("The email code is incorrect. Check it and try again.")
  if (data === "locked") throw new SignupOtpError("Too many incorrect codes. Request a new email code.", 429)
  throw new SignupOtpError("This email code is no longer valid. Request a new code.")
}
