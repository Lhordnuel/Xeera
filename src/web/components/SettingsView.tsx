import { useEffect, useState, type FormEvent } from "react";
import type { ActivityEvent, IntegrationView, ScheduleCadence, ScheduleKind, ScheduleView, UserMemoryKind, UserMemoryView } from "../../shared/domain";
import { api, errorMessage } from "../api";
import { formatWhen, startVaultioOAuth } from "../oauth";
import type { SessionInfo } from "../types";
import { StatusPill } from "./cards";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const KIND_LABEL: Record<ScheduleKind, string> = {
  job_scan: "Job scan",
  evidence_check: "Evidence check",
  reminder: "Reminder",
  morning_brief: "Morning brief",
};

const MEMORY_KIND_LABEL: Record<UserMemoryKind, string> = {
  preference: "Preference",
  fact: "Fact",
  opinion: "Opinion",
  goal: "Goal",
  style: "Style",
};

function cadenceText(schedule: Pick<ScheduleView, "cadence" | "time_of_day" | "day_of_week" | "day_of_month">): string {
  if (schedule.cadence === "daily") return `Every day at ${schedule.time_of_day}`;
  if (schedule.cadence === "weekly") return `Every ${WEEKDAYS[schedule.day_of_week ?? 1]} at ${schedule.time_of_day}`;
  if (schedule.cadence === "monthly") return `Monthly on day ${schedule.day_of_month ?? 1} at ${schedule.time_of_day}`;
  return `Once at ${schedule.time_of_day}`;
}

