import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { projectId, publicAnonKey } from "@/backendConfig";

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
export class ApiRequestError extends Error {
  body: unknown;
  constructor(message: string, public status?: number, public network = false, public details?: unknown) {
    super(message);
    this.name = "ApiRequestError";
    this.body = details;
  }
}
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

export async function apiRequest<T>(path: string, options: RequestInit = {}): Promise<T> {
  const { data } = await supabase.auth.getSession();
  return request<T>(path, `Bearer ${data.session?.access_token ?? publicAnonKey}`, options);
}

export const workerTokenKey = "perklyn-worker-session";
export const readWorkerToken = () => sessionStorage.getItem(workerTokenKey) ?? "";
export const setWorkerToken = (token: string) => {
  if (token) sessionStorage.setItem(workerTokenKey, token);
  else sessionStorage.removeItem(workerTokenKey);
};

const lastBusinessSignInKey = "perklyn-last-business-sign-in";
export const readBusinessSignInHint = () => {
  try { return localStorage.getItem(lastBusinessSignInKey) ?? ""; }
  catch { return ""; }
};
export const rememberBusinessSignIn = (businessId: number | string) => {
  const id = String(businessId);
  if (!/^\d{1,16}$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0) return;
  try { localStorage.setItem(lastBusinessSignInKey, id); }
  catch { /* Sign-in still works without browser storage. */ }
};

export function checkWorkerAvailability(businessId: string, signal: AbortSignal) {
  return request<{ enabled: boolean }>(`/worker/availability?businessId=${encodeURIComponent(businessId)}`, `Bearer ${publicAnonKey}`, { signal });
}

export async function workerLogin(details: { businessId: string; username: string; password: string; displayName: string }, signal: AbortSignal) {
  return request<{ token: string }>("/worker/login", `Bearer ${publicAnonKey}`, {
    method: "POST", body: JSON.stringify(details), signal,
  });
}

export function createWorkerRequest(token: string, onSessionEnded: (message: string) => void): typeof apiRequest {
  // Keep the same operation for an identical retry when the server's response is uncertain.
  const pendingOperations = new Map<string, string>();
  let useGatewayTransport = false;
  return async <T>(path: string, options: RequestInit = {}) => {
    const headers = new Headers(options.headers);
    const method = options.method?.toUpperCase() ?? "GET";
    let signature = "";
    if (method !== "GET" && path !== "/worker/session" && path !== "/billing/quote") {
      const body = typeof options.body === "string" ? JSON.parse(options.body) : {};
      const { idempotencyKey, operationId, ...input } = body ?? {};
      signature = `${method} ${path} ${JSON.stringify(input)}`;
      const supplied = headers.get("X-Worker-Operation") ?? idempotencyKey ?? operationId;
      const operation = pendingOperations.get(signature) ??
        (typeof supplied === "string" && /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(supplied)
          ? supplied : crypto.randomUUID());
      headers.set("X-Worker-Operation", operation);
      pendingOperations.set(signature, operation);
    }
    try {
      const gatewayRequest = () => {
        headers.set("X-Worker-Session", token);
        return request<T>(path, `Bearer ${publicAnonKey}`, { ...options, headers });
      };
      const result = await (useGatewayTransport ? gatewayRequest() : request<T>(path, `Worker ${token}`, { ...options, headers }).catch((error) => {
        // Only retry an explicit gateway rejection, which occurs before the Edge Function runs.
        if (error.status !== 401 || !["UNAUTHORIZED_INVALID_JWT_FORMAT", "UNAUTHORIZED_NO_AUTH_HEADER", "UNAUTHORIZED_MISSING_AUTH_HEADER"].includes(error.body?.code))
          throw error;
        useGatewayTransport = true;
        return gatewayRequest();
      }));
      if (signature) pendingOperations.delete(signature);
      return result;
    } catch (error) {
      const { status, body } = error as { status?: number; body?: { code?: string } };
      if (signature && status && status < 500 && body?.code !== "WORKER_OPERATION_SUBMITTED")
        pendingOperations.delete(signature);
      if (body?.code === "WORKER_SESSION_ENDED" || body?.code === "WORKER_BUSINESS_UNAVAILABLE")
        onSessionEnded(error instanceof Error ? error.message : "Your worker session ended. Sign in again.");
      throw error;
    }
  };
}

async function request<T>(path: string, authorization: string, options: RequestInit): Promise<T> {
  const headers = new Headers(options.headers);
  headers.set("Content-Type", "application/json");
  headers.set("Authorization", authorization);
  headers.set("X-Device-Id", deviceId());
  let response: Response;
  try {
    response = await fetch(`${apiBase}${path}`, {
      ...options,
      headers,
    });
  } catch {
    throw new ApiRequestError("Unable to reach the deployed Perklyn server. Redeploy the Supabase Edge Function from Make Settings, then try again.", undefined, true);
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
    throw new ApiRequestError("The deployed Perklyn server is out of date. Redeploy the Supabase edge function from Make Settings, then try again.", response.status, false, body);
  }
  if (!response.ok) throw new ApiRequestError(body.error ?? body.message ?? "The server request failed.", response.status, false, body);
  return body as T;
}
