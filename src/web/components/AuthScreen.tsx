import { useEffect, useState, type FormEvent } from "react";
import { api, errorMessage } from "../api";
import type { SessionInfo } from "../types";
import vaultioLogo from "../assets/vaultio-logo.webp";

type AuthMode = "signin" | "signup" | "forgot" | "reset";

interface ForgotResponse {
  ok: true;
  message: string;
  reset_url?: string;
}

export function AuthScreen({
  onSession,
  initialMode = "signin",
  initialAccountType = "talent",
  resetToken = null,
  onBackToLanding,
}: {
  onSession: (session: SessionInfo) => void;
  initialMode?: "signin" | "signup";
  initialAccountType?: "talent" | "company";
  resetToken?: string | null;
  onBackToLanding?: () => void;
}) {
  const [mode, setMode] = useState<AuthMode>(resetToken ? "reset" : initialMode);
  const [token, setToken] = useState<string | null>(resetToken);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [accountType, setAccountType] = useState<"talent" | "company">(initialAccountType);
  const [companyName, setCompanyName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  useEffect(() => {
    setToken(resetToken);
    if (resetToken) setMode("reset");
    else setMode(initialMode);
  }, [resetToken, initialMode]);

  function switchMode(next: AuthMode) {
    setMode(next);
    setError(null);
    setInfo(null);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const session = mode === "signin"
        ? await api.post<SessionInfo>("/api/auth/login", { email: email.trim(), password })
        : await api.post<SessionInfo>("/api/auth/register", {
            email: email.trim(),
            password,
            display_name: displayName.trim(),
            account_type: accountType,
            ...(accountType === "company" ? { company_name: companyName.trim() } : {}),
          });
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
      setInfo("Password updated. Sign in with your new password.");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const title = mode === "signin" ? "Welcome back"
    : mode === "signup" ? "Create your account"
      : mode === "forgot" ? "Reset your password"
        : "Choose a new password";
  const sub = mode === "signin"
    ? "Sign in to talk to Xeera — your work partner for hiring and talent, backed by Vaultio evidence."
    : mode === "signup"
      ? "Xeera keeps its own account. Connect Vaultio afterwards to bring in verified evidence."
      : mode === "forgot"
        ? "Enter the email on your Xeera account and we'll send a one-time link to choose a new password. The link expires in 30 minutes."
        : "Pick a new password for your Xeera account. All other sessions will be signed out.";

  return (
    <div className="auth-page">
      <div className="auth-card">
        {onBackToLanding ? (
          <button type="button" className="auth-back" onClick={onBackToLanding}>← Back to home</button>
        ) : null}
        <div className="auth-brand">
          <img src={vaultioLogo} alt="Vaultio" className="brand-logo brand-logo-lg" />
          <span className="brand-name">Vaultio</span>
          <span className="brand-divider" />
          <span className="brand-product">Xeera</span>
        </div>
        <h1 className="auth-title">{title}</h1>
        <p className="auth-sub">{sub}</p>

        {mode === "signin" || mode === "signup" ? (
          <div className="auth-tabs" role="tablist" aria-label="Authentication">
            <button type="button" role="tab" aria-selected={mode === "signin"} className={mode === "signin" ? "auth-tab active" : "auth-tab"} onClick={() => switchMode("signin")}>Sign in</button>
            <button type="button" role="tab" aria-selected={mode === "signup"} className={mode === "signup" ? "auth-tab active" : "auth-tab"} onClick={() => switchMode("signup")}>Create account</button>
          </div>
        ) : null}

        {info ? <div className="auth-notice">{info}</div> : null}

        {mode === "signin" || mode === "signup" ? (
          <form className="auth-form" onSubmit={(event) => void submit(event)}>
            {mode === "signup" ? (
              <>
                <div className="segmented" role="group" aria-label="Account type">
                  <button type="button" className={accountType === "talent" ? "segment active" : "segment"} onClick={() => setAccountType("talent")}>I'm looking for work</button>
                  <button type="button" className={accountType === "company" ? "segment active" : "segment"} onClick={() => setAccountType("company")}>I'm hiring</button>
                </div>
                <label className="field">
                  <span>Your name</span>
                  <input className="input" value={displayName} autoComplete="name" placeholder="e.g. Maya Chen" disabled={busy} onChange={(event) => setDisplayName(event.target.value)} required />
                </label>
                {accountType === "company" ? (
                  <label className="field">
                    <span>Company name</span>
                    <input className="input" value={companyName} autoComplete="organization" placeholder="e.g. Acme Labs" disabled={busy} onChange={(event) => setCompanyName(event.target.value)} required />
                  </label>
                ) : null}
              </>
            ) : null}
            <label className="field">
              <span>Email</span>
              <input className="input" type="email" value={email} autoComplete="email" placeholder="you@example.com" disabled={busy} onChange={(event) => setEmail(event.target.value)} required />
            </label>
            <label className="field">
              <span>Password</span>
              <input className="input" type="password" value={password} autoComplete={mode === "signin" ? "current-password" : "new-password"} placeholder={mode === "signup" ? "At least 8 characters" : "Your password"} disabled={busy} onChange={(event) => setPassword(event.target.value)} required />
            </label>
            {error ? <div className="inline-error">{error}</div> : null}
            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {busy ? "Please wait…" : mode === "signin" ? "Sign in" : "Create account"}
            </button>
            {mode === "signin" ? (
              <button type="button" className="auth-text-link" onClick={() => switchMode("forgot")}>Forgot password?</button>
            ) : null}
          </form>
        ) : null}

        {mode === "forgot" ? (
          <form className="auth-form" onSubmit={(event) => void submitForgot(event)}>
            <label className="field">
              <span>Email</span>
              <input className="input" type="email" value={email} autoComplete="email" placeholder="you@example.com" disabled={busy} onChange={(event) => setEmail(event.target.value)} required />
            </label>
            {error ? <div className="inline-error">{error}</div> : null}
            <button type="submit" className="btn btn-primary btn-block" disabled={busy}>
              {busy ? "Sending…" : "Send reset link"}
            </button>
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
            {error ? <div className="inline-error">{error}</div> : null}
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
