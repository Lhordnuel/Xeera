import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { api, ApiError, errorMessage } from "../api";
import type { DiscoveryOAuthStart, DiscoveryView } from "../types";
import vaultioLogo from "../assets/vaultio-logo.webp";
import { XeeraFace } from "./XeeraFace";

const SUGGESTIONS = [
  "I'm looking for my next role",
  "I'm hiring for a team",
  "How does Xeera work?",
];

function friendlyOAuthError(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const reason = raw.replace(/^vaultio connection failed:\s*/i, "").trim().toLowerCase();
  if (reason === "access_denied") return "Vaultio access wasn't approved, so nothing was connected. You can try again whenever you're ready.";
  if (reason === "state_expired" || reason === "invalid_state") return "That connection link expired. Start the connection again below.";
  if (reason === "token_rejected" || reason === "provider_error" || reason === "provider_unavailable" || reason === "connect_failed") {
    return "Vaultio couldn't complete the connection just now. Nothing was changed — try again below.";
  }
  if (reason.startsWith("integration_")) {
    return "Vaultio approved the connection, but I couldn't finish linking it. Nothing was lost — try again below.";
  }
  return "The Vaultio connection didn't complete. You can try again below.";
}

function formatReset(iso: string | null): string | null {
  if (!iso) return null;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  const diffMs = date.getTime() - Date.now();
  if (diffMs <= 0) return "now";
  const hours = Math.floor(diffMs / 3_600_000);
  const minutes = Math.max(1, Math.round((diffMs % 3_600_000) / 60_000));
  if (hours >= 1) return `in about ${hours}h ${minutes}m`;
  return `in about ${minutes}m`;
}

