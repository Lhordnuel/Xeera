import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import vaultioLogo from "./assets/vaultio-logo.webp";
import { AuthScreen } from "./components/AuthScreen";
import { ChatView } from "./components/ChatView";
import { DiscoveryChat } from "./components/DiscoveryChat";
import { LandingPage } from "./components/LandingPage";
import { SettingsView } from "./components/SettingsView";
import type { SessionInfo } from "./types";

type View = "chat" | "settings";
type LoggedOutView = "landing" | "discovery" | "auth";

interface Toast {
  id: number;
  tone: "good" | "bad" | "info";
  message: string;
}

function initialLoggedOutView(): LoggedOutView {
  try {
    const params = new URLSearchParams(window.location.search);
    // Returning from a Vaultio OAuth error goes straight back into the chat.
    if (params.get("vaultio") && params.get("vaultio") !== "connected") return "discovery";
    if (params.get("reset_token")) return "auth";
  } catch { /* ignore */ }
  return "landing";
}

export default function App() {
  const [session, setSession] = useState<SessionInfo | null | undefined>(undefined);
  const [view, setView] = useState<View>("chat");
  const [toast, setToast] = useState<Toast | null>(null);
  const [oauthNotice, setOauthNotice] = useState<string | null>(null);
  const [oauthErrorReason, setOauthErrorReason] = useState<string | null>(null);
  const [loggedOutView, setLoggedOutView] = useState<LoggedOutView>(initialLoggedOutView);
  const [authReturn, setAuthReturn] = useState<"landing" | "discovery">("landing");
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  const [resetToken, setResetToken] = useState<string | null>(null);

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
    const incomingResetToken = params.get("reset_token");
    if (incomingResetToken) {
      setResetToken(incomingResetToken);
      params.delete("reset_token");
    }
    const vaultio = params.get("vaultio");
    if (vaultio) {
      const reason = params.get("reason");
      const onboarding = params.get("onboarding");
      if (vaultio === "connected") {
        setOauthNotice(onboarding ? "Vaultio connected — welcome to Xeera." : "Vaultio connected.");
      } else {
        setOauthErrorReason(reason ?? "unknown");
        setOauthNotice(`Vaultio connection failed: ${(reason ?? "unknown error").replace(/_/g, " ")}.`);
      }
      params.delete("vaultio");
      params.delete("reason");
      params.delete("account_type");
      params.delete("onboarding");
    }
    if (incomingResetToken || vaultio) {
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
    setOauthErrorReason(null);
    setLoggedOutView("landing");
    setPendingPrompt(null);
    setResetToken(null);
  }

  function signedIn(next: SessionInfo) {
    setSession(next);
    setView("chat");
    setLoggedOutView("landing");
    setPendingPrompt(null);
    setResetToken(null);
    setOauthErrorReason(null);
  }

  function openAuth(returnTo: "landing" | "discovery") {
    setAuthReturn(returnTo);
    setLoggedOutView("auth");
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
    if (resetToken) {
      return (
        <AuthScreen
          resetToken={resetToken}
          onSession={signedIn}
          onBack={() => { setResetToken(null); setLoggedOutView("landing"); }}
        />
      );
    }
    if (loggedOutView === "landing") {
      return (
        <LandingPage
          onSignIn={() => openAuth("landing")}
          onStart={(prompt) => {
            setPendingPrompt(prompt ?? null);
            setLoggedOutView("discovery");
          }}
        />
      );
    }
    if (loggedOutView === "discovery") {
      return (
        <DiscoveryChat
          onSignIn={() => openAuth("discovery")}
          onBack={() => { setPendingPrompt(null); setLoggedOutView("landing"); }}
          initialError={oauthErrorReason}
          initialPrompt={pendingPrompt}
        />
      );
    }
    return (
      <AuthScreen
        onSession={signedIn}
        onBack={() => setLoggedOutView(authReturn)}
      />
    );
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
