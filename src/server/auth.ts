import type { AccountType, SessionUser } from "../shared/domain";
import { hashPassword, newId, nowIso, randomToken, sha256Hex, verifyPassword } from "./crypto";
import type { XeeraDb } from "./db";

export const SESSION_COOKIE = "xeera_session";

interface UserRow {
  id: string;
  auth_subject: string;
  email: string;
  display_name: string | null;
  password_hash: string | null;
  timezone_offset_minutes?: number | null;
  created_at: string;
}

interface SessionRow {
  id: string;
  user_id: string;
  organization_id: string;
  expires_at: string;
}

export interface MembershipRow {
  id: string;
  name: string;
  role: string;
  account_type: AccountType;
}

export interface AuthSession {
  sessionId: string;
  user: SessionUser;
  organization: { id: string; name: string };
  accountType: AccountType;
  memberships: MembershipRow[];
}

/**
 * Local development seed accounts. They are created once, only when the
 * database is empty AND seeding is explicitly enabled (XEERA_SEED_ACCOUNTS=true,
 * which the test harness sets). They are invented people at invented companies
 * on reserved .xeera.dev addresses — never real Vaultio users or customers.
 * Production deployments register real accounts instead.
 */
const SEED_ORGS = [
  { id: "a1b2c3d4-0001-4000-8000-000000000001", name: "Acme Labs", account_type: "company" as AccountType },
  { id: "a1b2c3d4-0002-4000-8000-000000000002", name: "Beta Labs", account_type: "company" as AccountType },
  { id: "a1b2c3d4-0003-4000-8000-000000000003", name: "Maya Chen — Talent", account_type: "talent" as AccountType },
] as const;

const SEED_USERS = [
  {
    id: "b1b2c3d4-0001-4000-8000-000000000001",
    email: "owner@acme.xeera.dev",
    display_name: "Avery Quinn",
    organization_id: SEED_ORGS[0].id,
    role: "owner",
  },
  {
    id: "b1b2c3d4-0002-4000-8000-000000000002",
    email: "recruiter@acme.xeera.dev",
    display_name: "Riley Shah",
    organization_id: SEED_ORGS[0].id,
    role: "recruiter",
  },
  {
    id: "b1b2c3d4-0003-4000-8000-000000000003",
    email: "owner@beta.xeera.dev",
    display_name: "Casey Brooks",
    organization_id: SEED_ORGS[1].id,
    role: "owner",
  },
  {
    id: "b1b2c3d4-0004-4000-8000-000000000004",
    email: "recruiter@beta.xeera.dev",
    display_name: "Taylor Kim",
    organization_id: SEED_ORGS[1].id,
    role: "recruiter",
  },
  {
    id: "b1b2c3d4-0005-4000-8000-000000000005",
    email: "maya@talent.xeera.dev",
    display_name: "Maya Chen",
    organization_id: SEED_ORGS[2].id,
    role: "talent",
  },
] as const;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Seed local development accounts. Created once, only when the database is
 * empty, and never recreated after a password change. Disabled by default.
 */
