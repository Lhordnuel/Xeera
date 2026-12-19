import { useCallback, useEffect, useState } from "react";
import { api } from "./api";
import vaultioLogo from "./assets/vaultio-logo.webp";
import { AuthScreen } from "./components/AuthScreen";
import { ChatView } from "./components/ChatView";
import { DiscoveryChat } from "./components/DiscoveryChat";
import { LandingPage } from "./components/LandingPage";
import { SettingsView } from "./components/SettingsView";
import { consumePostOAuthView, friendlyOAuthError } from "./oauth";
import type { SessionInfo } from "./types";

type View = "chat" | "settings";
type LoggedOutView = "landing" | "discovery" | "auth";

interface Toast {
  id: number;
  tone: "good" | "bad" | "info";
  message: string;
}

interface OAuthNotice {
  tone: "good" | "bad";
  message: string;
}

function initialLoggedOutView(): LoggedOutView {
  try {
    const params = new URLSearchParams(window.location.search);
    const vaultio = params.get("vaultio");
    // A failed "Continue with Vaultio" sign-in returns to the sign-in screen;
    // a failed discovery onboarding attempt returns to the chat.
    if (vaultio && vaultio !== "connected") return params.get("flow") === "signin" ? "auth" : "discovery";
    // Returning from Vaultio without a session lands on sign-in with an explanation.
    if (vaultio === "connected") return "auth";
    if (params.get("reset_token")) return "auth";
  } catch { /* ignore */ }
  return "landing";
}

/**
 * Signed-in users also start on the landing page so every visit opens the same
 * way. The one exception is a Vaultio OAuth redirect, which finishes the flow
 * in the app (for example, back on Settings).
 */
function initialSignedInLanding(): boolean {
  try {
    return !new URLSearchParams(window.location.search).get("vaultio");
  } catch {
    return true;
  }
}