export function DiscoveryChat({
  onSignIn,
  onBack,
  initialError,
  initialPrompt,
}: {
  onSignIn: () => void;
  onBack?: () => void;
  initialError?: string | null;
  initialPrompt?: string | null;
}) {
  const [view, setView] = useState<DiscoveryView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [forceConnect, setForceConnect] = useState(false);
  const [oauthBusy, setOauthBusy] = useState<"connect" | "create" | null>(null);
  const [notice, setNotice] = useState<string | null>(() => friendlyOAuthError(initialError));
  const endRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const initialSentRef = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const next = await api.get<DiscoveryView>("/api/discovery/session");
      setView(next);
    } catch (err) {
      setLoadError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [view?.messages.length, sending, forceConnect, view?.connect.show, notice]);

  useEffect(() => {
    if (initialError) setNotice(friendlyOAuthError(initialError));
  }, [initialError]);

  const userMessages = useMemo(() => view?.messages.filter((message) => message.role === "user").length ?? 0, [view]);
  const showConnect = Boolean(view && (view.connect.show || forceConnect || view.limit_reached));
  const limitReached = Boolean(view?.limit_reached);

  async function send(raw: string) {
    const content = raw.trim();
    if (!content || sending || !view || limitReached) return;
    setSending(true);
    setError(null);
    setNotice(null);
    setDraft("");
    const tempId = `pending-${Date.now()}`;
    setView((current) =>
      current
        ? {
            ...current,
            messages: [
              ...current.messages,
              { id: tempId, role: "user", content, metadata: {}, created_at: new Date().toISOString() },
            ],
          }
        : current,
    );
    try {
      const next = await api.post<DiscoveryView>("/api/discovery/messages", { content });
      setView(next);
    } catch (err) {
      setView((current) =>
        current ? { ...current, messages: current.messages.filter((message) => message.id !== tempId) } : current,
      );
      if (err instanceof ApiError && err.code === "discovery_limit_reached") {
        setView((current) =>
          current
            ? {
                ...current,
                remaining: 0,
                limit_reached: true,
                connect: { show: true, reason: "limit" },
                resets_at: (err.details as { resets_at?: string | null } | undefined)?.resets_at ?? current.resets_at,
              }
            : current,
        );
        setForceConnect(true);
        setDraft(content);
      } else {
        setError(errorMessage(err));
        setDraft(content);
      }
    } finally {
      setSending(false);
      window.setTimeout(() => textareaRef.current?.focus(), 0);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void send(draft);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send(draft);
    }
  }

  function onDraftChange(value: string, element: HTMLTextAreaElement) {
    setDraft(value);
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, 160)}px`;
  }

  // A prompt typed on the landing page opens the chat and sends itself once.
  useEffect(() => {
    if (initialSentRef.current || !initialPrompt || loading || !view) return;
    if (view.messages.some((message) => message.role === "user")) return;
    initialSentRef.current = true;
    void send(initialPrompt);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialPrompt, loading, view]);

  async function beginOAuth(kind: "connect" | "create") {
    if (oauthBusy) return;
    setOauthBusy(kind);
    setError(null);
    try {
      const result = await api.post<DiscoveryOAuthStart>("/api/discovery/oauth/start", {});
      window.location.href = kind === "create" ? result.signup_url : result.authorize_url;
    } catch (err) {
      setError(errorMessage(err));
      setOauthBusy(null);
    }
  }

  return (
    <div className="dc">
      <div className="dc-glow" aria-hidden="true" />
      <div className="dc-blueprint" aria-hidden="true" />

      <header className="dc-nav">
        <div className="dc-wrap dc-nav-inner">
          {onBack ? (
            <button type="button" className="dc-brand dc-brand-btn" onClick={onBack} aria-label="Back to home" title="Back to home">
              <img src={vaultioLogo} alt="" className="dc-brand-logo" />
              <span className="dc-brand-name">Vaultio</span>
              <span className="dc-brand-divider" />
              <span className="dc-brand-pill">Xeera</span>
            </button>
          ) : (
            <div className="dc-brand">
              <img src={vaultioLogo} alt="" className="dc-brand-logo" />
              <span className="dc-brand-name">Vaultio</span>
              <span className="dc-brand-divider" />
              <span className="dc-brand-pill">Xeera</span>
            </div>
          )}
          <div className="dc-nav-actions">
            <button type="button" className="dc-btn dc-btn-ghost dc-btn-sm" onClick={onSignIn}>
              Sign in
            </button>
          </div>
        </div>
      </header>

      <div className="dc-scroll">
        <div className="dc-wrap dc-main">
          <section className="dc-hero">
            <p className="dc-eyebrow">Xeera · AI work partner by Vaultio</p>
            <h1 className="dc-title">
              Tell me the <span className="dc-underline">job</span> you want.
              <br />
              <span className="dc-title-soft">I&rsquo;ll do the rest.</span>
            </h1>
            <p className="dc-sub">
              No sign-up form — just talk to me. When you&rsquo;re ready, connect Vaultio (or create a free account) and our conversation
              carries straight into your workspace.
            </p>
          </section>

          <section className="dc-panel" aria-label="Chat with Xeera">
            <div className="dc-panel-head">
              <XeeraFace size={34} mood={sending ? "thinking" : showConnect ? "happy" : "idle"} title="Xeera" />
              <div className="dc-panel-title">
                <b>Xeera</b>
                <span>discovery chat · no Vaultio data read yet</span>
              </div>
              {view ? (
                <span className={`dc-counter${view.remaining <= 5 ? " dc-counter-low" : ""}`}>
                  {view.remaining} of {view.limit} left
                </span>
              ) : null}
            </div>

            <div className="dc-messages">
              {loading ? (
                <div className="dc-loading">
                  <span className="dc-dots" aria-hidden="true"><i /><i /><i /></span>
                  Starting your chat…
                </div>
              ) : null}

              {loadError ? (
                <div className="dc-notice dc-notice-bad">
                  <span>{loadError}</span>
                  <button type="button" className="dc-link" onClick={() => void load()}>Retry</button>
                </div>
              ) : null}

              {view?.messages.map((message) =>
                message.role === "assistant" ? (
                  <div key={message.id} className="dc-row dc-row-ai">
                    <XeeraFace size={26} mood="idle" />
                    <div className="dc-bubble dc-bubble-ai">{message.content}</div>
                  </div>
                ) : (
                  <div key={message.id} className="dc-row dc-row-user">
                    <div className="dc-bubble dc-bubble-user">{message.content}</div>
                  </div>
                ),
              )}

              {sending ? (
                <div className="dc-row dc-row-ai" aria-live="polite">
                  <XeeraFace size={26} mood="thinking" />
                  <div className="dc-bubble dc-bubble-ai dc-typing">
                    <span className="dc-dots" aria-hidden="true"><i /><i /><i /></span>
                    <span className="dc-sr">Xeera is typing…</span>
                  </div>
                </div>
              ) : null}

              {notice ? (
                <div className="dc-notice dc-notice-warn" role="status">
                  <span>{notice}</span>
                  <button type="button" aria-label="Dismiss" onClick={() => setNotice(null)}>×</button>
                </div>
              ) : null}
              {error ? (
                <div className="dc-notice dc-notice-bad" role="alert">
                  <span>{error}</span>
                  <button type="button" aria-label="Dismiss" onClick={() => setError(null)}>×</button>
                </div>
              ) : null}

              {showConnect && view ? (
                <div className={`dc-connect${limitReached ? " dc-connect-limit" : ""}`}>
                  <div className="dc-connect-top">
                    <XeeraFace size={30} mood={limitReached ? "idle" : "happy"} />
                    <div>
                      <b>
                        {limitReached
                          ? `You've used all ${view.limit} discovery messages for now`
                          : "Ready to make it real?"}
                      </b>
                      <p>
                        {limitReached
                          ? `Connect Vaultio or create an account to keep going — our conversation carries over.${
                              formatReset(view.resets_at) ? ` Your allowance resets ${formatReset(view.resets_at)}.` : ""
                            }`
                          : "Connect your Vaultio account so I can read your verified evidence, or create one in a minute. I only read what you approve, and nothing is ever sent without you."}
                      </p>
                    </div>
                  </div>
                  <div className="dc-connect-actions">
                    <button
                      type="button"
                      className="dc-btn dc-btn-primary"
                      disabled={oauthBusy !== null}
                      onClick={() => void beginOAuth("connect")}
                    >
                      {oauthBusy === "connect" ? "Opening Vaultio…" : "Connect Vaultio account"}
                    </button>
                    <button
                      type="button"
                      className="dc-btn dc-btn-outline"
                      disabled={oauthBusy !== null}
                      onClick={() => void beginOAuth("create")}
                    >
                      {oauthBusy === "create" ? "Opening Vaultio…" : "Create Vaultio account"}
                    </button>
                  </div>
                  <div className="dc-connect-foot">
                    <span>Your chat carries over · Xeera never sends anything for you</span>
                    <button type="button" className="dc-link" onClick={onSignIn}>
                      Already have a Xeera account? Sign in
                    </button>
                  </div>
                </div>
              ) : null}

              <div ref={endRef} />
            </div>

            {view && userMessages === 0 && !sending ? (
              <div className="dc-chips" aria-label="Suggested openers">
                {SUGGESTIONS.map((suggestion) => (
                  <button
                    key={suggestion}
                    type="button"
                    className="dc-chip"
                    disabled={limitReached}
                    onClick={() => void send(suggestion)}
                  >
                    {suggestion}
                  </button>
                ))}
              </div>
            ) : null}
          </section>
        </div>
      </div>

      <div className="dc-composer-wrap">
        <div className="dc-wrap">
          <form className="dc-composer" onSubmit={onSubmit}>
            <textarea
              ref={textareaRef}
              className="dc-textarea"
              value={draft}
              rows={1}
              maxLength={2000}
              disabled={loading || sending || limitReached || Boolean(loadError)}
              placeholder={limitReached ? "Connect Vaultio to keep chatting…" : "Message Xeera…"}
              aria-label="Message Xeera"
              onChange={(event) => onDraftChange(event.target.value, event.currentTarget)}
              onKeyDown={onKeyDown}
            />
            <button
              type="submit"
              className="dc-send"
              disabled={loading || sending || limitReached || !draft.trim()}
              aria-label="Send message"
            >
              ↑
            </button>
          </form>
          <div className="dc-composer-foot">
            {view ? (
              <span>
                {view.remaining} of {view.limit} discovery messages left
                {view.limit_reached
                  ? formatReset(view.resets_at)
                    ? ` · resets ${formatReset(view.resets_at)}`
                    : ""
                  : ""}
              </span>
            ) : (
              <span>Discovery chat · connect Vaultio when you&rsquo;re ready</span>
            )}
            {view && !showConnect && !limitReached ? (
              <button type="button" className="dc-link" onClick={() => setForceConnect(true)}>
                Connect Vaultio
              </button>
            ) : (
              <span className="dc-foot-note">Vaultio is the source of truth · humans approve</span>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
