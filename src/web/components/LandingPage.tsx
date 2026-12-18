import { useState, type FormEvent, type ReactNode } from "react";
import vaultioLogo from "../assets/vaultio-logo.webp";
import { HeroVisual, type HeroAudience } from "./HeroVisual";
import { XeeraCharacter, XeeraFace } from "./XeeraFace";

function ArrowRight({ className = "lp-i" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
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
    tab: "Tell Xeera",
    window: "xeera · new conversation",
    title: "Tell Xeera what you need.",
    body: "Chat the way you'd text a friend. A role you're hiring for, or the job you want.",
  },
  {
    tab: "Reads evidence",
    window: "xeera · evidence report",
    title: "Xeera reads the evidence.",
    body: "Verified skills, what each label means, and real job listings.",
  },
  {
    tab: "You approve",
    window: "xeera · approval",
    title: "You approve, then it goes.",
    body: "Report and pitch drafts stay drafts until you send them, and invitations wait on candidate consent.",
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

const HERO_COPY: Record<
  HeroAudience,
  {
    bubble: string;
    placeholder: string;
    chips: string[];
  }
> = {
  talent: {
    bubble: "Hi, I'm Xeera — tell me what you're looking for",
    placeholder: "Message Xeera — e.g. “I'm looking for a product design role”",
    chips: ["I'm looking for my next role", "Find jobs anywhere in the world", "How does Xeera work?"],
  },
  hiring: {
    bubble: "Hi, I'm Xeera — show me who's on your role",
    placeholder: "Message Xeera — e.g. “Screen applicants for my Senior Backend role”",
    chips: ["I'm hiring for a team", "Screen applicants on my role", "How does Xeera work?"],
  },
};

const REPORT_ROWS = [
  { tone: "ok", label: "Proven", skill: "System design", note: "Vaultio Verified assessment · 14 Dec" },
  { tone: "warn", label: "Partial", skill: "Kubernetes", note: "Some evidence, not full — never presented as proven" },
  { tone: "accent", label: "Not assessed", skill: "Payments domain", note: "Not evaluated by a relevant Vaultio assessment yet" },
  { tone: "muted", label: "Not shown", skill: "Go", note: "No evidence in the records reviewed" },
] as const;

const GUARDRAILS = [
  {
    icon: <Icon><path d="M18 6 6 18" /><path d="m6 6 12 12" /></Icon>,
    title: "Drafts are never sent by Xeera.",
    body: "Pitch drafts stay “draft ready — not sent by Xeera” until you copy, export or send them from your own mailbox.",
  },
  {
    icon: <Icon><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="m16 11 2 2 4-4" /></Icon>,
    title: "Invitations need your approval and the candidate's consent.",
    body: "A human approves every invitation, and the candidate consents before anything is sent.",
  },
  {
    icon: <Icon><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /><path d="M12 8v4" /><path d="M12 16h.01" /></Icon>,
    title: "No auto-reject. Xeera never rejects or hires anyone.",
    body: "Missing evidence is never proof of inability, and no one is rejected or hired automatically.",
  },
  {
    icon: <Icon><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></Icon>,
    title: "Every action is recorded in an audit ledger.",
    body: "Append-only, tenant-isolated and reviewable — with a durable outbox for retries.",
  },
  {
    icon: <Icon><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6" /><path d="M8 13h8" /><path d="M8 17h5" /></Icon>,
    title: "Cited, not guessed.",
    body: "Every company claim carries a source URL, a verbatim quote and a fetch time. Unknowns are listed as unknown.",
  },
  {
    icon: <Icon><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></Icon>,
    title: "Only what the connection allows.",
    body: "Xeera reads only the Vaultio scopes you grant, with encrypted keys and no automatic external side effects.",
  },
];

/** Resend-style tabbed window for the three steps. */
function StepShowcase({ onStart }: { onStart: (prompt?: string) => void }) {
  const [step, setStep] = useState(0);
  const active = STEPS[step];
  return (
    <div className="lp-showcase">
      <div className="lp-tabs" role="tablist" aria-label="How it works">
        {STEPS.map((item, index) => (
          <button
            key={item.tab}
            type="button"
            role="tab"
            id={`lp-step-tab-${index}`}
            aria-selected={step === index}
            aria-controls="lp-step-window"
            className={step === index ? "lp-tab lp-tab-on" : "lp-tab"}
            onClick={() => setStep(index)}
          >
            <span className="lp-tab-num">0{index + 1}</span>
            {item.tab}
          </button>
        ))}
      </div>

      <div id="lp-step-window" role="tabpanel" aria-labelledby={`lp-step-tab-${step}`} className="lp-window">
        <div className="lp-window-bar">
          <span className="lp-window-dots" aria-hidden="true"><i /><i /><i /></span>
          <span className="lp-window-title">{active.window}</span>
          <span className="lp-chip lp-window-chip">Illustrative</span>
        </div>
        <div className="lp-window-body lp-window-body-split">
          <div className="lp-window-copy">
            <span className="lp-window-step">Step 0{step + 1}</span>
            <h3 className="lp-h3">{active.title}</h3>
            <p className="lp-lead lp-window-lead">{active.body}</p>
            <ul className="lp-window-points">
              {step === 0 ? (
                <>
                  <li><span className="lp-check"><Check /></span>No sign-up form — start in chat</li>
                  <li><span className="lp-check"><Check /></span>One question at a time, like a colleague</li>
                </>
              ) : step === 1 ? (
                <>
                  <li><span className="lp-check"><Check /></span>Four labels: proven, partial, not assessed, not shown</li>
                  <li><span className="lp-check"><Check /></span>Every company claim cited with URL, quote and fetch time</li>
                </>
              ) : (
                <>
                  <li><span className="lp-check"><Check /></span>You approve every invitation — nothing auto-sends</li>
                  <li><span className="lp-check"><Check /></span>Candidate consent comes first; no auto-reject</li>
                </>
              )}
            </ul>
          </div>

          <div className="lp-window-visual">
            {step === 0 ? (
              <div className="lp-chat-body">
                <div className="lp-bubble lp-bubble-user">Screen the applicants on my Senior Backend role.</div>
                <div className="lp-bubble lp-bubble-ai">
                  On it — reading the role and its applicants from Vaultio. Nothing is sent without your approval.
                </div>
                <div className="lp-hero-chips lp-chips-left">
                  <span className="lp-hero-chip lp-chip-static">Screen a role</span>
                  <span className="lp-hero-chip lp-chip-static">Find jobs for me</span>
                  <span className="lp-hero-chip lp-chip-static">Research a company</span>
                </div>
              </div>
            ) : step === 1 ? (
              <div className="lp-chat-body">
                <div className="lp-skill-rows">
                  {REPORT_ROWS.map((row) => (
                    <div key={row.skill} className="lp-skill-row">
                      <span className={`lp-pill lp-tone-${row.tone}`}>{row.label}</span>
                      <div><b>{row.skill}</b><span className="lp-skill-note">{row.note}</span></div>
                    </div>
                  ))}
                </div>
                <p className="lp-panel-note">Missing evidence is never proof of inability.</p>
              </div>
            ) : (
              <div className="lp-chat-body">
                <div className="lp-approval">
                  <div className="lp-approval-head">
                    <span className="lp-pill lp-tone-accent">Approval needed</span>
                    <span className="lp-chip">Nothing sent yet</span>
                  </div>
                  <div className="lp-approval-rows">
                    <div><b>Invitation batch</b><span>Senior Backend Engineer · 6 candidates</span></div>
                    <div><b>Consent + email</b><span>Verified by Vaultio before anything is sent</span></div>
                    <div><b>Delivery</b><span>Vaultio emails the invite; failures stay retryable</span></div>
                  </div>
                  <div className="lp-approval-actions">
                    <span className="lp-mock-btn lp-mock-btn-primary">Approve &amp; send</span>
                    <span className="lp-mock-btn">Not now</span>
                  </div>
                </div>
                <p className="lp-panel-note">Report and pitch drafts stay drafts until you send them.</p>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="lp-window-links">
        <button type="button" className="lp-textlink" onClick={() => onStart()}>
          Talk to Xeera <ArrowRight />
        </button>
        <a href="#evidence" className="lp-textlink">See the evidence <ArrowRight /></a>
      </div>
    </div>
  );
}

export function LandingPage({
  onSignIn,
  onStart,
}: {
  onSignIn: () => void;
  onStart: (prompt?: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [audience, setAudience] = useState<HeroAudience>("talent");
  const copy = HERO_COPY[audience];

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
            <a href="#how" className="lp-navlink">How it works</a>
            <a href="#teams" className="lp-navlink">For hiring teams</a>
            <a href="#talent" className="lp-navlink">For talent</a>
            <a href="#evidence" className="lp-navlink">Evidence</a>
            <a href="#guardrails" className="lp-navlink">Guardrails</a>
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
        {/* Hero — Resend-style centered headline, live prompt and animated visual */}
        <section className="lp-hero">
          <div className="lp-glow" aria-hidden="true" />
          <div className="lp-blueprint" aria-hidden="true" />
          <div className="lp-wrap lp-hero-inner">
            <div className="lp-face-stage">
              <div className="lp-face-halo" aria-hidden="true" />
              <XeeraCharacter size={226} mood={audience === "hiring" ? "listening" : "happy"} title="Xeera" />
              <div className="lp-face-bubble">
                <span className="lp-face-dot" aria-hidden="true" />
                {copy.bubble}
                <span className="lp-face-typing" aria-hidden="true"><i /><i /><i /></span>
              </div>
            </div>

            <div className="lp-segment" role="tablist" aria-label="Choose your perspective">
              <button
                type="button"
                role="tab"
                aria-selected={audience === "talent"}
                className={audience === "talent" ? "lp-segment-btn lp-segment-on" : "lp-segment-btn"}
                onClick={() => setAudience("talent")}
              >
                For talent
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={audience === "hiring"}
                className={audience === "hiring" ? "lp-segment-btn lp-segment-on" : "lp-segment-btn"}
                onClick={() => setAudience("hiring")}
              >
                For hiring teams
              </button>
            </div>

            <p className="lp-eyebrow">Xeera · AI work partner by Vaultio</p>
            <h1 className="lp-display">
              Say what you <span className="lp-underline">need</span>.
              <br />
              <span className="lp-display-soft">Xeera does the rest.</span>
            </h1>
            <p className="lp-lead lp-hero-lead lp-hero-lead-wide">
              A conversation, not a dashboard. Hiring teams get the Vaultio report without opening Vaultio. Talent pitches from a
              Vaultio Verified record instead of a CV.
            </p>

            <form className="lp-prompt-form" onSubmit={submit}>
              <span className="lp-prompt-face" aria-hidden="true">
                <XeeraFace size={30} mood="listening" />
              </span>
              <input
                className="lp-prompt-input"
                value={draft}
                maxLength={500}
                placeholder={copy.placeholder}
                aria-label="Message Xeera"
                onChange={(event) => setDraft(event.target.value)}
              />
              <button type="submit" className="lp-prompt-send" aria-label="Start chatting with Xeera">↑</button>
            </form>
            <div className="lp-hero-chips" aria-label="Suggested openers">
              {copy.chips.map((chip) => (
                <button key={chip} type="button" className="lp-hero-chip" onClick={() => onStart(chip)}>
                  {chip}
                </button>
              ))}
            </div>
            <p className="lp-micro">No sign-up form. 25 free discovery messages. Connect Vaultio when you&rsquo;re ready.</p>

            <HeroVisual audience={audience} />
          </div>
        </section>

        {/* Trust strip */}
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

        {/* How it works — Resend "Integrate" style: centered heading, tabs, window */}
        <section id="how" className="lp-section lp-bordered">
          <div className="lp-wrap">
            <div className="lp-center">
              <p className="lp-eyebrow">How it works</p>
              <h2 className="lp-h2">Three steps.</h2>
              <p className="lp-lead lp-center-lead">
                One conversation from first message to approved send. No dashboard to learn, no forms to fill — pick a step to see it.
              </p>
            </div>
            <StepShowcase onStart={onStart} />
          </div>
        </section>

        {/* No tool to learn — Resend "First-class experience" style: centered heading + live showcase */}
        <section id="engine" className="lp-section lp-bordered">
          <div className="lp-wrap">
            <div className="lp-center">
              <p className="lp-eyebrow">No tool to learn</p>
              <h2 className="lp-h2">
                Nobody learns Vaultio.
                <br />
                <span className="lp-soft">They just get the result.</span>
              </h2>
              <p className="lp-lead lp-center-lead">
                You hire a firm, you don&rsquo;t buy screening software. The role is already in Vaultio, the assessments are built, the
                grading runs.
              </p>
              <p className="lp-lead lp-center-lead lp-center-lead-next">
                Xeera is the front door, Vaultio is the engine underneath. You ask in the chat, Xeera calls Vaultio, and the report comes
                back with the scores, the must-have skills and the next action.
              </p>
            </div>

            <div className="lp-window lp-showcase-window">
              <div className="lp-window-bar">
                <span className="lp-window-dots" aria-hidden="true"><i /><i /><i /></span>
                <span className="lp-window-title">xeera · chat → vaultio → report</span>
                <span className="lp-chip lp-window-chip">Illustrative</span>
              </div>
              <div className="lp-window-body lp-showcase-grid">
                <div className="lp-chat-body">
                  <div className="lp-bubble lp-bubble-user">Screen the applicants on my Senior Backend role.</div>
                  <div className="lp-bubble lp-bubble-ai">
                    The report is back with the scores, the must-have skills and the next action.
                  </div>
                  <div className="lp-panel-note">You never open Vaultio. Xeera calls it for you.</div>
                </div>
                <div className="lp-chat-body">
                  <div className="lp-engine-card">
                    <div className="lp-engine-head">
                      <img src={vaultioLogo} alt="" />
                      <div>
                        <b>Vaultio engine underneath</b>
                        <span>Role, assessments and grading already live there.</span>
                      </div>
                    </div>
                    <ul className="lp-engine-steps">
                      <li><span className="lp-engine-dot"><Check /></span>Role already in Vaultio</li>
                      <li><span className="lp-engine-dot"><Check /></span>Assessments built</li>
                      <li><span className="lp-engine-dot"><Check /></span>Grading runs</li>
                    </ul>
                  </div>
                  <div className="lp-skill-rows">
                    <div className="lp-skill-row">
                      <span className="lp-pill lp-tone-accent">Scores</span>
                      <div><b>42 applicants read</b><span className="lp-skill-note">Every requirement labelled from Vaultio records</span></div>
                    </div>
                    <div className="lp-skill-row">
                      <span className="lp-pill lp-tone-ok">Must-have skills</span>
                      <div><b>5 requirements checked</b><span className="lp-skill-note">What each skill is proven on, and what is not</span></div>
                    </div>
                    <div className="lp-skill-row">
                      <span className="lp-pill lp-tone-warn">Next action</span>
                      <div><b>Invite 6 candidates to a Vaultio assessment</b><span className="lp-skill-note">Waiting on your approval — nothing sent</span></div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <div className="lp-showcase-cta">
              <button type="button" className="lp-btn" onClick={() => onStart()}>
                Talk to Xeera <ArrowRight />
              </button>
            </div>
          </div>
        </section>

        {/* Hiring teams — Resend feature block: copy + product window */}
        <section id="teams" className="lp-section lp-bordered">
          <div className="lp-wrap lp-split">
            <div>
              <p className="lp-eyebrow">Hiring teams</p>
              <h2 className="lp-h2">See their evidence before you interview.</h2>
              <p className="lp-lead lp-split-lead">
                Point Xeera at a role and it screens the applicants already on it, then hands you a report you can defend. What each skill
                is proven on, what is only partial, what was never assessed.
              </p>
              <p className="lp-lead lp-split-lead lp-split-lead-next">
                Every report ends with one next action and the exact thing to probe in the interview. You approve every invitation, and
                nothing is rejected automatically.
              </p>
              <div className="lp-cta-row">
                <button type="button" className="lp-btn" onClick={() => onStart("Screen applicants on my role")}>
                  Screen a role <ArrowRight />
                </button>
                <a href="#evidence" className="lp-textlink">How the labels work <ArrowRight /></a>
              </div>
            </div>
            <div className="lp-split-panel">
              <div className="lp-panel lp-side-panel">
                <div className="lp-chat-head">
                  <XeeraFace size={34} mood="thinking" />
                  <div className="lp-chat-title"><b>Xeera</b><span>screening report · Senior Backend Engineer</span></div>
                  <span className="lp-chip">Illustrative</span>
                </div>
                <div className="lp-chat-body">
                  <div className="lp-bubble lp-bubble-user">Screen the applicants on my Senior Backend role.</div>
                  <div className="lp-skill-rows">
                    {REPORT_ROWS.map((row) => (
                      <div key={row.skill} className="lp-skill-row">
                        <span className={`lp-pill lp-tone-${row.tone}`}>{row.label}</span>
                        <div><b>{row.skill}</b><span className="lp-skill-note">{row.note}</span></div>
                      </div>
                    ))}
                  </div>
                  <div className="lp-next-action">
                    <span className="lp-next-action-label">Next action</span>
                    <p>Invite the 6 candidates with proven must-have skills to a Vaultio assessment.</p>
                    <p className="lp-probe"><b>Probe in the interview:</b> how they would keep a live migration safe under load.</p>
                  </div>
                  <p className="lp-panel-note">You approve every invitation. Nothing is rejected automatically.</p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* Talent — reversed feature block: product window + copy */}
        <section id="talent" className="lp-section lp-bordered">
          <div className="lp-wrap lp-split lp-split-reverse">
            <div>
              <p className="lp-eyebrow">Talent</p>
              <h2 className="lp-h2">A message with a reason in it.</h2>
              <p className="lp-lead lp-split-lead">
                Xeera reads your verified record, finds live roles that fit, and looks at what a company&rsquo;s own customers complain
                about, in reviews or in public. Where there is a real problem your evidence can answer, the draft names it. Where there
                isn&rsquo;t, it doesn&rsquo;t invent one.
              </p>
              <p className="lp-lead lp-split-lead lp-split-lead-next">
                You see the quote and the date behind it, edit it, and send from your own mailbox.
              </p>
              <div className="lp-cta-row">
                <button type="button" className="lp-btn" onClick={() => onStart("I'm looking for my next role")}>
                  Start your search <ArrowRight />
                </button>
                <a href="#evidence" className="lp-textlink">Real citations only <ArrowRight /></a>
              </div>
            </div>
            <div className="lp-split-panel">
              <div className="lp-panel lp-side-panel">
                <div className="lp-chat-head">
                  <XeeraFace size={34} mood="happy" />
                  <div className="lp-chat-title"><b>Xeera</b><span>pitch draft · Senior Account Executive</span></div>
                  <span className="lp-chip">Illustrative</span>
                </div>
                <div className="lp-chat-body">
                  <div className="lp-bubble lp-bubble-user">Draft my pitch for this role.</div>
                  <div className="lp-cite-card">
                    <div className="lp-cite-top"><span className="lp-pill lp-tone-warn">Cited review</span><span className="lp-cite-url">reviews.example.com/acme</span></div>
                    <p className="lp-cite-quote">&ldquo;Support tickets sit for three days and we can&rsquo;t see status.&rdquo;</p>
                    <span className="lp-cite-meta">Customer review · 12 Nov 2026 · fetched 2 min ago</span>
                  </div>
                  <div className="lp-skill-rows">
                    <div className="lp-skill-row">
                      <span className="lp-pill lp-tone-ok">Proven</span>
                      <div><b>Customer onboarding</b><span className="lp-skill-note">Vaultio Verified assessment — answers the complaint above</span></div>
                    </div>
                    <div className="lp-skill-row">
                      <span className="lp-pill lp-tone-warn">Partial</span>
                      <div><b>Support operations</b><span className="lp-skill-note">Relevant evidence exists, not full — shown as partial, never as proven</span></div>
                    </div>
                  </div>
                  <div className="lp-draft-card">
                    <div className="lp-draft-head"><b>Draft excerpt</b><span className="lp-chip">Draft — not sent</span></div>
                    <p>
                      &ldquo;Your customers mention waiting days for a status update. In my last role I cut first-response time from three
                      days to four hours — verified in my Vaultio record.&rdquo;
                    </p>
                    <p className="lp-draft-foot">Edit it, then copy or send from your own mailbox. Xeera never sends it for you.</p>
                  </div>
                  <p className="lp-panel-note">No real problem to cite? Xeera doesn&rsquo;t invent one.</p>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* The evidence — kept as is */}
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

        {/* Guardrails — Resend "Reach humans, not spam folders" style: centered head + feature grid + quote card */}
        <section id="guardrails" className="lp-section lp-bordered">
          <div className="lp-wrap">
            <div className="lp-center">
              <p className="lp-eyebrow">Guardrails</p>
              <h2 className="lp-h2">Nothing leaves without you.</h2>
              <p className="lp-lead lp-center-lead">
                Xeera is built so nothing leaves your hands without you — and nothing is claimed without evidence.
              </p>
            </div>
            <div className="lp-guard-grid">
              {GUARDRAILS.map((item) => (
                <article key={item.title} className="lp-guard">
                  {item.icon}
                  <h3>{item.title}</h3>
                  <p>{item.body}</p>
                </article>
              ))}
            </div>
            <figure className="lp-quote">
              <div className="lp-quote-mark">
                <img src={vaultioLogo} alt="" />
                The evidence standard
              </div>
              <blockquote>&ldquo;Missing evidence is never proof of inability.&rdquo;</blockquote>
              <figcaption className="lp-quote-by">
                Every skill carries one of four labels, earned from Vaultio records. A Vaultio Verified assessment is the only thing that
                earns Proven.
              </figcaption>
            </figure>
          </div>
        </section>

        {/* Close — final CTA */}
        <section className="lp-section lp-cta-section">
          <div className="lp-wrap">
            <div className="lp-cta">
              <div className="lp-cta-face" aria-hidden="true">
                <XeeraCharacter size={112} mood="happy" />
              </div>
              <p className="lp-eyebrow lp-eyebrow-invert">Ready when you are</p>
              <h2 className="lp-h2">Start with a conversation.</h2>
              <p className="lp-cta-lead">
                Tell Xeera what you need. Connect Vaultio when you&rsquo;re ready to use your real evidence, and the chat carries over.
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
              <span className="lp-footer-status"><i aria-hidden="true" /> Built on Vaultio</span>
            </div>
            <div className="lp-footer-col">
              <h4>Product</h4>
              <a href="#how">How it works</a>
              <a href="#engine">No tool to learn</a>
              <a href="#teams">For hiring teams</a>
              <a href="#talent">For talent</a>
              <a href="#evidence">The evidence</a>
            </div>
            <div className="lp-footer-col">
              <h4>Trust</h4>
              <a href="#guardrails">Guardrails</a>
              <span>Evidence labels, always</span>
              <span>Cited research only</span>
              <span>Human approval + consent</span>
              <span>Append-only audit ledger</span>
            </div>
            <div className="lp-footer-col">
              <h4>Account</h4>
              <button type="button" onClick={onSignIn}>Sign in</button>
              <button type="button" onClick={() => onStart()}>Talk to Xeera</button>
              <button type="button" onClick={() => onStart("I'm hiring for a team")}>Screen a role</button>
              <button type="button" onClick={() => onStart("I'm looking for my next role")}>Start your search</button>
            </div>
            <div className="lp-footer-col">
              <h4>Vaultio</h4>
              <a href="https://vaultio.tech" target="_blank" rel="noreferrer">Vaultio home</a>
              <span>Source of truth for roles, applicants, evidence and jobs.</span>
            </div>
          </div>
          <div className="lp-footer-bottom">
            <p>© {new Date().getFullYear()} Xeera by Vaultio. All rights reserved.</p>
            <p>Xeera by Vaultio.</p>
          </div>
        </div>
      </footer>
    </div>
  );
}
