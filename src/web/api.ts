export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

// Endpoints that return 401 for bad credentials or a missing session by design.
// Any other 401 means the signed-in session expired or was revoked.
const SESSIONLESS_PATHS = new Set([
  "/api/session",
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/forgot-password",
  "/api/auth/reset-password",
  "/api/auth/password",
]);

async function throwApiError(response: Response, path: string, json: any): Promise<never> {
  const error = json?.error ?? {};
  const code = typeof error.code === "string" ? error.code : `http_${response.status}`;
  // Only a real missing/revoked session signs the user out. A wrong current
  // password also returns 401, but with code "invalid_credentials".
  if (response.status === 401 && code === "unauthorized" && !SESSIONLESS_PATHS.has(path) && typeof window !== "undefined") {
    window.dispatchEvent(new Event("xeera:unauthorized"));
  }
  throw new ApiError(
    response.status,
    code,
    typeof error.message === "string" ? error.message : `The request failed (${response.status}).`,
    error.details,
  );
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: "application/json", ...(init.headers as Record<string, string> | undefined) };
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(path, { credentials: "same-origin", ...init, headers });
  } catch {
    throw new ApiError(0, "network_error", "Could not reach the Xeera server. Check that it is running and try again.");
  }
  let json: any = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }
  if (!response.ok) await throwApiError(response, path, json);
  return (json && "data" in json ? json.data : json) as T;
}

export const api = {
  get<T>(path: string): Promise<T> {
    return request<T>(path);
  },
  post<T>(path: string, body: unknown = {}): Promise<T> {
    return request<T>(path, { method: "POST", body: JSON.stringify(body) });
  },
  patch<T>(path: string, body: unknown = {}): Promise<T> {
    return request<T>(path, { method: "PATCH", body: JSON.stringify(body) });
  },
  put<T>(path: string, body: unknown = {}): Promise<T> {
    return request<T>(path, { method: "PUT", body: JSON.stringify(body) });
  },
  delete<T>(path: string): Promise<T> {
    return request<T>(path, { method: "DELETE" });
  }
};

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "Something went wrong.";
}
