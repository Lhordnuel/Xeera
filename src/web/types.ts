export interface SessionInfo {
  user: {
    id: string;
    email: string;
    display_name: string;
    timezone_offset_minutes?: number;
    organizations: Array<{ id: string; name: string; role: string }>;
  };
  organization: { id: string; name: string };
  account_type: "company" | "talent";
  memberships: Array<{ id: string; name: string; role: string; account_type: "company" | "talent" }>;
}

export interface DiscoveryMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

export interface DiscoveryView {
  messages: DiscoveryMessage[];
  remaining: number;
  limit: number;
  window_hours: number;
  limit_reached: boolean;
  resets_at: string | null;
  connect: { show: boolean; reason: "ready" | "limit" | null };
}

export interface DiscoveryOAuthStart {
  authorize_url: string;
  signup_url: string;
  signin_url: string;
  expires_at: string;
}
