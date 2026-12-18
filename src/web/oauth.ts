import { api } from "./api";
import type { DiscoveryOAuthStart } from "./types";

const POST_OAUTH_VIEW_KEY = "xeera:post_oauth_view";

/**
 * Begin "Connect Vaultio" for a signed-in workspace: asks the Xeera server for
 * a PKCE authorize URL and follows it. `returnView` is restored when Vaultio
 * redirects back, so connecting from Settings returns to Settings.
 */
export async function startVaultioOAuth(returnView?: "chat" | "settings"): Promise<void> {
  if (returnView) {
    try { window.sessionStorage.setItem(POST_OAUTH_VIEW_KEY, returnView); } catch { /* ignore */ }
  }
  const result = await api.post<{ authorize_url: string }>("/api/integrations/vaultio/oauth/start", {});
  window.location.href = result.authorize_url;
}

export function consumePostOAuthView(): "chat" | "settings" | null {
  try {
    const value = window.sessionStorage.getItem(POST_OAUTH_VIEW_KEY);
    window.sessionStorage.removeItem(POST_OAUTH_VIEW_KEY);
    return value === "settings" || value === "chat" ? value : null;
  } catch {
    return null;
  }
}

/**
 * Begin "Continue with Vaultio" from the sign-in screen. Uses the dedicated
 * sign-in OAuth flow, which provisions or links the Xeera account and starts a
 * session without importing a discovery conversation.
 */
export async function startVaultioSignIn(kind: "signin" | "signup" = "signin"): Promise<void> {
  const result = await api.post<DiscoveryOAuthStart>("/api/auth/vaultio/start", {});
  window.location.href = kind === "signup" ? result.signup_url : result.authorize_url;
}

/**
 * Turn raw OAuth callback reasons into plain-language guidance. Shared by the
 * sign-in screen, discovery chat and the signed-in workspace.
 */
export function friendlyOAuthError(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const reason = raw.replace(/^vaultio connection failed:\s*/i, "").trim().toLowerCase();
  if (reason === "access_denied") {
    return "Vaultio access wasn't approved, so nothing was changed. Try again whenever you're ready.";
  }
  if (reason === "state_expired" || reason === "invalid_state") {
    return "That connection link expired or was already used. Start again below.";
  }
  if (reason === "account_type_mismatch" || reason === "integration_account_type_mismatch") {
    return "That Vaultio account is a different type than this Xeera workspace (company vs talent). Use a matching Vaultio account, or sign out and create the right workspace.";
  }
  if (reason === "integration_missing_scope" || reason === "missing_scope") {
    return "Vaultio approved the connection but didn't grant all the read permissions Xeera needs. Try again and approve every permission on the Vaultio screen.";
  }
  if (reason === "token_rejected" || reason === "token_exchange_failed" || reason === "provider_error" || reason === "provider_unavailable" || reason === "provider_schema" || reason === "connect_failed" || reason === "missing_code" || reason === "state_unreadable" || reason === "invalid_account") {
    return "Vaultio couldn't complete the connection just now. Nothing was changed — try again below.";
  }
  if (reason.startsWith("integration_")) {
    return "Vaultio approved the connection, but Xeera couldn't finish linking it. Nothing was lost — try again below.";
  }
  return "The Vaultio connection didn't complete. You can try again below.";
}

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

export function formatTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}
