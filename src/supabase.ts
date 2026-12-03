import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { projectId, publicAnonKey } from "../utils/supabase/info";

const globalSupabase = globalThis as unknown as {
  loyaltyHubSupabase?: SupabaseClient;
};

export const supabase = globalSupabase.loyaltyHubSupabase ?? createClient(
  `https://${projectId}.supabase.co`,
  publicAnonKey,
  {
    auth: {
      storageKey: "loyaltyhub-auth-token",
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  },
);

globalSupabase.loyaltyHubSupabase = supabase;

const apiBase = `https://${projectId}.supabase.co/functions/v1/make-server-3a123995`;
const deviceStorageKey = "perklyn-device-id";
let fallbackDeviceId = crypto.randomUUID();

const deviceId = () => {
  try {
    const stored = window.localStorage.getItem(deviceStorageKey);
    if (
      stored &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        stored,
      )
    )
      return stored;
    const created = crypto.randomUUID();
    window.localStorage.setItem(deviceStorageKey, created);
    fallbackDeviceId = created;
    return created;
  } catch {
    return fallbackDeviceId;
  }
};

export class ApiRequestError extends Error {
  status: number;
  code: string;
  network: boolean;
  details: unknown;

  constructor(message: string, options: { status?: number; code?: string; network?: boolean; details?: unknown } = {}) {
    super(message);
    this.name = "ApiRequestError";
    this.status = options.status ?? 0;
    this.code = options.code ?? "";
    this.network = options.network === true;
    this.details = options.details;
  }
}

export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const { data } = await supabase.auth.getSession();
  let response: Response;
  try {
    response = await fetch(`${apiBase}${path}`, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${data.session?.access_token ?? publicAnonKey}`,
        "X-Device-Id": deviceId(),
        ...(options.headers ?? {}),
      },
    });
  } catch {
    throw new ApiRequestError("Unable to reach the deployed Perklyn server.", {
      code: "NETWORK_UNAVAILABLE",
      network: true,
    });
  }
  const responseText = await response.text();
  const body = (() => {
    try {
      return JSON.parse(responseText);
    } catch {
      return {};
    }
  })();
  if (
    (response.status === 404 && (body.code === "NOT_FOUND" || responseText.includes("Not Found"))) ||
    (response.status === 520 && responseText.includes("Origin is disallowed"))
  ) {
    throw new Error("The deployed Perklyn server is out of date. Redeploy the Supabase edge function from Make Settings, then try again.");
  }
  if (!response.ok) {
    throw new ApiRequestError(body.error ?? "The server request failed.", {
      status: response.status,
      code: String(body.code ?? ""),
      details: body,
    });
  }
  return body as T;
}
