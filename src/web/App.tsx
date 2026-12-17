import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import vaultioLogo from "./assets/vaultio-logo.webp";
import { AuthScreen } from "./components/AuthScreen";
import { ChatView } from "./components/ChatView";
import { SettingsView } from "./components/SettingsView";
import type { SessionInfo } from "./types";

type View = "chat" | "settings";

interface Toast {
  id: number;
  tone: "good" | "bad" | "info";
  message: string;
}

export default function App() {
  const [session, setSession] = useState<SessionInfo | null | undefined>(undefined);
  const [view, setView] = useState<View>("chat");
  const [toast, setToast] = useState<Toast | null>(null);
  const [oauthNotice, setOauthNotice] = useState<string | null>(null);

  const showToast = useCallback((tone: Toast["tone"], message: string) => {
    setToast({ id: Date.now(), tone, message });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(window.location.search);
    const vaultio = params.get("vaultio");
    if (vaultio) {
      const reason = params.get("reason");
      setOauthNotice(vaultio === "connected" ? "Vaultio connected." : `Vaultio connection failed: ${(reason ?? "unknown error").replace(/_/g, " ")}.`);
      params.delete("vaultio");
      params.delete("reason");
      params.delete("account_type");
      const query = params.toString();
      window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
    }
    (async () => {
      try {
        const current = await api.get<SessionInfo>("/api/session");
        if (!cancelled) setSession(current);
      } catch {
        if (!cancelled) setSession(null);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  async function logout() {
    try { await api.post("/api/auth/logout"); } catch { /* ignore */ }
    setSession(null);
    setView("chat");
    setOauthNotice(null);
  }

  if (session === undefined) {
    return (
      <div className="boot">
        <img src={vaultioLogo} alt="Vaultio" className="brand-logo brand-logo-lg" />
        <span className="muted small">Loading Xeera…</span>
      </div>
    );
  }

  if (session === null) {
    return <AuthScreen onSession={(next) => { setSession(next); setView("chat"); }} />;
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <img src={vaultioLogo} alt="Vaultio" className="brand-logo" />
          <span className="brand-name">Vaultio</span>
          <span className="brand-divider" />
          <span className="brand-product">Xeera</span>
        </div>
        <nav className="tabs" aria-label="Main navigation">
          <button type="button" className={view === "chat" ? "tab active" : "tab"} aria-current={view === "chat" ? "page" : undefined} onClick={() => setView("chat")}>Chat</button>
          <button type="button" className={view === "settings" ? "tab active" : "tab"} aria-current={view === "settings" ? "page" : undefined} onClick={() => setView("settings")}>Settings</button>
        </nav>
      </header>

      {oauthNotice ? (
        <div className={`global-notice ${oauthNotice.startsWith("Vaultio connected") ? "global-notice-good" : "global-notice-bad"}`} role="status">
          <span>{oauthNotice}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setOauthNotice(null)}>×</button>
        </div>
      ) : null}

      <main className="main">
        {view === "chat" ? (
          <ChatView key={session.organization.id} session={session} onOpenSettings={() => setView("settings")} onToast={showToast} oauthNotice={oauthNotice} />
        ) : (
          <SettingsView key={session.organization.id} session={session} onLogout={() => void logout()} onToast={showToast} onSessionUpdated={setSession} />
        )}
      </main>

      {toast ? <div className={`toast toast-${toast.tone}`} role="status">{toast.message}</div> : null}
    </div>
  );
}
