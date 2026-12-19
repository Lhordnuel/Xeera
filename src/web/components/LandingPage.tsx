import { useState, type FormEvent } from "react";
import vaultioLogo from "../assets/vaultio-logo.webp";
import { XeeraFace } from "./XeeraFace";

function ArrowUp() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 19V5" />
      <path d="m6 11 6-6 6 6" />
    </svg>
  );
}

const STARTERS = [
  { label: "I'm hiring", prompt: "I'm hiring for a team" },
  { label: "I'm looking for work", prompt: "I'm looking for my next role" },
];

export function LandingPage({
  onSignIn,
  onOpen,
  onStart,
}: {
  onSignIn?: () => void;
  onOpen?: () => void;
  onStart: (prompt?: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const signedIn = Boolean(onOpen);

  function submit(event: FormEvent) {
    event.preventDefault();
    onStart(draft.trim() || undefined);
  }

  return (
    <div className="lp">
      <header className="lp-head">
        <div className="lp-wrap lp-head-inner">
          <div className="lp-brand">
            <img src={vaultioLogo} alt="" className="lp-brand-logo" />
            <span className="lp-brand-vaultio">Vaultio</span>
            <span className="lp-brand-slash" aria-hidden="true">/</span>
            <span className="lp-brand-name">Xeera</span>
          </div>
          {signedIn ? (
            <button type="button" className="lp-signin" onClick={onOpen}>Open Xeera</button>
          ) : (
            <button type="button" className="lp-signin" onClick={onSignIn}>Sign in</button>
          )}
        </div>
      </header>

      <main className="lp-main">
        <section className="lp-wrap lp-hero" aria-labelledby="lp-title">
          <h1 id="lp-title" className="lp-title">
            Say what you need.
            <br />
            <span>Xeera does the rest.</span>
          </h1>
          <p className="lp-sub">
            For hiring teams and talent. Xeera turns Vaultio evidence into a clear next step — nothing sends without you.
          </p>

          <form className="lp-prompt" onSubmit={submit}>
            <span className="lp-prompt-face" aria-hidden="true">
              <XeeraFace size={30} mood="happy" animated={false} />
            </span>
            <input
              className="lp-prompt-input"
              value={draft}
              maxLength={500}
              placeholder="Tell Xeera what you need…"
              aria-label="Message Xeera"
              autoComplete="off"
              enterKeyHint="send"
              onChange={(event) => setDraft(event.target.value)}
            />
            <button type="submit" className="lp-prompt-send" aria-label="Start chatting with Xeera">
              <ArrowUp />
            </button>
          </form>

          <div className="lp-starters" aria-label="Suggested openers">
            {STARTERS.map((starter) => (
              <button key={starter.label} type="button" className="lp-starter" onClick={() => onStart(starter.prompt)}>
                {starter.label}
              </button>
            ))}
          </div>
        </section>
      </main>

      <footer className="lp-foot">
        <div className="lp-wrap lp-foot-inner">
          <span>{signedIn ? "Signed in — pick up right where you left off." : "No sign-up needed · 25 free messages to start"}</span>
          <span className="lp-foot-meta">
            <a href="https://vaultio.tech" target="_blank" rel="noreferrer">Vaultio.tech ↗</a>
            <span aria-hidden="true">·</span>
            <span>© {new Date().getFullYear()} Xeera</span>
          </span>
        </div>
      </footer>
    </div>
  );
}