export function SettingsView({
  session,
  onLogout,
  onToast,
  onSessionUpdated,
}: {
  session: SessionInfo;
  onLogout: () => void;
  onToast: (tone: "good" | "bad" | "info", message: string) => void;
  onSessionUpdated: (session: SessionInfo) => void;
}) {
  const [integration, setIntegration] = useState<IntegrationView | null>(null);
  const [integrationLoading, setIntegrationLoading] = useState(true);
  const [keyInput, setKeyInput] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [connectionBusy, setConnectionBusy] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [connectionError, setConnectionError] = useState<string | null>(null);

  const [schedules, setSchedules] = useState<ScheduleView[]>([]);
  const [schedulesLoading, setSchedulesLoading] = useState(true);
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [title, setTitle] = useState("");
  const [kind, setKind] = useState<ScheduleKind>("job_scan");
  const [cadence, setCadence] = useState<ScheduleCadence>("weekly");
  const [timeOfDay, setTimeOfDay] = useState("09:00");
  const [dayOfWeek, setDayOfWeek] = useState(1);
  const [dayOfMonth, setDayOfMonth] = useState(1);

  const [memories, setMemories] = useState<UserMemoryView[]>([]);
  const [memoriesLoading, setMemoriesLoading] = useState(true);
  const [memoryBusy, setMemoryBusy] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const [memoryInput, setMemoryInput] = useState("");
  const [memoryKind, setMemoryKind] = useState<UserMemoryKind>("preference");

  const [activity, setActivity] = useState<ActivityEvent[]>([]);
  const [displayName, setDisplayName] = useState(session.user.display_name);
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const view = await api.get<IntegrationView | null>("/api/integrations/vaultio");
        if (!cancelled) setIntegration(view);
      } catch { /* shown as not connected */ } finally {
        if (!cancelled) setIntegrationLoading(false);
      }
      try {
        const list = await api.get<ScheduleView[]>("/api/schedules");
        if (!cancelled) setSchedules(list);
      } catch { /* empty */ } finally {
        if (!cancelled) setSchedulesLoading(false);
      }
      try {
        const events = await api.get<ActivityEvent[]>("/api/activity?limit=12");
        if (!cancelled) setActivity(events);
      } catch { /* empty */ }
      try {
        const notes = await api.get<UserMemoryView[]>("/api/memories");
        if (!cancelled) setMemories(notes);
      } catch { /* empty */ } finally {
        if (!cancelled) setMemoriesLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  async function saveProfile(event: FormEvent) {
    event.preventDefault();
    if (!displayName.trim()) { setProfileError("Enter your name."); return; }
    setProfileBusy(true);
    setProfileError(null);
    try {
      const updated = await api.patch<SessionInfo>("/api/auth/profile", { display_name: displayName.trim() });
      onSessionUpdated(updated);
      onToast("good", "Profile updated.");
    } catch (error) {
      setProfileError(errorMessage(error));
    } finally {
      setProfileBusy(false);
    }
  }

  async function changePassword(event: FormEvent) {
    event.preventDefault();
    if (newPassword.length < 8) { setPasswordError("New password must be at least 8 characters."); return; }
    if (newPassword !== confirmPassword) { setPasswordError("The new passwords don't match."); return; }
    setPasswordBusy(true);
    setPasswordError(null);
    try {
      await api.post("/api/auth/password", { current_password: currentPassword, new_password: newPassword });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      onToast("good", "Password changed. Other sessions were signed out.");
    } catch (error) {
      setPasswordError(errorMessage(error));
    } finally {
      setPasswordBusy(false);
    }
  }

  async function switchWorkspace(organizationId: string) {
    if (organizationId === session.organization.id) return;
    try {
      const updated = await api.post<SessionInfo>("/api/session/organization", { organization_id: organizationId });
      onSessionUpdated(updated);
      onToast("info", `Switched to ${updated.organization.name}.`);
    } catch (error) {
      onToast("bad", errorMessage(error));
    }
  }

  const isTalent = session.account_type === "talent";

  async function connectOAuth() {
    if (oauthBusy) return;
    setConnectionError(null);
    setOauthBusy(true);
    try {
      await startVaultioOAuth("settings");
    } catch (error) {
      setOauthBusy(false);
      setConnectionError(errorMessage(error));
    }
  }

  async function connectKey(event: FormEvent) {
    event.preventDefault();
    if (!keyInput.trim()) { setConnectionError("Paste a Vaultio API key first."); return; }
    setConnectionBusy(true);
    setConnectionError(null);
    try {
      const view = await api.post<IntegrationView>("/api/integrations/vaultio/connect", {
        api_key: keyInput.trim(),
        ...(baseUrl.trim() ? { base_url: baseUrl.trim() } : {}),
      });
      setIntegration(view);
      setKeyInput("");
      onToast("good", "Vaultio connected.");
    } catch (error) {
      setConnectionError(errorMessage(error));
    } finally {
      setConnectionBusy(false);
    }
  }

  async function verifyConnection() {
    setConnectionBusy(true);
    setConnectionError(null);
    try {
      const view = await api.post<IntegrationView>("/api/integrations/vaultio/verify", {});
      setIntegration(view);
      onToast("good", "Connection verified with Vaultio.");
    } catch (error) {
      setConnectionError(errorMessage(error));
      try { setIntegration(await api.get<IntegrationView | null>("/api/integrations/vaultio")); } catch { /* ignore */ }
    } finally {
      setConnectionBusy(false);
    }
  }

  async function disconnect() {
    if (!window.confirm("Disconnect Vaultio? Xeera will stop reading until you reconnect.")) return;
    setConnectionBusy(true);
    setConnectionError(null);
    try {
      const view = await api.delete<IntegrationView>("/api/integrations/vaultio");
      setIntegration(view);
      onToast("info", "Vaultio disconnected.");
    } catch (error) {
      setConnectionError(errorMessage(error));
    } finally {
      setConnectionBusy(false);
    }
  }

  async function createSchedule(event: FormEvent) {
    event.preventDefault();
    if (prompt.trim().length < 2) { setScheduleError("Tell Xeera what to do when the schedule runs."); return; }
    setScheduleBusy(true);
    setScheduleError(null);
    try {
      const created = await api.post<ScheduleView>("/api/schedules", {
        title: title.trim() || undefined,
        prompt: prompt.trim(),
        kind,
        cadence,
        time_of_day: timeOfDay,
        ...(cadence === "weekly" ? { day_of_week: dayOfWeek } : {}),
        ...(cadence === "monthly" ? { day_of_month: dayOfMonth } : {}),
        timezone_offset_minutes: -new Date().getTimezoneOffset(),
      });
      setSchedules((prev) => [created, ...prev]);
      setPrompt("");
      setTitle("");
      onToast("good", "Schedule created.");
    } catch (error) {
      setScheduleError(errorMessage(error));
    } finally {
      setScheduleBusy(false);
    }
  }

  async function toggleSchedule(schedule: ScheduleView) {
    setScheduleBusy(true);
    setScheduleError(null);
    try {
      const updated = await api.patch<ScheduleView>(`/api/schedules/${schedule.id}`, { status: schedule.status === "active" ? "paused" : "active" });
      setSchedules((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (error) {
      setScheduleError(errorMessage(error));
    } finally {
      setScheduleBusy(false);
    }
  }

  async function runSchedule(schedule: ScheduleView) {
    setScheduleBusy(true);
    setScheduleError(null);
    try {
      const updated = await api.post<ScheduleView>(`/api/schedules/${schedule.id}/run`, {});
      setSchedules((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      onToast("good", "Schedule ran — the result is in a new chat conversation.");
    } catch (error) {
      setScheduleError(errorMessage(error));
    } finally {
      setScheduleBusy(false);
    }
  }

  async function deleteSchedule(schedule: ScheduleView) {
    if (!window.confirm(`Delete “${schedule.title}”?`)) return;
    setScheduleBusy(true);
    setScheduleError(null);
    try {
      await api.delete(`/api/schedules/${schedule.id}`);
      setSchedules((prev) => prev.filter((item) => item.id !== schedule.id));
      onToast("info", "Schedule deleted.");
    } catch (error) {
      setScheduleError(errorMessage(error));
    } finally {
      setScheduleBusy(false);
    }
  }

  async function addMemory(event: FormEvent) {
    event.preventDefault();
    const content = memoryInput.trim();
    if (content.length < 2) { setMemoryError("Tell Xeera something worth remembering."); return; }
    setMemoryBusy(true);
    setMemoryError(null);
    try {
      const saved = await api.post<UserMemoryView>("/api/memories", { content, kind: memoryKind });
      setMemories((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)]);
      setMemoryInput("");
      onToast("good", "Saved — Xeera will remember that.");
    } catch (error) {
      setMemoryError(errorMessage(error));
    } finally {
      setMemoryBusy(false);
    }
  }

  async function deleteMemory(memory: UserMemoryView) {
    setMemoryBusy(true);
    setMemoryError(null);
    try {
      await api.delete(`/api/memories/${memory.id}`);
      setMemories((prev) => prev.filter((item) => item.id !== memory.id));
    } catch (error) {
      setMemoryError(errorMessage(error));
    } finally {
      setMemoryBusy(false);
    }
  }

  async function clearMemories() {
    if (!window.confirm("Forget everything Xeera remembers about you? This can't be undone.")) return;
    setMemoryBusy(true);
    setMemoryError(null);
    try {
      await api.delete("/api/memories");
      setMemories([]);
      onToast("info", "Xeera forgot those notes.");
    } catch (error) {
      setMemoryError(errorMessage(error));
    } finally {
      setMemoryBusy(false);
    }
  }

  const connected = Boolean(integration && integration.status === "active");
  const scopeHint = isTalent
    ? "Use a personal Vaultio talent key from Vaultio → Settings → API access. Required scopes: talent:profile:read, talent:evidence:read, talent:jobs:read."
    : "Use an organisation key issued by a Vaultio owner or admin from Vaultio → Settings → API access. Required scopes: roles:read, applicants:read, candidates:read, evidence:read.";

  return (
    <div className="settings-shell">
      <div className="settings-inner">
        <h1 className="settings-title">Settings</h1>

        {/* ------------------------------------------------------------------ */}
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Vaultio connection</h2>
              <p className="muted small">{isTalent ? "Read-only access to your own talent profile, verified evidence and job matches." : "Read access to your organisation's roles, applicants, candidate profiles and verified evidence."}</p>
            </div>
            {integration ? <StatusPill status={integration.status} /> : <span className="pill pill-neutral">Not connected</span>}
          </div>

          {integrationLoading ? (
            <p className="muted small">Checking connection…</p>
          ) : integration && integration.status !== "revoked" ? (
            <div className="connection-card">
              <div className="connection-row"><span className="muted small">Account</span><b>{integration.external_account_name ?? "Vaultio account"}</b></div>
              <div className="connection-row"><span className="muted small">Type</span><span>{integration.account_type === "talent" ? "Vaultio talent account" : "Vaultio organisation"}</span></div>
              <div className="connection-row"><span className="muted small">Scopes</span><span className="scope-chips">{integration.scopes.map((scope) => <span key={scope} className="scope-chip">{scope}</span>)}</span></div>
              {integration.key_fingerprint ? <div className="connection-row"><span className="muted small">Key</span><code>{integration.key_fingerprint}</code></div> : null}
              {integration.last_verified_at ? <div className="connection-row"><span className="muted small">Last verified</span><span>{formatWhen(integration.last_verified_at)}</span></div> : null}
              {integration.last_error ? <div className="inline-error">{integration.last_error}</div> : null}
              {integration.status === "active" ? (
                <div className="panel-actions">
                  <button type="button" className="btn btn-ghost btn-sm" disabled={connectionBusy} onClick={() => void verifyConnection()}>Verify connection</button>
                  <button type="button" className="btn btn-ghost btn-sm danger" disabled={connectionBusy} onClick={() => void disconnect()}>Disconnect</button>
                </div>
              ) : null}
            </div>
          ) : (
            <p className="muted small">{integration?.status === "revoked" ? "Vaultio was disconnected. Connect again to continue." : "No Vaultio account is connected yet."}</p>
          )}

          <div className="connect-oauth">
            <button type="button" className="btn btn-primary" disabled={oauthBusy || connectionBusy} onClick={() => void connectOAuth()}>
              {oauthBusy ? "Opening Vaultio…" : connected ? "Reconnect Vaultio" : "Connect Vaultio"}
            </button>
            <p className="muted small connect-oauth-hint">
              You'll go to Vaultio to sign in (if you aren't already) and approve read-only access. Vaultio then brings you straight back here.
            </p>
          </div>

          <details className="key-form-wrap">
            <summary className="muted small">Or connect with a Vaultio API key instead</summary>
            <form className="key-form" onSubmit={(event) => void connectKey(event)}>
              <p className="muted small">
                Create a key in{" "}
                <a className="auth-text-link" href="https://vaultio.tech/settings" target="_blank" rel="noreferrer">Vaultio → Settings → API access ↗</a>{" "}
                and paste it here.
              </p>
              <label className="field">
                <span>Vaultio API key</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="off"
                  placeholder="vltio_live_…"
                  value={keyInput}
                  disabled={connectionBusy}
                  onChange={(event) => setKeyInput(event.target.value)}
                />
              </label>
              <details className="advanced">
                <summary className="muted small">Advanced</summary>
                <label className="field">
                  <span>API base URL (optional)</span>
                  <input
                    className="input"
                    type="url"
                    placeholder="https://…/functions/v1/vaultio-api/api/v1"
                    value={baseUrl}
                    disabled={connectionBusy}
                    onChange={(event) => setBaseUrl(event.target.value)}
                  />
                </label>
              </details>
              <p className="muted small">{scopeHint}</p>
              <button type="submit" className="btn btn-primary" disabled={connectionBusy || !keyInput.trim()}>
                {connectionBusy ? "Connecting…" : "Connect with key"}
              </button>
            </form>
          </details>
          {connectionError ? <div className="inline-error">{connectionError}</div> : null}
        </section>

        {/* ------------------------------------------------------------------ */}
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Schedules</h2>
              <p className="muted small">Recurring check-ins. Each run starts a new chat conversation with the result — same guardrails apply.</p>
            </div>
          </div>

          <form className="schedule-form" onSubmit={(event) => void createSchedule(event)}>
            <label className="field">
              <span>What should Xeera do?</span>
              <input
                className="input"
                placeholder={isTalent ? "e.g. Find new jobs that match my profile" : "e.g. Screen the applicants for Appointment Sitter"}
                value={prompt}
                disabled={scheduleBusy}
                onChange={(event) => setPrompt(event.target.value)}
              />
            </label>
            <div className="field-row">
              <label className="field">
                <span>Type</span>
                <select className="input" value={kind} disabled={scheduleBusy} onChange={(event) => setKind(event.target.value as ScheduleKind)}>
                  <option value="job_scan">Job scan</option>
                  <option value="evidence_check">Evidence check</option>
                  <option value="reminder">Reminder</option>
                </select>
              </label>
              <label className="field">
                <span>Repeat</span>
                <select className="input" value={cadence} disabled={scheduleBusy} onChange={(event) => setCadence(event.target.value as ScheduleCadence)}>
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="once">Once</option>
                </select>
              </label>
              {cadence === "weekly" ? (
                <label className="field">
                  <span>Day</span>
                  <select className="input" value={dayOfWeek} disabled={scheduleBusy} onChange={(event) => setDayOfWeek(Number(event.target.value))}>
                    {WEEKDAYS.map((day, index) => <option key={day} value={index}>{day}</option>)}
                  </select>
                </label>
              ) : null}
              {cadence === "monthly" ? (
                <label className="field">
                  <span>Day of month</span>
                  <input className="input" type="number" min={1} max={28} value={dayOfMonth} disabled={scheduleBusy} onChange={(event) => setDayOfMonth(Number(event.target.value))} />
                </label>
              ) : null}
              <label className="field">
                <span>Time</span>
                <input className="input" type="time" value={timeOfDay} disabled={scheduleBusy} onChange={(event) => setTimeOfDay(event.target.value)} />
              </label>
            </div>
            <label className="field">
              <span>Title (optional)</span>
              <input className="input" placeholder="e.g. Monday job scan" value={title} disabled={scheduleBusy} onChange={(event) => setTitle(event.target.value)} />
            </label>
            <button type="submit" className="btn btn-primary" disabled={scheduleBusy || prompt.trim().length < 2}>{scheduleBusy ? "Saving…" : "Create schedule"}</button>
          </form>

          {scheduleError ? <div className="inline-error">{scheduleError}</div> : null}

          {schedulesLoading ? (
            <p className="muted small">Loading schedules…</p>
          ) : schedules.length === 0 ? (
            <p className="muted small">No schedules yet.</p>
          ) : (
            <ul className="schedule-list">
              {schedules.map((schedule) => (
                <li key={schedule.id} className="schedule-item">
                  <div className="schedule-top">
                    <div>
                      <div className="skill-name">{schedule.title}</div>
                      <div className="muted small">{cadenceText(schedule)} · next {formatWhen(schedule.next_run_at)}</div>
                    </div>
                    <StatusPill status={schedule.status} />
                  </div>
                  <p className="muted small">“{schedule.prompt}”</p>
                  {schedule.last_run_at ? (
                    <p className="muted small">Last run {formatWhen(schedule.last_run_at)} · {schedule.last_status ?? "unknown"}{schedule.last_result ? ` — ${schedule.last_result.slice(0, 140)}` : ""}</p>
                  ) : null}
                  <div className="panel-actions">
                    <button type="button" className="btn btn-ghost btn-sm" disabled={scheduleBusy} onClick={() => void toggleSchedule(schedule)}>{schedule.status === "active" ? "Pause" : "Resume"}</button>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={scheduleBusy} onClick={() => void runSchedule(schedule)}>Run now</button>
                    <button type="button" className="btn btn-ghost btn-sm danger" disabled={scheduleBusy} onClick={() => void deleteSchedule(schedule)}>Delete</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* ------------------------------------------------------------------ */}
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>What Xeera remembers</h2>
              <p className="muted small">Notes Xeera keeps about you across chats — preferences, style, facts, opinions and goals. It learns from what you tell it; edit or forget anything here.</p>
            </div>
            {memories.length > 0 ? (
              <button type="button" className="btn btn-ghost btn-sm danger" disabled={memoryBusy} onClick={() => void clearMemories()}>Forget all</button>
            ) : null}
          </div>

          <form className="schedule-form" onSubmit={(event) => void addMemory(event)}>
            <div className="field-row">
              <label className="field">
                <span>Kind</span>
                <select className="input" value={memoryKind} disabled={memoryBusy} onChange={(event) => setMemoryKind(event.target.value as UserMemoryKind)}>
                  {(Object.keys(MEMORY_KIND_LABEL) as UserMemoryKind[]).map((item) => (
                    <option key={item} value={item}>{MEMORY_KIND_LABEL[item]}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Something to remember</span>
                <input
                  className="input"
                  placeholder="e.g. Prefer short, direct answers; based in Lisbon"
                  value={memoryInput}
                  disabled={memoryBusy}
                  maxLength={220}
                  onChange={(event) => setMemoryInput(event.target.value)}
                />
              </label>
            </div>
            <button type="submit" className="btn btn-primary" disabled={memoryBusy || memoryInput.trim().length < 2}>
              {memoryBusy ? "Saving…" : "Remember this"}
            </button>
          </form>

          {memoryError ? <div className="inline-error">{memoryError}</div> : null}

          {memoriesLoading ? (
            <p className="muted small">Loading what Xeera remembers…</p>
          ) : memories.length === 0 ? (
            <p className="muted small">Nothing saved yet. Xeera picks things up as you chat — or add a note above.</p>
          ) : (
            <ul className="schedule-list">
              {memories.map((memory) => (
                <li key={memory.id} className="schedule-item">
                  <div className="schedule-top">
                    <div>
                      <div className="skill-name">{memory.content}</div>
                      <div className="muted small">{MEMORY_KIND_LABEL[memory.kind]} · saved {formatWhen(memory.updated_at)}</div>
                    </div>
                    <button type="button" className="btn btn-ghost btn-sm danger" disabled={memoryBusy} onClick={() => void deleteMemory(memory)}>Forget</button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* ------------------------------------------------------------------ */}
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Account</h2>
              <p className="muted small">{session.user.display_name} · {session.user.email}</p>
            </div>
            <span className="pill pill-neutral">{isTalent ? "Talent workspace" : "Company workspace"}</span>
          </div>
          <div className="connection-card">
            <div className="connection-row"><span className="muted small">Workspace</span><b>{session.organization.name}</b></div>
            <div className="connection-row"><span className="muted small">Signed in as</span><span>{session.user.email}</span></div>
            {session.memberships.length > 1 ? (
              <label className="field">
                <span>Switch workspace</span>
                <select className="input" value={session.organization.id} onChange={(event) => void switchWorkspace(event.target.value)}>
                  {session.memberships.map((membership) => (
                    <option key={membership.id} value={membership.id}>{membership.name} ({membership.account_type})</option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>

          <form className="account-form" onSubmit={(event) => void saveProfile(event)}>
            <label className="field">
              <span>Display name</span>
              <input className="input" value={displayName} disabled={profileBusy} onChange={(event) => setDisplayName(event.target.value)} />
            </label>
            {profileError ? <div className="inline-error">{profileError}</div> : null}
            <button type="submit" className="btn btn-ghost btn-sm" disabled={profileBusy || !displayName.trim() || displayName.trim() === session.user.display_name}>
              {profileBusy ? "Saving…" : "Save name"}
            </button>
          </form>

          <details className="key-form-wrap">
            <summary className="muted small">Change password</summary>
            <form className="key-form" onSubmit={(event) => void changePassword(event)}>
              <label className="field">
                <span>Current password</span>
                <input className="input" type="password" autoComplete="current-password" value={currentPassword} disabled={passwordBusy} onChange={(event) => setCurrentPassword(event.target.value)} required />
              </label>
              <div className="field-row">
                <label className="field">
                  <span>New password</span>
                  <input className="input" type="password" autoComplete="new-password" placeholder="At least 8 characters" value={newPassword} disabled={passwordBusy} onChange={(event) => setNewPassword(event.target.value)} required />
                </label>
                <label className="field">
                  <span>Confirm new password</span>
                  <input className="input" type="password" autoComplete="new-password" value={confirmPassword} disabled={passwordBusy} onChange={(event) => setConfirmPassword(event.target.value)} required />
                </label>
              </div>
              {passwordError ? <div className="inline-error">{passwordError}</div> : null}
              <button type="submit" className="btn btn-ghost btn-sm" disabled={passwordBusy || !currentPassword || newPassword.length < 8}>
                {passwordBusy ? "Updating…" : "Update password"}
              </button>
            </form>
          </details>

          <div className="panel-actions">
            <button type="button" className="btn btn-ghost danger" onClick={onLogout}>Sign out</button>
          </div>
        </section>

        {/* ------------------------------------------------------------------ */}
        <section className="panel">
          <div className="panel-head">
            <div>
              <h2>Recent activity</h2>
              <p className="muted small">What Xeera has actually done in this workspace — connections, reports, research, pitches, schedules and missions.</p>
            </div>
          </div>
          {activity.length === 0 ? (
            <p className="muted small">No activity yet.</p>
          ) : (
            <ul className="activity-list">
              {activity.map((event) => (
                <li key={event.id} className="activity-item">
                  <span className={`activity-dot activity-${event.status}`} aria-hidden="true" />
                  <div className="activity-body">
                    <div className="skill-name">{event.title}</div>
                    {event.detail ? <div className="skill-note">{event.detail}</div> : null}
                  </div>
                  <span className="muted small activity-time">{formatWhen(event.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
