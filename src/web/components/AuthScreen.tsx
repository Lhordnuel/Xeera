import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage } from "../api";
import { startVaultioSignIn } from "../oauth";
import type { SessionInfo } from "../types";
import vaultioLogo from "../assets/vaultio-logo.webp";

type AuthMode = "vaultio" | "signin" | "forgot" | "reset";

interface ForgotResponse {
  ok: true;
  message: string;
  email_configured?: boolean;
  reset_url?: string;
}

export function AuthScreen({
  onSession,
  resetToken = null,
  onBack,
  notice = null,
}: {
  onSession: (session: SessionInfo) => void;
  resetToken?: string | null;
  onBack?: () => void;
  notice?: string | null;
}) {
  const [mode, setMode] = useState<AuthMode>(resetToken ? "reset" : "vaultio");
  const [token, setToken] = useState<string | null>(resetToken);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [vaultioBusy, setVaultioBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [emailNotConfigured, setEmailNotConfigured] = useState(false);

  useEffect(() => {
    setToken(resetToken);
    setMode(resetToken ? "reset" : "vaultio");
  }, [resetToken]);

  function switchMode(next: AuthMode) {
    setMode(next);
    setError(null);
    setInfo(null);
    setEmailNotConfigured(false);
  }

  async function continueWithVaultio() {
    if (vaultioBusy) return;
    setVaultioBusy(true);
    setError(null);
    setInfo(null);
    try {
      await startVaultioSignIn("signin");
    } catch (err) {
      setError(errorMessage(err));
      setVaultioBusy(false);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const session = await api.post<SessionInfo>("/api/auth/login", { email: email.trim(), password });
      onSession(session);
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  async function submitForgot(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setInfo(null);
    setEmailNotConfigured(false);
    try {
      const result = await api.post<ForgotResponse>("/api/auth/forgot-password", { email: email.trim() });
      if (result.reset_url) {
        // Local/dev mode: no email provider configured, so open the reset step directly.
        const nextToken = new URL(result.reset_url).searchParams.get("reset_token");
        if (nextToken) {
          setToken(nextToken);
          setNewPassword("");
          setConfirmPassword("");
          setMode("reset");
          setInfo("Email delivery isn't configured on this server, so here's your reset link directly. Choose a new password below.");
          return;
        }
      }
      setInfo(result.message);
      if (result.email_configured === false) setEmailNotConfigured(true);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function submitReset(event: FormEvent) {
    event.preventDefault();
    if (newPassword.length < 8) { setError("New password must be at least 8 characters."); return; }
    if (newPassword !== confirmPassword) { setError("The new passwords don't match."); return; }
    if (!token) { setError("This reset link is missing its token. Request a new one."); return; }
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      await api.post("/api/auth/reset-password", { token, new_password: newPassword });
      setToken(null);
      setNewPassword("");
      setConfirmPassword("");
      setPassword("");
      setMode("signin");
      setInfo("Password updated. Sign in with your new password, or continue with Vaultio instead.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const title = mode === "vaultio" ? "Sign in to Xeera"
    : mode === "signin" ? "Sign in with email"
      : mode === "forgot" ? "Reset your password"
        : "Choose a new password";
  const sub = mode === "vaultio"
    ? "Use your Vaultio account — no separate Xeera password to remember. New to Xeera? Continuing with Vaultio creates your workspace automatically."
    : mode === "signin"
      ? "For existing Xeera email & password accounts. If you signed up with Vaultio, continue with Vaultio instead."
      : mode === "forgot"
        ? "Enter the email on your Xeera account and we'll send a one-time link to choose a new password. The link expires in 30 minutes."
        : "Pick a new password for your Xeera account. All other sessions will be signed out.";

  return (
    <div className="auth-page">
      <div className="auth-card">
        {onBack ? (
          <button type="button" className="auth-back" onClick={onBack}>← Back to Xeera</button>
        ) : null}
        <div className="auth-brand">
          <img src={vaultioLogo} alt="Vaultio" className="brand-logo brand-logo-lg" />
          <span className="brand-name">Vaultio</span>
          <span className="brand-divider" />
          <span className="brand-product">Xeera</span>
        </div>
        <h1 className="auth-title">{title}</h1>
        <p className="auth-sub">{sub}</p>

        {notice && !info ? <div className="auth-notice" role="status">{notice}</div> : null}
        {info ? <div className="auth-notice" role="status">{info}</div> : null}

        {mode === "vaultio" ? (
          <div className="auth-vaultio">
            <button
              type="button"
              className="btn btn-primary btn-block auth-vaultio-btn"
              disabled={vaultioBusy}
              onClick={() => void continueWithVaultio()}
            >
              <img src={vaultioLogo} alt="" className="auth-vaultio-logo" />
              {vaultioBusy ? "Opening Vaultio…" : "Continue with Vaultio"}
            </button>
            {error ? <div className="inline-error" role="alert">{error}</div> : null}
            <ol className="auth-steps">
              <li>
                <b>Sign in or create your Vaultio account</b>
                <span>Google, GitHub or email — Vaultio handles the login.</span>
              </li>
              <li>
                <b>Approve read-only access for Xeera</b>
                <span>You pick the account, and you can revoke access any time in Vaultio.</span>
              </li>
              <li>
                <b>Land back here signed in</b>
                <span>Your Xeera workspace is ready — nothing is sent or changed without you.</span>
              </li>
            </ol>
            <div className="auth-divider" aria-hidden="true"><span>or</span></div>
            <button type="button" className="btn btn-ghost btn-block" onClick={() => switchMode("signin")}>
              Use email &amp; password instead
            </button>
          </div>
        ) : null}

        {mode === "signin" ? (
          <form className="auth-form" onSubmit={(event) => void submit(event)}>
            <label className="field">
              <span>Email</span>
              <input className="input" type="email" value={email} autoComplete="email" placeholder="you@example.com" disabled={busy} onChange={(event) => setEmail(event.target.value)} required />
            </label>
            <label className="field">
              <span>Password</span>
              <input className="input" type="password" value={password} autoComplete="current-password" placeholder="Your password" disabled={busy} onChange={(event) => setPassword(event.target.value)} required />
            </label>
            {error ? <div className="inline-error" role="alert">{error}</div> : null}
            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {busy ? "Please wait…" : "Sign in"}
            </button>
            <button type="button" className="auth-text-link" onClick={() => switchMode("forgot")}>Forgot password?</button>
            <div className="auth-divider" aria-hidden="true"><span>or</span></div>
            <button type="button" className="btn btn-ghost btn-block" onClick={() => switchMode("vaultio")}>
              Continue with Vaultio
            </button>
          </form>
        ) : null}

        {mode === "forgot" ? (
          <form className="auth-form" onSubmit={(event) => void submitForgot(event)}>
            <label className="field">
              <span>Email</span>
              <input className="input" type="email" value={email} autoComplete="email" placeholder="you@example.com" disabled={busy} onChange={(event) => setEmail(event.target.value)} required />
            </label>
            {emailNotConfigured ? (
              <div className="auth-notice auth-notice-warn" role="status">
                Email delivery isn't set up on this server yet, so reset emails can't be sent right now. Go back and use <b>Continue with Vaultio</b> — it signs you in to the same account.
              </div>
            ) : null}
            {error ? <div className="inline-error" role="alert">{error}</div> : null}
            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {busy ? "Sending…" : "Send reset link"}
            </button>
            {emailNotConfigured ? (
              <button type="button" className="btn btn-ghost btn-block" onClick={() => switchMode("vaultio")}>
                Continue with Vaultio instead
              </button>
            ) : null}
            <button type="button" className="auth-text-link" onClick={() => switchMode("signin")}>Back to sign in</button>
          </form>
        ) : null}

        {mode === "reset" ? (
          <form className="auth-form" onSubmit={(event) => void submitReset(event)}>
            {token ? (
              <>
                <label className="field">
                  <span>New password</span>
                  <input className="input" type="password" autoComplete="new-password" placeholder="At least 8 characters" value={newPassword} disabled={busy} onChange={(event) => setNewPassword(event.target.value)} required />
                </label>
                <label className="field">
                  <span>Confirm new password</span>
                  <input className="input" type="password" autoComplete="new-password" placeholder="Repeat your new password" value={confirmPassword} disabled={busy} onChange={(event) => setConfirmPassword(event.target.value)} required />
                </label>
              </>
            ) : (
              <div className="inline-error">This reset link is missing its token. Request a new one.</div>
            )}
            {error ? <div className="inline-error" role="alert">{error}</div> : null}
            <button type="submit" className="btn btn-primary btn-block" disabled={busy || !token}>
              {busy ? "Updating…" : "Update password"}
            </button>
            <button type="button" className="auth-text-link" onClick={() => switchMode("forgot")}>Request a new link</button>
          </form>
        ) : null}

        <p className="auth-foot">Evidence stays labelled. Humans approve. Xeera never invents claims or contacts anyone.</p>
      </div>
    </div>
  );
}
