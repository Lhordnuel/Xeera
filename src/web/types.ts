export interface SessionInfo {
  user: {
    id: string;
    email: string;
    display_name: string;
    organizations: Array<{ id: string; name: string; role: string }>;
  };
  organization: { id: string; name: string };
  account_type: "company" | "talent";
  memberships: Array<{ id: string; name: string; role: string; account_type: "company" | "talent" }>;
}