export async function seedLocalAccounts(db: XeeraDb, password: string): Promise<void> {
  const count = await db.get<{ count: number }>(`SELECT COUNT(*) AS count FROM users`);
  if ((count?.count ?? 0) > 0) return;
  const createdAt = nowIso();
  const passwordHash = hashPassword(password);
  await db.transaction(async () => {
    for (const org of SEED_ORGS) {
      await db.run(
        `INSERT INTO organizations (id, name, account_type, created_at) VALUES (?, ?, ?, ?)`,
        org.id,
        org.name,
        org.account_type,
        createdAt,
      );
    }
    for (const user of SEED_USERS) {
      await db.run(
        `INSERT INTO users (id, auth_subject, email, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        user.id,
        `local:${user.id}`,
        user.email,
        user.display_name,
        passwordHash,
        createdAt,
      );
      await db.run(
        `INSERT INTO organization_members (organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`,
        user.organization_id,
        user.id,
        user.role,
        createdAt,
      );
    }
  });
}

export class AuthError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 401) {
    super(message);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
  }
}

function normalizeAccountType(value: unknown): AccountType {
  return value === "talent" ? "talent" : "company";
}

export async function membershipsForUser(db: XeeraDb, userId: string): Promise<MembershipRow[]> {
  const rows = await db.all<Omit<MembershipRow, "account_type"> & { account_type: string }>(
    `SELECT o.id, o.name, o.account_type, m.role FROM organization_members m
     JOIN organizations o ON o.id = m.organization_id
     WHERE m.user_id = ? ORDER BY o.name`,
    userId,
  );
  return rows.map((row) => ({ ...row, account_type: normalizeAccountType(row.account_type) }));
}

async function createSession(
  db: XeeraDb,
  user: Pick<UserRow, "id" | "email" | "display_name"> & { timezone_offset_minutes?: number | null },
  memberships: MembershipRow[],
  active: MembershipRow,
  ttlDays: number,
): Promise<{ token: string; session: AuthSession }> {
  const token = randomToken(32);
  const sessionId = newId();
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
  await db.run(
    `INSERT INTO sessions (id, user_id, organization_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    sessionId,
    user.id,
    active.id,
    sha256Hex(token),
    expiresAt,
    createdAt,
  );
  return {
    token,
    session: {
      sessionId,
      user: {
        id: user.id,
        email: user.email,
        display_name: user.display_name ?? user.email,
        timezone_offset_minutes: user.timezone_offset_minutes ?? 0,
        organizations: memberships.map((m) => ({ id: m.id, name: m.name, role: m.role })),
      },
      organization: { id: active.id, name: active.name },
      accountType: active.account_type,
      memberships,
    },
  };
}

export async function login(
  db: XeeraDb,
  input: { email?: unknown; password?: unknown; organization_id?: unknown },
  ttlDays: number,
): Promise<{ token: string; session: AuthSession }> {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const password = typeof input.password === "string" ? input.password : "";
  if (!email || !password) throw new AuthError("invalid_credentials", "Enter your email and password.", 400);

  const user = await db.get<UserRow>(`SELECT * FROM users WHERE email = ?`, email);
  // Always run a password comparison to avoid a trivial timing oracle.
  const valid = user && user.password_hash
    ? verifyPassword(password, user.password_hash)
    : verifyPassword(password, hashPassword("not-a-real-password"));
  if (!user || !valid) throw new AuthError("invalid_credentials", "Email or password is incorrect.", 401);

  const memberships = await membershipsForUser(db, user.id);
  if (!memberships.length) throw new AuthError("no_organization", "This account has no workspace access.", 403);
  const requested = typeof input.organization_id === "string" ? input.organization_id : null;
  const active = requested ? memberships.find((m) => m.id === requested) : memberships[0];
  if (!active) throw new AuthError("forbidden", "You do not have access to that workspace.", 403);
  return createSession(db, user, memberships, active, ttlDays);
}

/**
 * Start a session for an existing user in one of their workspaces. Used by the
 * conversational onboarding flow after a Vaultio OAuth grant provisions (or
 * matches) the Xeera account; the caller sets the session cookie.
 */
export async function startSessionForUser(
  db: XeeraDb,
  input: { userId: string; organizationId: string; ttlDays: number },
): Promise<{ token: string; session: AuthSession }> {
  const user = await db.get<UserRow>(`SELECT * FROM users WHERE id = ?`, input.userId);
  if (!user) throw new AuthError("not_found", "Account not found.", 404);
  const memberships = await membershipsForUser(db, user.id);
  const active = memberships.find((m) => m.id === input.organizationId);
  if (!active) throw new AuthError("no_organization", "This account has no workspace access.", 403);
  return createSession(db, user, memberships, active, input.ttlDays);
}

export async function register(
  db: XeeraDb,
  input: {
    email?: unknown;
    password?: unknown;
    display_name?: unknown;
    account_type?: unknown;
    company_name?: unknown;
  },
  ttlDays: number,
): Promise<{ token: string; session: AuthSession }> {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  const password = typeof input.password === "string" ? input.password : "";
  const displayName = typeof input.display_name === "string" ? input.display_name.trim() : "";
  const accountType: AccountType = input.account_type === "talent" ? "talent" : "company";
  const companyName = typeof input.company_name === "string" ? input.company_name.trim() : "";

  if (!EMAIL_RE.test(email) || email.length > 254) {
    throw new AuthError("validation_error", "Enter a valid email address.", 400);
  }
  if (password.length < 8 || password.length > 200) {
    throw new AuthError("validation_error", "Password must be between 8 and 200 characters.", 400);
  }
  if (displayName.length < 1 || displayName.length > 120) {
    throw new AuthError("validation_error", "Enter your name (up to 120 characters).", 400);
  }
  if (accountType === "company" && (companyName.length < 2 || companyName.length > 120)) {
    throw new AuthError("validation_error", "Enter your company name (2–120 characters).", 400);
  }
  if (await db.get<{ id: string }>(`SELECT id FROM users WHERE email = ?`, email)) {
    throw new AuthError("email_taken", "An account with that email already exists. Sign in instead.", 409);
  }

  const createdAt = nowIso();
  const userId = newId();
  const organizationId = newId();
  const organizationName = accountType === "talent" ? `${displayName} — Talent` : companyName;
  const role = accountType === "talent" ? "talent" : "owner";
  const passwordHash = hashPassword(password);

  await db.transaction(async () => {
    await db.run(`INSERT INTO organizations (id, name, account_type, created_at) VALUES (?, ?, ?, ?)`, organizationId, organizationName, accountType, createdAt);
    await db.run(
      `INSERT INTO users (id, auth_subject, email, display_name, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
      userId,
      `local:${userId}`,
      email,
      displayName,
      passwordHash,
      createdAt,
    );
    await db.run(
      `INSERT INTO organization_members (organization_id, user_id, role, created_at) VALUES (?, ?, ?, ?)`,
      organizationId,
      userId,
      role,
      createdAt,
    );
  });

  const memberships: MembershipRow[] = [{ id: organizationId, name: organizationName, role, account_type: accountType }];
  return createSession(db, { id: userId, email, display_name: displayName }, memberships, memberships[0], ttlDays);
}

export async function readSession(db: XeeraDb, token: string | undefined | null): Promise<AuthSession | null> {
  if (!token) return null;
  const row = await db.get<SessionRow & { email: string; display_name: string | null; timezone_offset_minutes: number | null }>(
    `SELECT s.id, s.user_id, s.organization_id, s.expires_at, u.email, u.display_name, u.timezone_offset_minutes
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ?`,
    sha256Hex(token),
  );
  if (!row) return null;
  if (Date.parse(row.expires_at) <= Date.now()) {
    await db.run(`DELETE FROM sessions WHERE id = ?`, row.id);
    return null;
  }
  const memberships = await membershipsForUser(db, row.user_id);
  const active = memberships.find((m) => m.id === row.organization_id);
  if (!active) {
    // Membership removed while the session was alive: fail closed.
    await db.run(`DELETE FROM sessions WHERE id = ?`, row.id);
    return null;
  }
  return {
    sessionId: row.id,
    user: {
      id: row.user_id,
      email: row.email,
      display_name: row.display_name ?? row.email,
      timezone_offset_minutes: row.timezone_offset_minutes ?? 0,
      organizations: memberships.map((m) => ({ id: m.id, name: m.name, role: m.role })),
    },
    organization: { id: active.id, name: active.name },
    accountType: active.account_type,
    memberships,
  };
}

export async function switchOrganization(db: XeeraDb, session: AuthSession, organizationId: unknown): Promise<AuthSession> {
  if (typeof organizationId !== "string") throw new AuthError("validation_error", "organization_id is required.", 400);
  const membership = session.memberships.find((m) => m.id === organizationId);
  if (!membership) throw new AuthError("forbidden", "You do not have access to that workspace.", 403);
  await db.run(`UPDATE sessions SET organization_id = ? WHERE id = ?`, membership.id, session.sessionId);
  return {
    ...session,
    organization: { id: membership.id, name: membership.name },
    accountType: membership.account_type,
  };
}

export async function logout(db: XeeraDb, sessionId: string): Promise<void> {
  await db.run(`DELETE FROM sessions WHERE id = ?`, sessionId);
}

export async function updateDisplayName(db: XeeraDb, userId: string, displayName: unknown): Promise<string> {
  const clean = typeof displayName === "string" ? displayName.trim() : "";
  if (clean.length < 1 || clean.length > 120) {
    throw new AuthError("validation_error", "Enter your name (up to 120 characters).", 400);
  }
  await db.run(`UPDATE users SET display_name = ? WHERE id = ?`, clean, userId);
  return clean;
}

/** Store the browser's UTC offset (minutes east of UTC) for local-time scheduling (morning brief). */
export async function updateTimezoneOffset(db: XeeraDb, userId: string, value: unknown): Promise<number> {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < -840 || parsed > 840) {
    throw new AuthError("validation_error", "timezone_offset_minutes must be an integer between -840 and 840.", 400);
  }
  await db.run(`UPDATE users SET timezone_offset_minutes = ? WHERE id = ?`, parsed, userId);
  return parsed;
}

/**
 * Change the signed-in user's password. Verifies the current password, stores
 * the new scrypt hash, and revokes every other session for that user while
 * keeping the current session alive.
 */
export async function changePassword(
  db: XeeraDb,
  userId: string,
  sessionId: string,
  input: { current_password?: unknown; new_password?: unknown },
): Promise<void> {
  const current = typeof input.current_password === "string" ? input.current_password : "";
  const next = typeof input.new_password === "string" ? input.new_password : "";
  if (!current) throw new AuthError("validation_error", "Enter your current password.", 400);
  if (next.length < 8 || next.length > 200) {
    throw new AuthError("validation_error", "New password must be between 8 and 200 characters.", 400);
  }
  const user = await db.get<UserRow>(`SELECT * FROM users WHERE id = ?`, userId);
  if (!user) throw new AuthError("unauthorized", "Sign in to continue.", 401);
  if (!user.password_hash || !verifyPassword(current, user.password_hash)) {
    throw new AuthError("invalid_credentials", "Current password is incorrect.", 401);
  }
  const passwordHash = hashPassword(next);
  await db.transaction(async () => {
    await db.run(`UPDATE users SET password_hash = ? WHERE id = ?`, passwordHash, userId);
    await db.run(`DELETE FROM sessions WHERE user_id = ? AND id <> ?`, userId, sessionId);
  });
}

export const PASSWORD_RESET_TTL_MINUTES = 30;

/**
 * Create a one-time password reset token for an account. Returns null when the
 * email is unknown so callers can respond with a generic message (no account
 * enumeration). Only the SHA-256 hash of the token is stored.
 */
export async function createPasswordReset(
  db: XeeraDb,
  input: { email?: unknown },
): Promise<{ token: string; email: string; display_name: string } | null> {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email)) throw new AuthError("validation_error", "Enter a valid email address.", 400);
  const user = await db.get<UserRow>(`SELECT * FROM users WHERE email = ?`, email);
  if (!user) return null;
  const token = randomToken(32);
  const createdAt = nowIso();
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MINUTES * 60 * 1000).toISOString();
  await db.transaction(async () => {
    await db.run(`DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL`, user.id);
    await db.run(
      `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`,
      newId(),
      user.id,
      sha256Hex(token),
      expiresAt,
      createdAt,
    );
  });
  return { token, email: user.email, display_name: user.display_name ?? user.email };
}

/**
 * Consume a one-time reset token and set a new password. Every existing session
 * for the account is revoked so a stolen session cannot survive a reset.
 */
export async function resetPassword(db: XeeraDb, input: { token?: unknown; new_password?: unknown }): Promise<{ email: string }> {
  const token = typeof input.token === "string" ? input.token.trim() : "";
  const next = typeof input.new_password === "string" ? input.new_password : "";
  if (!token) throw new AuthError("validation_error", "The reset link is missing its token.", 400);
  if (next.length < 8 || next.length > 200) {
    throw new AuthError("validation_error", "New password must be between 8 and 200 characters.", 400);
  }
  const invalid = () => new AuthError("invalid_token", "This reset link is invalid or has expired. Request a new one.", 400);
  const row = await db.get<{ id: string; user_id: string; expires_at: string; used_at: string | null }>(
    `SELECT id, user_id, expires_at, used_at FROM password_reset_tokens WHERE token_hash = ?`,
    sha256Hex(token),
  );
  if (!row || row.used_at || Date.parse(row.expires_at) <= Date.now()) throw invalid();
  const user = await db.get<UserRow>(`SELECT * FROM users WHERE id = ?`, row.user_id);
  if (!user) throw invalid();
  const passwordHash = hashPassword(next);
  const timestamp = nowIso();
  await db.transaction(async () => {
    const updated = await db.run(`UPDATE password_reset_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL`, timestamp, row.id);
    if (updated.changes !== 1) throw invalid();
    await db.run(`UPDATE users SET password_hash = ? WHERE id = ?`, passwordHash, user.id);
    await db.run(`DELETE FROM sessions WHERE user_id = ?`, user.id);
    await db.run(`DELETE FROM password_reset_tokens WHERE user_id = ? AND id <> ?`, user.id, row.id);
  });
  return { email: user.email };
}
