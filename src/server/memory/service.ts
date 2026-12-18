import type { UserMemoryKind, UserMemorySource, UserMemoryView } from "../../shared/domain";
import { newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";

/** Keep memory useful rather than an endless transcript: bounded per user. */
export const MEMORY_MAX_PER_USER = 80;
export const MEMORY_PROMPT_LIMIT = 24;
export const MEMORY_KINDS: UserMemoryKind[] = ["preference", "fact", "opinion", "goal", "style"];

export class MemoryError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "MemoryError";
    this.code = code;
    this.status = status;
  }
}

interface MemoryRow {
  id: string;
  organization_id: string;
  user_id: string;
  kind: UserMemoryKind;
  content: string;
  normalized: string;
  salience: number;
  source: UserMemorySource;
  source_conversation_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface ExtractedMemory {
  kind: UserMemoryKind;
  content: string;
  salience: number;
}

export interface RememberInput {
  organizationId: string;
  userId: string;
  kind: UserMemoryKind;
  content: string;
  salience?: number;
  source?: UserMemorySource;
  conversationId?: string | null;
}

/** Never store credentials, payment data, government IDs or contact details. */
const SENSITIVE_RE =
  /\b(?:password|passcode|one[- ]?time(?: code)?|otp|2fa|seed phrase|recovery code|credit card|card number|cvv|cvc|ssn|social security|passport|driver'?s licen[cs]e|bank account|routing number|api key|secret key|access token|private key|pin code)\b/i;
const EMAIL_RE = /\b[\w.+-]+@[\w-]+\.[\w.]+\b/;
const LONG_DIGITS_RE = /\b\d{9,}\b/;

const FORGET_RE = /^\s*(?:please\s+)?forget\s+(?:that\s+|about\s+|what\s+i\s+said\s+about\s+)?(.+)$/i;

const STOP_WORDS = new Set([
  "my", "the", "a", "an", "that", "about", "what", "i", "said", "please", "remember", "preference", "fact",
  "opinion", "memory", "memories", "note", "notes", "you", "know", "for", "of", "to", "and", "is", "are", "me", "it",
  "where", "when", "who", "which", "how", "why", "told", "everything", "always",
]);

export function normalizeMemoryContent(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().replace(/\s+/g, " ");
}

export function cleanMemoryContent(value: string): string | null {
  const cleaned = value
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s"'“”‘’`-]+|[\s"'“”‘’`.,!?;:-]+$/g, "")
    .trim();
  if (cleaned.length < 3 || cleaned.length > 220) return null;
  if (!/[a-z0-9]/i.test(cleaned)) return null;
  if (SENSITIVE_RE.test(cleaned) || EMAIL_RE.test(cleaned) || LONG_DIGITS_RE.test(cleaned)) return null;
  return cleaned;
}

function trimClause(value: string): string {
  return value
    .replace(/\s+(?:and|but|so|because)\s+(?:i|we|my|the|it|that)\b.*$/i, "")
    .replace(/[.,;:!?]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Turn a self-stated line ("I prefer X") into a memory written about the user ("Prefers X"). */
function rewriteFirstPerson(raw: string): string {
  const text = trimClause(raw);
  const rules: Array<[RegExp, string]> = [
    [/^i(?:'m| am) based in\s+/i, "Based in "],
    [/^i (?:currently )?live in\s+/i, "Lives in "],
    [/^i work (?:at|for)\s+/i, "Works at "],
    [/^i(?:'m| am) looking for\s+/i, "Looking for "],
    [/^i (?:want|need)\s+/i, "Wants "],
    [/^i don'?t like\s+/i, "Dislikes "],
    [/^i (?:really )?(?:hate|can'?t stand)\s+/i, "Hates "],
    [/^i (?:really |usually |always |generally )?(?:prefer|like)\s+/i, "Prefers "],
    [/^i (?:really )?love\s+/i, "Loves "],
    [/^my name(?:'s| is)\s+/i, "Goes by "],
  ];
  for (const [pattern, replacement] of rules) {
    if (pattern.test(text)) return text.replace(pattern, replacement);
  }
  return text;
}

const OPINION_TOPICS_RE =
  /\b(?:cover letters?|resumes?|cvs?|interviews?|assessments?|tests?|degrees?|titles?|hiring|recruit(?:ing|ers?)?|job boards?|linkedin|ai screening|remote work|return[- ]to[- ]office|office|salary|compensation)\b/i;

const NOT_DURABLE_REST_RE =
  /^(?:that|this|it|those|these|your|how|what|when|if|whether|being|feeling)\b/i;

/** Split a message into self-contained clauses, including "I like X and I hate Y". */
function splitClauses(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\s+(?:and|but|so)\s+(?=i(?:'m|'ve|'ll|'d)?\b)|[;\n]+/i)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

/**
 * Deterministic extraction of explicit, durable self-disclosures from a user
 * message. Deliberately conservative: only clear first-person statements and
 * explicit "remember ..." requests are stored, never inferred trivia.
 */
export function extractMemories(text: string): ExtractedMemory[] {
  const found: ExtractedMemory[] = [];
  const seen = new Set<string>();
  const push = (kind: UserMemoryKind, raw: string, salience = 1, floor = 0): void => {
    const content = cleanMemoryContent(rewriteFirstPerson(raw));
    if (!content) return;
    const normalized = normalizeMemoryContent(content);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    found.push({ kind, content, salience: Math.max(salience, floor) });
  };

  const explicitMatch = /\b(?:please\s+)?remember\s+(?:that\s+)?([^\n]+)/i.exec(text);
  const explicit = explicitMatch ? explicitMatch[1].trim() : null;
  const sentences = splitClauses(explicit ?? text);

  for (const sentence of sentences) {
    const before = found.length;

    const name = /\b(?:call me|my name(?:'s| is))\s+([A-Za-z][A-Za-z0-9'’-]{1,30})\b/i.exec(sentence);
    if (name) push("fact", `Goes by ${name[1]}`, 3);

    if (
      /\b(?:keep|make)\s+(?:your\s+|it\s+|the\s+)?(?:answers?|replies|responses|messages)?\s*(?:short|brief|concise|direct|blunt)\b|\bbe\s+(?:short|brief|concise|direct|blunt)\b|\b(?:give me|i want)\s+(?:short|brief|concise|direct)\b/i.test(sentence)
    ) {
      push("style", "Prefers short, direct answers", 3);
    }

    const based = /\bi(?:'m| am) based in\s+([^.,!?\n]{2,60})/i.exec(sentence);
    if (based) push("fact", `Based in ${trimClause(based[1])}`, 2);
    const live = /\bi (?:currently )?live in\s+([^.,!?\n]{2,60})/i.exec(sentence);
    if (live) push("fact", `Lives in ${trimClause(live[1])}`, 2);
    const work = /\bi work (?:at|for)\s+([^.,!?\n]{2,60})/i.exec(sentence);
    if (work) push("fact", `Works at ${trimClause(work[1])}`, 2);

    const pref = /\bi (?:really |usually |always |generally |tend to )?(prefer|like|love|enjoy|dislike|hate|can'?t stand|avoid)\s+([^.!?\n]{3,100})/i.exec(sentence);
    if (pref) {
      const verb = pref[1].toLowerCase().replace("’", "'");
      const rest = trimClause(pref[2]);
      if (rest && !NOT_DURABLE_REST_RE.test(rest) && !/\b(?:right now|today|tonight|rn)\b/i.test(rest)) {
        const labels: Record<string, string> = {
          prefer: "Prefers",
          like: "Likes",
          love: "Loves",
          enjoy: "Enjoys",
          dislike: "Dislikes",
          hate: "Hates",
          "can't stand": "Can't stand",
          avoid: "Avoids",
        };
        const label = labels[verb] ?? "Prefers";
        const opinion = verb === "hate" || verb === "dislike" || verb === "can't stand" || OPINION_TOPICS_RE.test(rest);
        push(opinion ? "opinion" : "preference", `${label} ${rest}`, opinion ? 1 : 2, explicit ? 3 : 0);
      }
    }

    const think = /\bi (?:really )?(?:think|believe)\s+(?:that\s+)?([^.!?\n]{4,100})/i.exec(sentence);
    if (think) {
      const rest = trimClause(think[1]);
      if (rest && OPINION_TOPICS_RE.test(rest)) push("opinion", `Thinks ${rest}`, 1, explicit ? 3 : 0);
    }

    // An explicit "remember ..." that didn't match a narrower rule is still
    // saved as a note so Xeera keeps what the user asked it to keep.
    if (explicit && found.length === before) {
      const lower = sentence.toLowerCase();
      const kind: UserMemoryKind = /^i (?:prefer|like|love|hate|dislike|don'?t like)\b/.test(lower)
        ? "preference"
        : /^i (?:think|believe|feel)\b/.test(lower)
          ? "opinion"
          : /^(?:i (?:want|need|plan|hope|am looking|am hoping)|i'?m (?:looking|hoping))/.test(lower)
            ? "goal"
            : "fact";
      push(kind, sentence, 3, 3);
    }
  }
  return found.slice(0, 5);
}

function toView(row: MemoryRow): UserMemoryView {
  return {
    id: row.id,
    kind: row.kind,
    content: row.content,
    salience: Number(row.salience) || 1,
    source: row.source,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * Durable per-user notes (preferences, facts, opinions, goals, style) that
 * Xeera carries between conversations. Scoped to (organization_id, user_id);
 * users can list, add to, delete or clear them from Settings.
 */
export class UserMemoryService {
  constructor(private readonly db: XeeraDb) {}

  async list(organizationId: string, userId: string, limit = 100): Promise<UserMemoryView[]> {
    const rows = await this.db.all<MemoryRow>(
      `SELECT * FROM user_memories WHERE organization_id = ? AND user_id = ? ORDER BY salience DESC, updated_at DESC, rowid DESC LIMIT ?`,
      organizationId,
      userId,
      limit,
    );
    return rows.map(toView);
  }

  async add(organizationId: string, userId: string, input: { kind?: unknown; content?: unknown }): Promise<UserMemoryView> {
    const rawContent = typeof input.content === "string" ? input.content.trim() : "";
    if (rawContent.length < 2 || rawContent.length > 220) {
      throw new MemoryError("validation_error", "Memory content must be between 2 and 220 characters.", 400);
    }
    const content = cleanMemoryContent(rawContent);
    if (!content) {
      throw new MemoryError("validation_error", "That can't be saved — don't store passwords, codes, payment details, IDs or contact details.", 400);
    }
    const kind = typeof input.kind === "string" && (MEMORY_KINDS as string[]).includes(input.kind)
      ? (input.kind as UserMemoryKind)
      : "preference";
    const saved = await this.remember({ organizationId, userId, kind, content, salience: 3, source: "user" });
    if (!saved) throw new MemoryError("validation_error", "That can't be saved as a memory.", 400);
    return saved;
  }

  async remember(input: RememberInput): Promise<UserMemoryView | null> {
    const content = cleanMemoryContent(input.content);
    if (!content) return null;
    const normalized = normalizeMemoryContent(content);
    if (!normalized) return null;
    const kind = MEMORY_KINDS.includes(input.kind) ? input.kind : "preference";
    const salience = Math.max(1, Math.min(5, Math.floor(input.salience ?? 2)));
    const source = input.source ?? "chat";
    const timestamp = nowIso();

    const existing = await this.db.get<MemoryRow>(
      `SELECT * FROM user_memories WHERE organization_id = ? AND user_id = ? AND normalized = ?`,
      input.organizationId,
      input.userId,
      normalized,
    );
    if (existing) {
      const nextSalience = Math.max(salience, Number(existing.salience) || 1);
      await this.db.run(
        `UPDATE user_memories SET content = ?, kind = ?, salience = ?, updated_at = ? WHERE id = ? AND organization_id = ? AND user_id = ?`,
        content,
        kind,
        nextSalience,
        timestamp,
        existing.id,
        input.organizationId,
        input.userId,
      );
      return toView({ ...existing, content, kind, salience: nextSalience, updated_at: timestamp });
    }

    const id = newId();
    const row: MemoryRow = {
      id,
      organization_id: input.organizationId,
      user_id: input.userId,
      kind,
      content,
      normalized,
      salience,
      source,
      source_conversation_id: input.conversationId ?? null,
      created_at: timestamp,
      updated_at: timestamp,
    };
    await this.db.run(
      `INSERT INTO user_memories (id, organization_id, user_id, kind, content, normalized, salience, source, source_conversation_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.organization_id,
      row.user_id,
      row.kind,
      row.content,
      row.normalized,
      row.salience,
      row.source,
      row.source_conversation_id,
      row.created_at,
      row.updated_at,
    );
    await this.enforceLimit(input.organizationId, input.userId);
    return toView(row);
  }

  private async enforceLimit(organizationId: string, userId: string): Promise<void> {
    const rows = await this.db.all<{ id: string }>(
      `SELECT id FROM user_memories WHERE organization_id = ? AND user_id = ? ORDER BY salience DESC, updated_at DESC, rowid DESC`,
      organizationId,
      userId,
    );
    const stale = rows.slice(MEMORY_MAX_PER_USER);
    for (const row of stale) {
      await this.db.run(`DELETE FROM user_memories WHERE id = ? AND organization_id = ? AND user_id = ?`, row.id, organizationId, userId);
    }
  }

  /** Learn from a user's chat message: explicit "remember ..." plus clear self-disclosures, and "forget ..." requests. */
  async observeUserMessage(organizationId: string, userId: string, conversationId: string, content: string): Promise<void> {
    const forget = FORGET_RE.exec(content.trim());
    if (forget) {
      await this.forgetPhrase(organizationId, userId, forget[1]);
      return;
    }
    for (const item of extractMemories(content)) {
      await this.remember({
        organizationId,
        userId,
        kind: item.kind,
        content: item.content,
        salience: item.salience,
        source: "chat",
        conversationId,
      });
    }
  }

  private async forgetPhrase(organizationId: string, userId: string, phrase: string): Promise<number> {
    const normalizedPhrase = normalizeMemoryContent(phrase);
    const tokens = normalizedPhrase.split(" ").filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
    const wantsName = /\bname\b/i.test(phrase);
    if (!tokens.length && !wantsName) return 0;
    const rows = await this.list(organizationId, userId, MEMORY_MAX_PER_USER);
    let removed = 0;
    for (const memory of rows) {
      const normalized = normalizeMemoryContent(memory.content);
      const words = normalized.split(" ");
      const hasWord = (token: string): boolean => words.some((word) => word === token || word === `${token}s` || token === `${word}s`);
      const match =
        (normalizedPhrase.length >= 3 && !tokens.length && normalizedPhrase !== "that" && normalized.includes(normalizedPhrase)) ||
        (tokens.length > 0 && tokens.every(hasWord)) ||
        (wantsName && normalized.startsWith("goes by"));
      if (!match) continue;
      await this.db.run(`DELETE FROM user_memories WHERE id = ? AND organization_id = ? AND user_id = ?`, memory.id, organizationId, userId);
      removed += 1;
    }
    return removed;
  }

  async remove(organizationId: string, userId: string, id: string): Promise<{ id: string }> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new MemoryError("not_found", "Memory not found.", 404);
    const result = await this.db.run(
      `DELETE FROM user_memories WHERE id = ? AND organization_id = ? AND user_id = ?`,
      id,
      organizationId,
      userId,
    );
    if (!result.changes) throw new MemoryError("not_found", "Memory not found.", 404);
    return { id };
  }

  async clear(organizationId: string, userId: string): Promise<{ deleted: number }> {
    const result = await this.db.run(`DELETE FROM user_memories WHERE organization_id = ? AND user_id = ?`, organizationId, userId);
    return { deleted: result.changes };
  }

  /**
   * Prompt lines injected into every workspace-chat system prompt. Returned as
   * an array so callers can spread it into their context lines.
   */
  async promptLines(organizationId: string, userId: string): Promise<string[]> {
    const memories = await this.list(organizationId, userId, MEMORY_PROMPT_LIMIT);
    if (!memories.length) return [];
    return [
      [
        "What you remember about this user from earlier conversations (use it naturally only when it's relevant, the way a colleague would; never recite the list and never say 'according to my memory'. If they correct a note or ask you to forget something, accept that and treat the correction as true):",
        ...memories.map((memory) => `- (${memory.kind}) ${memory.content}`),
      ].join("\n"),
    ];
  }
}
