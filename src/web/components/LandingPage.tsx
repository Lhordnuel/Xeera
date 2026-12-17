import vaultioLogo from "../assets/vaultio-logo.webp";

export function LandingPage({ onSignIn, onGetStarted }: { onSignIn: () => void; onGetStarted: () => void }) {
  return (
    <div className="landing">
      <header className="landing-nav">
        <div className="brand">
          <img src={vaultioLogo} alt="Vaultio" className="brand-logo brand-logo-light" />
          <span className="brand-name brand-name-light">Vaultio</span>
          <span className="brand-divider brand-divider-dark" />
          <span className="brand-product brand-product-dark">Xeera</span>
        </div>
        <div className="landing-nav-actions">
          <button type="button" className="landing-link" onClick={onSignIn}>Sign in</button>
          <button type="button" className="btn btn-light btn-sm" onClick={onGetStarted}>Get started</button>
        </div>
      </header>

      <section className="landing-hero">
        <div className="landing-hero-glow" aria-hidden="true" />
        <div className="landing-hero-grid">
          <div className="landing-hero-inner">
            <div className="landing-eyebrow"><span className="landing-dot" /> Xeera · AI work partner by Vaultio</div>
            <h1 className="landing-h1">Tell me the job you want.<br /><span>I'll do the rest.</span></h1>
            <p className="landing-sub">
              I'm Xeera — an AI work partner for talent and hiring teams. I turn Vaultio-verified evidence into honest reports, cited company research and a pitch you approve before anything leaves your hands.
            </p>
            <div className="landing-cta">
              <button type="button" className="landing-prompt" onClick={onGetStarted}>
                <span className="landing-prompt-text">Message Xeera…</span>
                <span className="landing-prompt-send" aria-hidden="true">↑</span>
              </button>
            </div>
            <div className="landing-chips">
              <button type="button" className="landing-chip" onClick={onGetStarted}>Find me sales roles</button>
              <button type="button" className="landing-chip" onClick={onGetStarted}>Screen my applicants</button>
              <button type="button" className="landing-chip" onClick={onGetStarted}>Research a company</button>
            </div>
          </div>

          <div className="landing-chat-card" aria-hidden="true">
            <div className="landing-chat-head">
              <span className="avatar">X</span>
              <div><b>Xeera</b><span>online · backed by Vaultio evidence</span></div>
            </div>
            <div className="landing-bubble landing-bubble-user">I want a Senior Account Executive role at a SaaS company.</div>
            <div className="landing-bubble landing-bubble-ai">Got it. What's your seniority, and which skills should I lead with?</div>
            <div className="landing-bubble landing-bubble-user">6 years. B2B Sales, CRM and Negotiation.</div>
            <div className="landing-bubble landing-bubble-ai">
              Here's your verified report: <b>B2B Sales — proven</b> by Vaultio Verified, <b>CRM — partial</b>, <b>Negotiation — not assessed</b>. Next I can find jobs and research the company with cited sources.
            </div>
            <div className="landing-card-row">
              <span className="pill pill-proven">Proven</span>
              <span className="pill pill-partial">Partial</span>
              <span className="pill pill-not_assessed">Not assessed</span>
              <span className="landing-card-note">Draft ready — never sent by Xeera</span>
            </div>
          </div>
        </div>
      </section>

      <div className="landing-ticker" aria-hidden="true">
        <div className="landing-ticker-track">
          {[0, 1].map((group) => (
            <div className="landing-ticker-group" key={group}>
              <span>Vaultio Verified evidence</span><span>·</span>
              <span>Cited company research</span><span>·</span>
              <span>Human-approved pitches</span><span>·</span>
              <span>Consent-gated invitations</span><span>·</span>
              <span>Never auto-rejected</span><span>·</span>
              <span>No invented claims</span><span>·</span>
            </div>
          ))}
        </div>
      </div>

      <section className="landing-section">
        <div className="landing-section-inner">
          <div className="landing-kicker">How it works</div>
          <h2 className="landing-h2">Three steps. You stay in control the whole way.</h2>
          <div className="landing-steps">
            <article className="landing-step">
              <div className="landing-step-num">01</div>
              <h3>Tell me what you want</h3>
              <p>Chat the way you'd text a friend. For talent: the role you're after. For hiring teams: the role whose applicants you need to screen.</p>
            </article>
            <article className="landing-step">
              <div className="landing-step-num">02</div>
              <h3>I read the evidence</h3>
              <p>Connect Vaultio with one approval. I read only what the connection allows — verified skills, evidence labels and real job listings.</p>
            </article>
            <article className="landing-step">
              <div className="landing-step-num">03</div>
              <h3>You approve, then send</h3>
              <p>Nothing leaves Xeera without you. Pitch drafts stay “draft ready — not sent by Xeera”. Invitations need your approval and candidate consent.</p>
            </article>
          </div>
        </div>
      </section>

      <section className="landing-section landing-section-alt">
        <div className="landing-section-inner">
          <div className="landing-kicker">Built for both sides</div>
          <h2 className="landing-h2">One partner. Two sides of hiring.</h2>
          <div className="landing-two">
            <article className="landing-panel">
              <span className="landing-panel-tag">For talent</span>
              <h3>Get hired on evidence, not adjectives.</h3>
              <ul>
                <li>Your own verified report from Vaultio — proven, partial and gaps, with deep links to verify more.</li>
                <li>Job matches from Vaultio first, plus web leads clearly labelled unverified.</li>
                <li>Company research where every claim carries its URL, quote and fetch time.</li>
                <li>A pitch built from your verified evidence. Edit it, approve it, copy or export it — Xeera never sends it for you.</li>
              </ul>
              <button type="button" className="btn btn-primary" onClick={onGetStarted}>Start your search</button>
            </article>
            <article className="landing-panel">
              <span className="landing-panel-tag landing-panel-tag-blue">For hiring teams</span>
              <h3>Screen existing applicants honestly.</h3>
              <ul>
                <li>Evidence-labelled screening reports from your Vaultio role's applicants.</li>
                <li>Missing evidence is never proof of inability — and Xeera never rejects or hires anyone.</li>
                <li>Assessment invitations are created only after you approve and confirm candidate consent.</li>
                <li>Every action is recorded in an append-only audit ledger.</li>
              </ul>
              <button type="button" className="btn btn-primary" onClick={onGetStarted}>Screen a role</button>
            </article>
          </div>
        </div>
      </section>

      <section className="landing-section">
        <div className="landing-section-inner">
          <div className="landing-kicker">Why you can trust it</div>
          <h2 className="landing-h2">Calm, cited, human-approved.</h2>
          <div className="landing-trust">
            <div className="landing-trust-item"><b>Evidence labels, always</b><span>Proven, partial, not shown, not assessed. Never upgraded without Vaultio evidence.</span></div>
            <div className="landing-trust-item"><b>Real citations only</b><span>Every company claim has a source URL, a verbatim quote and a fetch time. Unknowns are listed.</span></div>
            <div className="landing-trust-item"><b>Humans decide</b><span>Approval and consent gates before any invitation. No automatic rejection. No automatic sending.</span></div>
            <div className="landing-trust-item"><b>Your own account</b><span>Xeera keeps its own login and workspace. Vaultio remains the source of truth for your evidence.</span></div>
          </div>
        </div>
      </section>

      <section className="landing-final">
        <h2 className="landing-h2">Ready when you are.</h2>
        <p>Create an account in seconds. Connect Vaultio only when you're ready to use your real evidence.</p>
        <div className="landing-cta">
          <button type="button" className="btn btn-light" onClick={onGetStarted}>Get started free</button>
          <button type="button" className="btn btn-ghost-light" onClick={onSignIn}>Sign in</button>
        </div>
      </section>

      <footer className="landing-footer">
        <div className="brand">
          <img src={vaultioLogo} alt="Vaultio" className="brand-logo brand-logo-light" />
          <span className="brand-name brand-name-light">Vaultio</span>
          <span className="brand-divider brand-divider-dark" />
          <span className="brand-product brand-product-dark">Xeera</span>
        </div>
        <p>© {new Date().getFullYear()} Xeera by Vaultio. Evidence-backed. Human-approved.</p>
      </footer>
    </div>
  );
}
