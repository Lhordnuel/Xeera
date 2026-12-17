import { api } from "./api";

/** Begin "Connect Vaultio": asks the Xeera server for a PKCE authorize URL and follows it. */
export async function startVaultioOAuth(): Promise<void> {
  const result = await api.post<{ authorize_url: string }>("/api/integrations/vaultio/oauth/start", {});
  window.location.href = result.authorize_url;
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
