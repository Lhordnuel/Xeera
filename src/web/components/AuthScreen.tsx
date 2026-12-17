import { useState, type FormEvent } from "react";
import { api, errorMessage } from "../api";
import type { SessionInfo } from "../types";
import vaultioLogo from "../assets/vaultio-logo.webp";

export function AuthScreen({ onSession }: { onSession: (session: SessionInfo) => void }) {
  const [mode, setMode] = useState<"signin" | "signup">("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [accountType, setAccountType] = useState<"talent" | "company">("talent");
  const [companyName, setCompanyName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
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

  return (
    <div className="auth-page">
      <div className="auth-card">
        <div className="auth-brand">
          <img src={vaultioLogo} alt="Vaultio" className="brand-logo brand-logo-lg" />
          <span className="brand-name">Vaultio</span>
          <span className="brand-divider" />
          <span className="brand-product">Xeera</span>
        </div>
        <h1 className="auth-title">{mode === "signin" ? "Welcome back" : "Create your account"}</h1>
        <p className="auth-sub">
          {mode === "signin"
            ? "Sign in to talk to Xeera — your work partner for hiring and talent, backed by Vaultio evidence."
            : "Xeera keeps its own account. Connect Vaultio afterwards to bring in verified evidence."}
        </p>

        <div className="auth-tabs" role="tablist" aria-label="Authentication">
          <button type="button" role="tab" aria-selected={mode === "signin"} className={mode === "signin" ? "auth-tab active" : "auth-tab"} onClick={() => { setMode("signin"); setError(null); }}>Sign in</button>
          <button type="button" role="tab" aria-selected={mode === "signup"} className={mode === "signup" ? "auth-tab active" : "auth-tab"} onClick={() => { setMode("signup"); setError(null); }}>Create account</button>
        </div>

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
        </form>

        <p className="auth-foot">Evidence stays labelled. Humans approve. Xeera never invents claims or contacts anyone.</p>
      </div>
    </div>
  );
}
