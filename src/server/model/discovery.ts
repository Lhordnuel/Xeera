import type { XeeraConfig } from "../config";
import { generateModelValue, type ModelAcceptResult } from "./endpoints";
import { XEERA_HARD_RULES_LIST, XEERA_VOICE } from "./persona";

export interface DiscoveryTurn {
  role: "user" | "assistant";
  content: string;
}

export interface DiscoveryIntent {
  audience?: "talent" | "hiring" | null;
  role?: string | null;
  location?: string | null;
  updated_at?: string;
}

export interface DiscoveryReplyResult {
  text: string;
  source: "model" | "fallback";
}

/**
 * The discovery chat is a pre-account conversation. The model may only talk:
 * it cannot read Vaultio data, run tools, browse, create accounts or send
 * anything. These patterns reject replies that claim otherwise; on any failure
 * the deterministic fallback answers instead.
 */
const FORBIDDEN_CLAIM =
  /\b(?:i(?:'ve| have)|i already|i just)\s+(?:connected|linked|accessed|pulled|fetched|retrieved|sent|created|screened|shortlisted|rejected|hired|emailed|invited)\b|\byour vaultio (?:account|profile|evidence|data|records)\b[^.!?]{0,30}\b(?:is|has been|was)\s+(?:connected|linked|synced|imported|read)\b|\bi can (?:now )?see your (?:vaultio|verified|profile|evidence|applications?|applicants?|candidates?|roles?|report)\b/i;

const HELP_RE = /\b(what can you do|how does (?:this|xeera) work|what is xeera|who are you|how do you work|what do you do)\b/i;

const HIRING_SIGNAL =
  /\b(i(?:'m| am) hiring|we(?:'re| are) hiring|hire|recruit(?:ing|er)?|screen(?:ing)?|applicants?|candidates?|shortlist|job posting|post(?:ing)? a role|my team|our team|our role|my role|open role|open position|talent pipeline)\b/i;
const TALENT_SIGNAL =
  /\b(?:looking for|searching for|want|need|find(?: me)?|get(?: me)?|targeting|aiming for)\b[^.!?]{0,60}\b(?:job|role|work|position|opportunit(?:y|ies)|career)\b|\bjob search\b|\bmy (?:cv|resume|résumé|skills|experience|profile)\b|\b(?:next|new|target) role\b|\bopen to work\b|\bapply(?:ing)? (?:for|to)\b|\bi(?:'m| am) (?:a |an )?(?:senior |junior |lead |staff )?(?:engineer|developer|designer|manager|sales|marketer|marketing|analyst|writer|accountant|nurse|teacher|consultant|specialist|director)\b/i;

export function detectAudience(text: string): "talent" | "hiring" | null {
  const hiring = HIRING_SIGNAL.test(text);
  const talent = TALENT_SIGNAL.test(text);
  if (hiring && !talent) return "hiring";
  if (talent && !hiring) return "talent";
  if (hiring && talent) {
    // "screen the applicants for a sales role" reads as hiring; "find me a job" as talent.
    return /\b(screen|applicants?|candidates?|shortlist|hire|hiring|recruit)\b/i.test(text) ? "hiring" : "talent";
  }
  return null;
}

/** Pull a short role phrase out of a user message for onboarding context (best effort). */
export function detectRole(text: string): string | null {
  const patterns = [
    /\b(?:looking for|find me|want|targeting|hiring(?: for)?|screen(?: the applicants for)?|role(?: is|:)?)\s+(?:a |an |my |the )?([A-Za-z][A-Za-z0-9 /+#.-]{2,60}?)(?:\s+(?:role|position|job|at|in|with|for)\b|[.!?,]|$)/i,
    /\b(senior|junior|lead|staff|principal|head of)\s+([A-Za-z][A-Za-z0-9 /+#.-]{2,50}?)(?:\s+(?:role|position|job|at|in|for)\b|[.!?,]|$)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (!match) continue;
    const phrase = (match.length > 2 && /^(senior|junior|lead|staff|principal|head of)$/i.test(match[1]) ? `${match[1]} ${match[2]}` : match[1]).trim();
    if (phrase.length >= 3 && phrase.length <= 60 && !/^(a|an|the|role|job|work|something|anything)$/i.test(phrase)) return phrase;
  }
  return null;
}

const SYSTEM_PROMPT = [
  "You are Xeera, Vaultio's work partner, chatting with a visitor during discovery — before they have connected a Vaultio account.",
  "",
  XEERA_VOICE,
  "",
  "In this conversation:",
  "- Be a real person to talk to first, and work out naturally whether they are looking for work (talent) or hiring for a team, and what role, skills, location or hiring need they have in mind. Only ask for that when it's actually unclear from what they said; if they just want to talk or ask something, engage with that instead of running an intake.",
  "- Answer the visitor's actual question directly first, in your own words — never dodge a question, never reply with a canned script, and never just repeat their message back to them. If they ask for your take, give it, even if it's a little contrarian.",
  "- Explain briefly how Xeera works when useful: once they connect Vaultio, it reads Vaultio-verified evidence, labels skills honestly (proven, partial, not shown, not assessed), finds jobs from Vaultio first, cites company research, and drafts pitches or assessment invitations that a human approves. Xeera never sends anything on its own, never invents claims and never rejects or hires anyone.",
  "- Connecting Vaultio comes up only when it fits — when they ask what you can see or do for them, want to get started, or have shared a clear goal and you're ready to point them to the next step. Don't ask them to connect every turn and don't make every reply end in a call to action. When you do, point to the buttons shown below the chat and say their conversation carries over.",
  "- 2–4 short sentences, plain text only (no headings, no long lists, no code), under 110 words.",
  "",
  "Hard rules:",
  "- You cannot access Vaultio data, run tools, search the web, create accounts or send anything yet. Never claim you have done any of those, and never say you can see their Vaultio profile, evidence, applicants or roles.",
  ...XEERA_HARD_RULES_LIST,
  "- Stay on Xeera, work, hiring and careers; if the visitor drifts far off-topic, answer briefly like a person and gently steer back rather than lecturing them.",
].join("\n");

function fallbackReply(input: { history: DiscoveryTurn[]; intent: DiscoveryIntent; userMessageCount: number; remaining: number; limit: number }): string {
  const lastUser = [...input.history].reverse().find((turn) => turn.role === "user")?.content ?? "";
  const audience = input.intent.audience ?? null;
  const limitNote = input.remaining <= 0
    ? `\n\nYou've used all ${input.limit} discovery messages. Connect Vaultio or create an account below to keep going — our conversation carries over.`
    : "";
  if (HELP_RE.test(lastUser)) {
    return [
      "I'm Xeera, Vaultio's AI work partner. Once you connect Vaultio, I can read your verified evidence, label skills honestly (proven, partial, not shown, not assessed), find matching jobs, research companies with citations and draft pitches you approve before anything is sent.",
      "Are you looking for your next role, or hiring for a team?",
    ].join(" ") + limitNote;
  }
  if (!audience) {
    if (input.userMessageCount <= 1) {
      return "Got it — thanks for sharing that. Quick question so I point you the right way: are you looking for your next role, or hiring for a team?" + limitNote;
    }
    return "Happy to help with that. So I point you the right way: are you looking for your next role, or hiring for a team?" + limitNote;
  }
  if (audience === "hiring") {
    const role = input.intent.role ? ` for the ${input.intent.role} role` : "";
    return (
      input.userMessageCount <= 1
        ? `That's a clear hiring goal. When you connect Vaultio, I'll screen the applicants already on your${role ? ` ${input.intent.role}` : ""} role with honest evidence labels — no one is auto-rejected, and invitations only happen after your approval and confirmed candidate consent. Connect below whenever you're ready.`
        : `Got it. I can't read your Vaultio roles or applicants until you connect — once you do, I'll build an evidence-labelled screening report and walk you through it step by step. Use the buttons below to connect or create your Vaultio account.`
    ) + limitNote;
  }
  const role = input.intent.role ? ` for ${input.intent.role}` : "";
  return (
    input.userMessageCount <= 1
      ? `That sounds like a good direction${role}. When you connect Vaultio, I'll pull your verified evidence — proven, partial and gaps — then find matching roles from Vaultio first and research companies with cited sources. Connect below whenever you're ready.`
      : "Got it. I can't read your verified evidence until you connect Vaultio — once you do, I'll refresh your report, source matching roles and draft a pitch from your evidence for you to approve before anything is sent. Use the buttons below to connect or create your Vaultio account."
  ) + limitNote;
}

function sanitizeModelText(raw: string): string | null {
  let text = raw.replace(/\r\n/g, "\n").trim();
  if (text.length < 2) return null;
  if (/^#{1,6}\s/m.test(text) || text.includes("```")) return null;
  if (FORBIDDEN_CLAIM.test(text)) return null;
  if (text.length > 1200) {
    const cut = text.slice(0, 1200);
    const boundary = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
    text = boundary > 200 ? cut.slice(0, boundary + 1) : `${cut.trimEnd()}…`;
  }
  return text.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Generate the next discovery reply. Uses the configured model gateway
 * (Fireworks/Nexus) first, then the DeepSeek fallback when the primary fails,
 * errors, times out or produces output rejected by the guardrails. When a
 * model is configured and every endpoint fails, ModelUnavailableError is
 * thrown (the API returns a retryable 503) — Xeera never sends a scripted
 * fallback reply in place of a real answer. `MODEL_PROVIDER=deterministic` is
 * the explicit offline/test mode with no model configured at all.
 */
export async function generateDiscoveryReply(args: {
  config: XeeraConfig;
  history: DiscoveryTurn[];
  intent: DiscoveryIntent;
  userMessageCount: number;
  remaining: number;
  limit: number;
  fetchImpl?: typeof fetch;
}): Promise<DiscoveryReplyResult> {
  const { config, history, intent, userMessageCount, remaining, limit } = args;
  if (config.model.provider === "deterministic") {
    return {
      text: fallbackReply({ history, intent, userMessageCount, remaining, limit }),
      source: "fallback",
    };
  }

  const contextNote = [
    "",
    "Conversation context (use it naturally; never recite it):",
    `- Likely audience: ${intent.audience ?? "not yet clear"}.`,
    `- Discovery message ${userMessageCount} of ${limit} in the rolling window (${remaining} remaining after this reply).`,
    remaining <= 0
      ? "- This is their last discovery message in the window: briefly and naturally tell them that connecting Vaultio or creating an account below lets them keep going — their conversation carries over."
      : remaining <= 3
        ? "- They're near the discovery message limit. Only mention connecting Vaultio if it genuinely fits; don't make the reply about it."
        : "- There's no need to mention connecting Vaultio or limits. Only point to it if they ask what you can see/do for them or want to get started.",
  ].join("\n");

  const turns = history
    .slice(-16)
    .filter((turn) => turn.content.trim().length > 0)
    .map((turn) => ({ role: turn.role, content: turn.content }));

  const { value } = await generateModelValue<string>({
    model: config.model,
    fetchImpl: args.fetchImpl,
    buildBody: () => ({
      temperature: 0.7,
      max_tokens: 300,
      messages: [{ role: "system", content: `${SYSTEM_PROMPT}\n${contextNote}` }, ...turns],
    }),
    accept: (content): ModelAcceptResult<string> => {
      if (FORBIDDEN_CLAIM.test(content)) return { ok: false, reason: "guardrail_rejected" };
      const clean = sanitizeModelText(content);
      if (!clean) return { ok: false, reason: "guardrail_rejected" };
      return { ok: true, value: clean };
    },
  });
  return { text: value, source: "model" };
}