export default function App() {
  const [session, setSession] = useState<SessionInfo | null | undefined>(undefined);
  const [view, setView] = useState<View>("chat");
  const [toast, setToast] = useState<Toast | null>(null);
  const [oauthNotice, setOauthNotice] = useState<OAuthNotice | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [oauthErrorReason, setOauthErrorReason] = useState<string | null>(null);
  const [loggedOutView, setLoggedOutView] = useState<LoggedOutView>(initialLoggedOutView);
  const [authReturn, setAuthReturn] = useState<"landing" | "discovery">("landing");
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  const [resetToken, setResetToken] = useState<string | null>(null);
  const [showLanding, setShowLanding] = useState(initialSignedInLanding);

  const showToast = useCallback((tone: Toast["tone"], message: string) => {
    setToast({ id: Date.now(), tone, message });
  }, []);

  const clearPendingPrompt = useCallback(() => setPendingPrompt(null), []);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [toast]);

  // Any API call that comes back 401 outside the public auth endpoints means
  // the session expired or was revoked. Send the user to sign-in with context
  // instead of leaving them on a screen full of "Sign in to continue." errors.
  useEffect(() => {
    const onUnauthorized = () => {
      setAuthNotice("Your session ended. Sign in again to pick up where you left off.");
      setLoggedOutView("auth");
      setView("chat");
      setShowLanding(true);
      setOauthNotice(null);
      setSession(null);
    };
    window.addEventListener("xeera:unauthorized", onUnauthorized);
    return () => window.removeEventListener("xeera:unauthorized", onUnauthorized);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(window.location.search);
    const incomingResetToken = params.get("reset_token");
    if (incomingResetToken) {
      setResetToken(incomingResetToken);
      params.delete("reset_token");
    }
    const vaultio = params.get("vaultio");
    const onboarding = params.get("onboarding");
    const signin = params.get("signin");
    if (vaultio) {
      const reason = params.get("reason");
      if (vaultio === "connected") {
        const message = onboarding ? "Vaultio connected — welcome to Xeera." : signin ? "Signed in with Vaultio." : "Vaultio connected.";
        setOauthNotice({ tone: "good", message });
        setAuthNotice(message);
      } else {
        const friendly = friendlyOAuthError(reason ?? "unknown") ?? "The Vaultio connection didn't complete.";
        setOauthErrorReason(reason ?? "unknown");
        setOauthNotice({ tone: "bad", message: friendly });
        setAuthNotice(friendly);
      }
      params.delete("vaultio");
      params.delete("reason");
      params.delete("account_type");
      params.delete("onboarding");
      params.delete("signin");
      params.delete("flow");
    }
    if (incomingResetToken || vaultio) {
      const query = params.toString();
      window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
    }
    (async () => {
      try {
        const current = await api.get<SessionInfo>("/api/session");
        if (cancelled) return;
        setSession(current);
        if (vaultio) {
          const returnView = consumePostOAuthView();
          if (returnView === "settings") setView("settings");
        }
      } catch {
        if (cancelled) return;
        setSession(null);
        if (vaultio === "connected") {
          setAuthNotice("Vaultio is connected. Continue with Vaultio to sign in and continue.");
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Report the browser's UTC offset so the morning brief fires at 08:00 local
  // time. Only sent when it differs from what the server already has.
  useEffect(() => {
    if (!session) return;
    const offset = -new Date().getTimezoneOffset();
    if (session.user.timezone_offset_minutes === offset) return;
    const userId = session.user.id;
    api.put<{ timezone_offset_minutes: number }>("/api/preferences/timezone", { timezone_offset_minutes: offset })
      .then((result) => {
        setSession((current) => current && current.user.id === userId
          ? { ...current, user: { ...current.user, timezone_offset_minutes: result.timezone_offset_minutes } }
          : current);
      })
      .catch(() => { /* non-critical */ });
  }, [session?.user.id, session?.user.timezone_offset_minutes]);

  async function logout() {
    try { await api.post("/api/auth/logout"); } catch { /* ignore */ }
    setSession(null);
    setView("chat");
    setOauthNotice(null);
    setOauthErrorReason(null);
    setAuthNotice(null);
    setLoggedOutView("landing");
    setShowLanding(true);
    setPendingPrompt(null);
    setResetToken(null);
  }

  function signedIn(next: SessionInfo) {
    setSession(next);
    setView("chat");
    setLoggedOutView("landing");
    setShowLanding(false);
    setPendingPrompt(null);
    setResetToken(null);
    setOauthErrorReason(null);
    setAuthNotice(null);
  }

  function openAuth(returnTo: "landing" | "discovery") {
    setAuthReturn(returnTo);
    setAuthNotice(null);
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
        notice={authNotice}
      />
    );
  }

  if (showLanding) {
    return (
      <LandingPage
        onOpen={() => {
          setPendingPrompt(null);
          setView("chat");
          setShowLanding(false);
        }}
        onStart={(prompt) => {
          setPendingPrompt(prompt ?? null);
          setView("chat");
          setShowLanding(false);
        }}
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

      {view === "settings" ? (
        <div className="m-settings-bar">
          <button type="button" className="m-circle-btn" onClick={() => setView("chat")} aria-label="Back to chat" title="Back to chat">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M19 12H5" />
              <path d="m11 6-6 6 6 6" />
            </svg>
          </button>
          <span className="m-settings-bar-title">Settings</span>
          <span className="m-settings-bar-spacer" aria-hidden="true" />
        </div>
      ) : null}

      {oauthNotice ? (
        <div className={`global-notice ${oauthNotice.tone === "good" ? "global-notice-good" : "global-notice-bad"}`} role="status">
          <span>{oauthNotice.message}</span>
          <button type="button" aria-label="Dismiss" onClick={() => setOauthNotice(null)}>×</button>
        </div>
      ) : null}

      <main className="main">
        {view === "chat" ? (
          <ChatView
            key={session.organization.id}
            session={session}
            onOpenSettings={() => setView("settings")}
            onToast={showToast}
            oauthNotice={oauthNotice?.message ?? null}
            initialPrompt={pendingPrompt}
            onInitialPromptHandled={clearPendingPrompt}
          />
        ) : (
          <SettingsView key={session.organization.id} session={session} onLogout={() => void logout()} onToast={showToast} onSessionUpdated={setSession} />
        )}
      </main>

      {toast ? <div className={`toast toast-${toast.tone}`} role="status">{toast.message}</div> : null}
    </div>
  );
}
