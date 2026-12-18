import { useState, type FormEvent, type ReactNode } from "react";
import vaultioLogo from "../assets/vaultio-logo.webp";
import { XeeraCharacter, XeeraFace } from "./XeeraFace";

function ArrowRight({ className = "lp-i" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </svg>
  );
}

function ArrowUpRight() {
  return (
    <svg className="lp-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 17 17 7" />
      <path d="M7 7h10v10" />
    </svg>
  );
}

function Check() {
  return (
    <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg className="lp-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}

const RIBBON = [
  "Vaultio Verified evidence",
  "Cited company research",
  "Human approval",
  "Consent-gated invitations",
  "Never auto-rejected",
  "No invented claims",
];

const STEPS = [
  {
    title: "Tell Xeera what you want.",
    body: "Chat the way you'd text a friend. Talent: the role you're after. Hiring teams: the role whose applicants you need to screen.",
  },
  {
    title: "Xeera reads the evidence.",
    body: "Connect Vaultio with one approval. Xeera reads only what the connection allows — verified skills, evidence labels and real job listings.",
  },
  {
    title: "You approve. Then send.",
    body: "Nothing leaves Xeera without you. Pitch drafts stay “draft ready — not sent by Xeera”. Invitations need your approval and candidate consent.",
  },
];

const PERSONALITY = [
  {
    mood: "listening" as const,
    trait: "Curious",
    title: "Asks first, assumes never.",
    body: "One good question at a time — whether you're hunting for your next role or hiring for your team — so Xeera understands what you actually need.",
  },
  {
    mood: "idle" as const,
    trait: "Honest",
    title: "Only says what the evidence supports.",
    body: "Proven, partial, not shown, not assessed. No invented skills, companies or claims — what's unknown is listed as unknown.",
  },
  {
    mood: "happy" as const,
    trait: "On your side",
    title: "Researches and drafts. You decide.",
    body: "Nothing leaves Xeera without you. No automatic sending, no automatic rejection — you approve, and candidate consent comes first.",
  },
];

const EVIDENCE = [
  {
    label: "Proven",
    tone: "ok",
    title: "Direct assessment evidence",
    body: "A Vaultio Verified assessment demonstrates the skill. Nothing else earns this label.",
  },
  {
    label: "Partial",
    tone: "warn",
    title: "Some evidence, not full",
    body: "Relevant evidence exists but does not fully verify the skill. Never presented as proven.",
  },
  {
    label: "Not assessed",
    tone: "accent",
    title: "Claimed, not evaluated yet",
    body: "The skill has not been evaluated by a relevant Vaultio assessment. A verification step can help.",
  },
  {
    label: "Not shown",
    tone: "muted",
    title: "No evidence in the records",
    body: "Nothing relevant was available in the Vaultio records reviewed. This is not evidence of inability.",
  },
] as const;

const CHIPS = ["I'm looking for my next role", "I'm hiring for a team", "How does Xeera work?"];

export function LandingPage({
  onSignIn,
  onStart,
}: {
  onSignIn: () => void;
  onStart: (prompt?: string) => void;
}) {
  const [draft, setDraft] = useState("");

  function submit(event: FormEvent) {
    event.preventDefault();
    onStart(draft.trim() || undefined);
  }

  return (
    <div className="lp">
      <header className="lp-nav">
        <div className="lp-wrap lp-nav-inner">
          <button type="button" className="lp-brand" aria-label="Xeera by Vaultio — home" onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}>
            <img src={vaultioLogo} alt="" className="lp-brand-logo" />
            <span className="lp-brand-name">Vaultio</span>
            <span className="lp-brand-divider" />
            <span className="lp-brand-pill">Xeera</span>
          </button>
          <nav className="lp-navlinks" aria-label="Main">
            <a href="#xeera" className="lp-navlink">Meet Xeera</a>
            <a href="#how" className="lp-navlink">How it works</a>
            <a href="#evidence" className="lp-navlink">Evidence</a>
            <a href="#teams" className="lp-navlink">For teams</a>
          </nav>
          <div className="lp-nav-actions">
            <button type="button" className="lp-navlink lp-plain" onClick={onSignIn}>Sign in</button>
            <button type="button" className="lp-btn lp-btn-sm" onClick={() => onStart()}>
              Start free
              <ArrowRight />
            </button>
          </div>
        </div>
      </header>

      <main>
        {/* Hero — Xeera's face, personality and a live prompt */}
        <section className="lp-hero">
          <div className="lp-glow" aria-hidden="true" />
          <div className="lp-blueprint" aria-hidden="true" />
          <div className="lp-wrap lp-hero-inner">
            <div className="lp-face-stage">
              <div className="lp-face-halo" aria-hidden="true" />
              <XeeraCharacter size={226} mood="happy" title="Xeera" />
              <div className="lp-face-bubble">
                <span className="lp-face-dot" aria-hidden="true" />
                Hi, I&rsquo;m Xeera — tell me what you&rsquo;re looking for
                <span className="lp-face-typing" aria-hidden="true"><i /><i /><i /></span>
              </div>
            </div>

            <p className="lp-eyebrow">Xeera · AI work partner by Vaultio</p>
            <h1 className="lp-display">
              Tell me the <span className="lp-underline">job</span> you want.
              <br />
              <span className="lp-display-soft">I&rsquo;ll do the rest.</span>
            </h1>
            <p className="lp-lead lp-hero-lead">
              No sign-up form — just a conversation with Xeera. Say what you&rsquo;re after, and when you&rsquo;re ready connect Vaultio so
              Xeera can read your verified evidence, find the jobs, cite the research and draft the pitch you approve.
            </p>

            <form className="lp-prompt-form" onSubmit={submit}>
              <span className="lp-prompt-face" aria-hidden="true">
                <XeeraFace size={30} mood="listening" />
              </span>
              <input
                className="lp-prompt-input"
                value={draft}
                maxLength={500}
                placeholder="Message Xeera — e.g. “I'm looking for a product design role”"
                aria-label="Message Xeera"
                onChange={(event) => setDraft(event.target.value)}
              />
              <button type="submit" className="lp-prompt-send" aria-label="Start chatting with Xeera">↑</button>
            </form>
            <div className="lp-hero-chips" aria-label="Suggested openers">
              {CHIPS.map((chip) => (
                <button key={chip} type="button" className="lp-hero-chip" onClick={() => onStart(chip)}>
                  {chip}
                </button>
              ))}
            </div>
            <p className="lp-micro">
              No sign-up form · 25 free discovery messages · Connect Vaultio when you&rsquo;re ready ·{" "}
              <button type="button" className="lp-inline-link" onClick={onSignIn}>Sign in</button>
            </p>

            {/* Chat preview — Boardy-style conversation with inline evidence card */}
            <div className="lp-panel lp-chat-panel">
              <div className="lp-chat-head">
                <XeeraFace size={34} mood="idle" />
                <div className="lp-chat-title">
                  <b>Xeera</b>
                  <span>online · backed by Vaultio evidence</span>
                </div>
                <span className="lp-chip">Illustrative</span>
              </div>
              <div className="lp-chat-body">
                <div className="lp-bubble lp-bubble-user">I want a Senior Account Executive role at a SaaS company.</div>
                <div className="lp-bubble lp-bubble-ai">Got it. What&rsquo;s your seniority, and which skills should I lead with?</div>
                <div className="lp-bubble lp-bubble-user">6 years. B2B Sales, CRM and Negotiation.</div>
                <div className="lp-bubble lp-bubble-ai">
                  Here&rsquo;s your verified report: <b>B2B Sales — proven</b> by Vaultio Verified, <b>CRM — partial</b>, <b>Negotiation — not assessed</b>.
                </div>
                <div className="lp-report-card">
                  <div className="lp-inline-row">
                    <span className="lp-pill lp-tone-ok">Proven</span>
                    <b>B2B Sales</b>
                    <span>Vaultio Verified assessment met the bar.</span>
                  </div>
                  <div className="lp-inline-row">
                    <span className="lp-pill lp-tone-warn">Partial</span>
                    <b>CRM</b>
                    <span>Some evidence — not fully verified.</span>
                  </div>
                  <div className="lp-inline-row">
                    <span className="lp-pill lp-tone-accent">Not assessed</span>
                    <b>Negotiation</b>
                    <span>Claimed, not assessed yet.</span>
                  </div>
                </div>
                <div className="lp-bubble lp-bubble-ai">Next I can find matching jobs, research the company with cited sources and draft a pitch for you to approve.</div>
              </div>
              <button type="button" className="lp-prompt" onClick={() => onStart()}>
                <span className="lp-prompt-text">Message Xeera…</span>
                <span className="lp-prompt-send" aria-hidden="true">↑</span>
              </button>
            </div>
          </div>
        </section>

        {/* Ribbon */}
        <div className="lp-ribbon">
          <div className="lp-wrap lp-ribbon-inner">
            {RIBBON.map((item, index) => (
              <span key={item} className="lp-ribbon-item">
                {item}
                {index < RIBBON.length - 1 ? <span className="lp-ribbon-dot" aria-hidden="true" /> : null}
              </span>
            ))}
          </div>
        </div>

        {/* Meet Xeera — personality */}
        <section id="xeera" className="lp-section lp-bordered">
          <div className="lp-wrap">
            <div className="lp-center">
              <p className="lp-eyebrow">Meet Xeera</p>
              <h2 className="lp-h2">
                A partner with a face.
                <br />
                <span className="lp-soft">Not another form.</span>
              </h2>
              <p className="lp-lead lp-statement-lead">
                Xeera is the same character wherever you meet her — on this page, in your first chat, and inside your workspace. Calm,
                curious and honest about what the evidence says.
              </p>
            </div>
            <div className="lp-personality-grid">
              {PERSONALITY.map((item) => (
                <article key={item.trait} className="lp-personality-card lp-lift">
                  <div className="lp-personality-face">
                    <XeeraCharacter size={104} mood={item.mood} />
                  </div>
                  <span className="lp-personality-tag">{item.trait}</span>
                  <h3 className="lp-h3">{item.title}</h3>
                  <p>{item.body}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* Statement */}
        <section className="lp-section lp-bordered">
          <div className="lp-wrap lp-center">
            <p className="lp-eyebrow">The problem with guessing</p>
            <h2 className="lp-h2">
              A CV says what someone claims.
              <br />
              <span className="lp-soft">A pitch says what they hope.</span>
            </h2>
            <p className="lp-lead lp-statement-lead">
              So Xeera starts from <strong>Vaultio-verified evidence</strong>, labels every skill honestly, and backs every company claim
              with a <strong>source URL, a verbatim quote and a fetch time</strong>. What&rsquo;s unknown is listed as unknown.
            </p>
          </div>
        </section>

        {/* How it works */}
        <section id="how" className="lp-section lp-bordered">
          <div className="lp-wrap">
            <div className="lp-section-head">
              <div>
                <p className="lp-eyebrow">How it works</p>
                <h2 className="lp-h2">Three steps.<br />No guesswork.</h2>
              </div>
              <button type="button" className="lp-textlink" onClick={() => onStart()}>
                Talk to Xeera <ArrowRight />
              </button>
            </div>
            <div className="lp-steps">
              {STEPS.map((step, index) => (
                <article key={step.title} className="lp-step">
                  <div className="lp-step-top">
                    <span className="lp-step-num">0{index + 1}</span>
                    {index === 0 ? (
                      <Icon><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></Icon>
                    ) : index === 1 ? (
                      <Icon><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><path d="m9 12 2 2 4-4" /></Icon>
                    ) : (
                      <Icon><path d="M20 6 9 17l-5-5" /></Icon>
                    )}
                  </div>
                  <h3 className="lp-h3">{step.title}</h3>
                  <p className="lp-step-body">{step.body}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* Conversation */}
        <section className="lp-section lp-bordered">
          <div className="lp-wrap lp-split">
            <div>
              <p className="lp-eyebrow">Talk, don&rsquo;t fill forms</p>
              <h2 className="lp-h2">Just tell Xeera<br />what you need.</h2>
              <p className="lp-lead lp-split-lead">
                No dashboards to learn. Xeera talks like a colleague and answers with inline cards you can read, edit and approve.
              </p>
              <ul className="lp-checks">
                <li><span className="lp-check"><Check /></span><div><b>One conversation</b><span> — the whole flow happens in chat.</span></div></li>
                <li><span className="lp-check"><Check /></span><div><b>Inline evidence cards</b><span> — labels, citations and drafts right where you asked.</span></div></li>
                <li><span className="lp-check"><Check /></span><div><b>Draft ready — not sent</b><span> — copy, export or open in your own mail app.</span></div></li>
              </ul>
              <div className="lp-cta-row">
                <button type="button" className="lp-btn" onClick={() => onStart()}>
                  Start free <ArrowRight />
                </button>
                <button type="button" className="lp-btn lp-btn-outline" onClick={onSignIn}>Sign in</button>
              </div>
            </div>
            <div className="lp-split-panel">
              <div className="lp-panel lp-side-panel">
                <div className="lp-chat-head">
                  <XeeraFace size={34} mood="thinking" />
                  <div className="lp-chat-title"><b>Xeera</b><span>researching with citations</span></div>
                  <span className="lp-chip">Illustrative</span>
                </div>
                <div className="lp-chat-body">
                  <div className="lp-bubble lp-bubble-user">Research this company and draft my pitch.</div>
                  <div className="lp-bubble lp-bubble-ai">Here&rsquo;s what I found — every claim has its source, quote and fetch time.</div>
                  <div className="lp-cite-card">
                    <div className="lp-cite-top"><span className="lp-pill lp-tone-ok">Cited</span><span className="lp-cite-url">example.com/about</span></div>
                    <p className="lp-cite-quote">“We&rsquo;re expanding our mid-market sales team across Europe.”</p>
                    <span className="lp-cite-meta">Fetched 2 min ago · verbatim quote</span>
                  </div>
                  <div className="lp-bubble lp-bubble-ai">Pitch draft is ready from your verified evidence. Edit it, then copy or export — <b>not sent by Xeera</b>.</div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Evidence */}
        <section id="evidence" className="lp-section lp-bordered">
          <div className="lp-wrap lp-split lp-split-evidence">
            <div>
              <p className="lp-eyebrow">The evidence</p>
              <h2 className="lp-h2">Labels you<br />can defend.</h2>
              <p className="lp-lead lp-split-lead">
                Every skill carries one of four labels, earned from Vaultio records. Missing evidence is never proof of inability.
              </p>
              <ul className="lp-checks">
                <li><span className="lp-check"><Check /></span><div><b>Vaultio first</b><span> — the source of truth for skills, evidence and jobs.</span></div></li>
                <li><span className="lp-check"><Check /></span><div><b>Web second</b><span> — leads are clearly labelled unverified.</span></div></li>
                <li><span className="lp-check"><Check /></span><div><b>Real citations only</b><span> — URL, verbatim quote and fetch time on every claim.</span></div></li>
              </ul>
              <div className="lp-cta-row">
                <button type="button" className="lp-btn" onClick={() => onStart()}>
                  Start your search <ArrowRight />
                </button>
              </div>
            </div>
            <div className="lp-split-panel">
              <div className="lp-evidence-stack">
                {EVIDENCE.map((item) => (
                  <article key={item.label} className="lp-evidence-card lp-lift">
                    <div className="lp-evidence-head">
                      <span className={`lp-pill lp-tone-${item.tone}`}>{item.label}</span>
                    </div>
                    <h3>{item.title}</h3>
                    <p>{item.body}</p>
                  </article>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Capabilities strip */}
        <section className="lp-caps">
          <div className="lp-wrap">
            <div className="lp-caps-grid">
              <div className="lp-cap">
                <Icon><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></Icon>
                <h3>Vaultio first sourcing</h3>
                <p>Real jobs from Vaultio come first. Web leads are labelled unverified.</p>
              </div>
              <div className="lp-cap">
                <Icon><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M8 13h8" /><path d="M8 17h5" /></Icon>
                <h3>Cited company research</h3>
                <p>Every claim carries a URL, a verbatim quote and a fetch time.</p>
              </div>
              <div className="lp-cap">
                <Icon><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="m16 11 2 2 4-4" /></Icon>
                <h3>Human approval + consent</h3>
                <p>Invitations need your approval and confirmed candidate consent.</p>
              </div>
              <div className="lp-cap">
                <Icon><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><path d="M12 8v4" /><path d="M12 16h.01" /></Icon>
                <h3>No auto-reject</h3>
                <p>Xeera never rejects or hires anyone. Every action is audited.</p>
              </div>
            </div>
          </div>
        </section>

        {/* Integrity */}
        <section className="lp-section">
          <div className="lp-wrap">
            <div className="lp-integrity">
              <div className="lp-integrity-copy">
                <p className="lp-eyebrow">Guardrails, by default</p>
                <h2 className="lp-h2 lp-h2-sm">Calm, cited,<br />human-approved.</h2>
                <p className="lp-lead lp-integrity-lead">
                  Xeera is built so nothing leaves your hands without you — and nothing is claimed without evidence.
                </p>
              </div>
              <div className="lp-integrity-grid">
                <div className="lp-signal">
                  <Icon><path d="M18 6 6 18" /><path d="m6 6 12 12" /></Icon>
                  <h3>No automatic sending</h3>
                  <p>Pitch drafts stay “draft ready — not sent by Xeera”.</p>
                </div>
                <div className="lp-signal">
                  <Icon><path d="M20 6 9 17l-5-5" /></Icon>
                  <h3>Approval gates</h3>
                  <p>Typed tools, deterministic policy, human sign-off.</p>
                </div>
                <div className="lp-signal">
                  <Icon><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></Icon>
                  <h3>Append-only audit ledger</h3>
                  <p>Every action recorded, tenant-isolated and reviewable.</p>
                </div>
                <div className="lp-signal">
                  <Icon><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></Icon>
                  <h3>Your own account</h3>
                  <p>Xeera keeps its own login. Vaultio remains the source of truth.</p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Two paths */}
        <section className="lp-section lp-paths-section">
          <div className="lp-wrap">
            <p className="lp-eyebrow lp-paths-eyebrow">Two sides, one standard</p>
            <div className="lp-paths">
              <article id="talent" className="lp-path lp-lift">
                <div className="lp-path-top">
                  <p className="lp-eyebrow">For talent</p>
                  <XeeraFace size={30} mood="listening" />
                </div>
                <h3 className="lp-h3">Get hired on evidence, not adjectives.</h3>
                <p>Your verified report, matched jobs, cited company research and a pitch built from your evidence — you approve and send it.</p>
                <button type="button" className="lp-path-link" onClick={() => onStart("I'm looking for my next role")}>
                  Start your search <ArrowUpRight />
                </button>
              </article>
              <article id="teams" className="lp-path lp-lift">
                <div className="lp-path-top">
                  <p className="lp-eyebrow">For hiring teams</p>
                  <XeeraFace size={30} mood="happy" />
                </div>
                <h3 className="lp-h3">See their evidence, before you interview.</h3>
                <p>Screen the applicants already on your Vaultio role with labels you can defend, consent-gated invitations and humans in control.</p>
                <button type="button" className="lp-path-link" onClick={() => onStart("I'm hiring for a team")}>
                  Screen a role <ArrowUpRight />
                </button>
              </article>
            </div>
          </div>
        </section>

        {/* CTA banner */}
        <section className="lp-section lp-cta-section">
          <div className="lp-wrap">
            <div className="lp-cta">
              <div className="lp-cta-face" aria-hidden="true">
                <XeeraCharacter size={112} mood="happy" />
              </div>
              <p className="lp-eyebrow lp-eyebrow-invert">Ready when you are</p>
              <h2 className="lp-h2">Start with a conversation.</h2>
              <p className="lp-cta-lead">
                Say hi to Xeera — no sign-up form. Connect Vaultio only when you&rsquo;re ready to use your real evidence, and the chat carries over.
              </p>
              <div className="lp-hero-ctas lp-cta-btns">
                <button type="button" className="lp-btn lp-btn-invert" onClick={() => onStart()}>
                  Talk to Xeera <ArrowRight />
                </button>
                <button type="button" className="lp-btn lp-btn-ghost-invert" onClick={onSignIn}>Sign in</button>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="lp-footer">
        <div className="lp-wrap lp-footer-pad">
          <div className="lp-footer-grid">
            <div className="lp-footer-brand">
              <div className="lp-brand">
                <img src={vaultioLogo} alt="" className="lp-brand-logo" />
                <span className="lp-brand-name">Vaultio</span>
                <span className="lp-brand-divider" />
                <span className="lp-brand-pill">Xeera</span>
              </div>
              <p>Xeera is the AI work partner for talent and hiring teams — evidence-backed, human-approved, never invented.</p>
            </div>
            <div className="lp-footer-col">
              <h4>Product</h4>
              <a href="#xeera">Meet Xeera</a>
              <a href="#how">How it works</a>
              <a href="#evidence">Evidence</a>
              <a href="#teams">For hiring teams</a>
            </div>
            <div className="lp-footer-col">
              <h4>Account</h4>
              <button type="button" onClick={onSignIn}>Sign in</button>
              <button type="button" onClick={() => onStart()}>Talk to Xeera</button>
            </div>
            <div className="lp-footer-col">
              <h4>Trust</h4>
              <span>Evidence labels, always</span>
              <span>Cited research only</span>
              <span>Human approval + consent</span>
              <span>Append-only audit ledger</span>
            </div>
          </div>
          <div className="lp-footer-bottom">
            <p>© {new Date().getFullYear()} Xeera by Vaultio. All rights reserved.</p>
            <p>Evidence-backed. Human-approved.</p>
          </div>
        </div>
      </footer>
    </div>
  );
}
