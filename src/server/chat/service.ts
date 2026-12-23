import { z } from "zod";
import type {
  AccountType,
  CompanyResearchReport,
  ConnectVaultioCard,
  ConversationSummary,
  IntakeProgressCard,
  IntegrationView,
  JobScope,
  JobSourcingRun,
  MessageAction,
  MessageCard,
  MessageView,
  MissionView,
  PitchDraft,
  ScheduleCadence,
  ScheduleKind,
  TalentIntakeField,
  TalentIntakeView,
  TalentOpportunityView,
  TalentVerificationReport,
  UserMemoryKind,
  VaultioRole,
  WeeklyFocusItemView,
  WeeklyFocusView,
} from "../../shared/domain";
import { TALENT_INTAKE_FIELDS } from "../../shared/domain";
import type { ActivityLog } from "../activity";
import { ApprovalError, type ApprovalService } from "../approvals/service";
import { ToolExecutor } from "../agent/executor";
import { PolicyError } from "../agent/policy";
import type { XeeraConfig } from "../config";
import { newId, nowIso } from "../crypto";
import type { XeeraDb } from "../db";
import { parseJson } from "../db";
import { IntegrationError, IntegrationStore } from "../integrations/store";
import type { UserMemoryService } from "../memory/service";
import { generateConversationReply } from "../model/conversation";
import { ModelUnavailableError, modelEndpoints } from "../model/endpoints";
import { XEERA_HARD_RULES, XEERA_VOICE } from "../model/persona";
import type { MissionService } from "../missions/service";
import type { ScheduleService } from "../schedules/service";
import { FOCUS_PHILOSOPHY, WEEKLY_FOCUS_SIZE, WEEKLY_PITCH_CAP } from "../talent/focus";
import { TalentError, type TalentService } from "../talent/service";
import { VaultioApiError } from "../vaultio/client";
import { buildEnrichmentChatContext } from "./enrichmentContext";
import { buildTalentStateContext } from "./stateContext";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ChatError extends Error {
  code: string;
  status: number;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "ChatError";
    this.code = code;
    this.status = status;
  }
}

interface ConversationRow {
  id: string;
  organization_id: string;
  user_id: string;
  channel: string;
  title: string | null;
  created_at: string;
  updated_at: string;
  last_message?: string | null;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  role: "user" | "assistant" | "tool" | "system";
  content: string;
  metadata: string;
  created_at: string;
}

const postMessageSchema = z.object({
  content: z.string().trim().min(1).max(4000),
  client_message_id: z.string().min(1).max(100).optional(),
  role_id: z.string().regex(UUID_RE).optional(),
  action: z.string().max(40).optional(),
  job_id: z.string().max(100).optional(),
  job_scope: z.enum(["vaultio", "web"]).optional(),
  research_report_id: z.string().max(100).optional(),
  pitch_id: z.string().max(100).optional(),
  timezone_offset_minutes: z.number().int().min(-840).max(840).optional(),
});

function normalizeText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function titleSegments(title: string): string[] {
  return title
    .split(/[.,—–|·()/:;]/)
    .map((part) => normalizeText(part))
    .filter((part) => part.length >= 4);
}

const STOP_WORDS = new Set(["the", "and", "for", "with", "role", "job", "our", "this", "that"]);

export function matchRoles(content: string, roles: VaultioRole[]): VaultioRole[] {
  const text = ` ${normalizeText(content)} `;
  const textTokens = new Set(text.trim().split(/\s+/).filter(Boolean));
  const matches: VaultioRole[] = [];
  for (const role of roles) {
    const segments = titleSegments(role.title);
    const full = normalizeText(role.title);
    const fullTokens = full.split(" ").filter((token) => token && !STOP_WORDS.has(token));
    const matched = segments.some((segment) => {
      if (segment.length >= 4 && text.includes(` ${segment} `)) return true;
      const tokens = segment.split(" ").filter((token) => token && !STOP_WORDS.has(token));
      return tokens.length >= 2 && tokens.every((token) => textTokens.has(token));
    }) || (fullTokens.length >= 2 && fullTokens.every((token) => textTokens.has(token)) && text.includes(" screen "));
    if (matched) matches.push(role);
  }
  return matches;
}

const SCREENING_INTENT = /\b(screen|screening|shortlist|review (?:the )?applicants|assess (?:the )?applicants|evaluate (?:the )?applicants|review candidates)\b/i;
const INVITE_INTENT = /\b(invite|invitation|assessment link|send (?:an? )?assessment)\b/i;

// ---------------------------------------------------------------------------
// Role posting / update intents (deterministic, always land in approvals)
// ---------------------------------------------------------------------------
const ROLE_NOUN_PATTERN = "(?:role|job posting|position|opening|job)";
const ROLE_POST_INTENT = new RegExp([
  `\\b(?:post|create|publish|add|upload|make)\\s+(?:a\\s+|an\\s+|the\\s+|new\\s+|another\\s+)?(?:new\\s+)?${ROLE_NOUN_PATTERN}\\b`,
  `\\b(?:post|create|publish|add|upload|make)\\s+(?:a\\s+|an\\s+|the\\s+|new\\s+|another\\s+)?(?:new\\s+)?(?!\\s*(?:candidate|applicant|person|someone|them|to|from|into|for)\\b)[^.!?\\n]{2,90}?\\s+${ROLE_NOUN_PATTERN}\\b`,
  `\\bopen\\s+(?:up\\s+)?(?:a\\s+|an\\s+|the\\s+|new\\s+)(?:new\\s+)?${ROLE_NOUN_PATTERN}\\b`,
  `^\\s*(?:new|another)\\s+${ROLE_NOUN_PATTERN}\\b`,
].join("|"), "i");
const ROLE_UPDATE_INTENT = new RegExp([
  // Role titles can contain dots ("Senior Sales Closer. UK Dental SaaS."), so
  // only newlines bound the optional title between the verb and the noun.
  `\\b(?:update|edit|change|modify)\\s+(?!me\\b|on\\b|about\\b|for\\b|regarding\\b)(?:the\\s+|a\\s+|an\\s+|this\\s+)?(?:[^\\n]{0,60}?\\s+)?${ROLE_NOUN_PATTERN}\\b`,
  `\\b(?:rename|retitle|close|cancel|archive|republish|reopen|re-open|pause)\\s+(?:the\\s+|a\\s+|an\\s+|this\\s+)?(?:[^\\n]{0,60}?\\s+)?${ROLE_NOUN_PATTERN}\\b`,
].join("|"), "i");

const ROLE_FIELD_ALIASES: Record<string, string> = {
  title: "title",
  "role title": "title",
  "job title": "title",
  role: "title",
  position: "title",
  name: "title",
  description: "description",
  "role description": "description",
  "job description": "description",
  summary: "description",
  about: "description",
  skills: "required_skills",
  "required skills": "required_skills",
  requirements: "required_skills",
  "tech stack": "required_skills",
  stack: "required_skills",
  technologies: "required_skills",
  location: "location",
  "work location": "location",
  remote: "is_remote",
  is_remote: "is_remote",
  "is remote": "is_remote",
  "job type": "job_type",
  job_type: "job_type",
  "employment type": "job_type",
  employment: "job_type",
  type: "job_type",
  experience: "experience_level",
  "experience level": "experience_level",
  experience_level: "experience_level",
  seniority: "experience_level",
  level: "experience_level",
  domain: "role_domain",
  role_domain: "role_domain",
  "role domain": "role_domain",
  category: "role_domain",
  budget: "budget",
  salary: "budget",
  pay: "budget",
  compensation: "budget",
  deadline: "deadline",
  "closing date": "deadline",
  closes: "deadline",
  "apply by": "deadline",
  benefits: "benefits",
  perks: "benefits",
  instructions: "application_instructions",
  "application instructions": "application_instructions",
  "how to apply": "application_instructions",
  status: "status",
};

const ROLE_DOMAIN_ALIASES: Record<string, string> = {
  engineering: "engineering", software: "engineering", tech: "engineering", technology: "engineering",
  developer: "engineering", backend: "engineering", frontend: "engineering", devops: "engineering",
  "software engineering": "engineering", "software development": "engineering",
  design: "design", designer: "design", ux: "design", ui: "design", "product design": "design",
  marketing: "marketing", growth: "marketing",
  sales: "sales", "business development": "sales",
  product: "product", "product management": "product",
  data: "data", analytics: "data", "data science": "data", ml: "data", "machine learning": "data",
  operations: "operations", ops: "operations",
  finance: "finance", accounting: "finance",
  hr: "hr", people: "hr", recruiting: "hr", "human resources": "hr",
  customer_success: "customer_success", "customer success": "customer_success", support: "customer_success",
  general: "general",
};

const ROLE_KV_RE = /^([a-zA-Z][a-zA-Z0-9 _-]{1,30})\s*[:=]\s*(.*)$/;

function splitRoleList(value: string): string[] {
  return value
    .split(/[,;|]+|\s+(?:and|&)\s+/i)
    .map((item) => item.trim().replace(/^[-*•]\s*/, "").replace(/[.!?]+$/g, "").trim())
    .filter(Boolean);
}

function parseRoleBudget(value: string): number | null {
  const matches = Array.from(value.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k\b|thousand\b)?/gi));
  if (!matches.length) return null;
  const numbers = matches
    .map((match) => {
      const base = Number(match[1].replace(/,/g, ""));
      if (!Number.isFinite(base)) return NaN;
      return match[2] ? base * 1000 : base;
    })
    .filter((num) => Number.isFinite(num) && num >= 0);
  if (!numbers.length) return null;
  const hasRange = numbers.length > 1 && /\b(?:to|between)\b|[-–—]/.test(value);
  const chosen = hasRange ? Math.max(...numbers) : numbers[0];
  if (chosen > 1_000_000) return null;
  return Math.round(chosen * 100) / 100;
}

function parseRoleDate(value: string): string | null {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(value);
  if (iso) {
    const date = new Date(`${iso[1]}T00:00:00Z`);
    return Number.isNaN(date.getTime()) ? null : iso[1];
  }
  const cleaned = value.trim().replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/gi, "$1").replace(/\bby\b/gi, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  const parsed = Date.parse(cleaned);
  if (Number.isNaN(parsed)) return null;
  const date = new Date(parsed);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function parseRoleRemote(value: string): boolean | null {
  const v = value.toLowerCase().trim();
  if (/\b(?:no|false|on-?site|in[- ]office|in[- ]person|office|hybrid)\b/.test(v)) return false;
  if (/\b(?:yes|true|remote|fully remote|anywhere|wfh|work from home)\b/.test(v)) return true;
  return null;
}

function parseRoleJobType(value: string): string | null {
  const v = value.toLowerCase().replace(/[_-]+/g, " ").trim();
  if (/\bfreelance\b|\bfreelancer\b/.test(v)) return "freelance";
  if (/\bfull[\s-]?time\b/.test(v)) return "full_time";
  if (/\bpart[\s-]?time\b/.test(v)) return "part_time";
  if (/\bcontract(?:or)?\b/.test(v)) return "contract";
  return null;
}

function parseRoleExperience(value: string): string | null {
  const v = value.toLowerCase().trim();
  if (/\b(?:any|any level|all levels?)\b/.test(v)) return "any";
  if (/\b(?:entry|intern|internship|graduate)\b/.test(v)) return "entry";
  if (/\b(?:junior|jr)\b/.test(v)) return "junior";
  if (/\b(?:mid|middle|intermediate|medior)\b/.test(v)) return "mid";
  if (/\b(?:senior|sr|lead|staff|principal|head)\b/.test(v)) return "senior";
  return null;
}

function parseRoleStatus(value: string): string | null {
  const v = value.toLowerCase().replace(/[_-]+/g, " ").trim();
  if (/\bcancel(?:led|ed)?\b/.test(v)) return "cancelled";
  if (/\b(?:complete[ds]?|close[ds]?|filled|archive[ds]?)\b/.test(v)) return "completed";
  if (/\b(?:in progress|pause[ds]?|paused)\b/.test(v)) return "in_progress";
  if (/\b(?:open|reopen|re open|republish|live|published|active|activate|reactivate)\b/.test(v)) return "open";
  return null;
}

function resolveRoleDomain(value: string): string | null {
  const key = value.toLowerCase().trim().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  return ROLE_DOMAIN_ALIASES[key] ?? null;
}

function cleanRoleTitle(value: string): string {
  return value
    .replace(/^[\s"'“”`]+|[\s"'“”`.]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
}

function parseRoleDraft(content: string, mode: "create" | "update"): { fields: Record<string, unknown>; roleHint: string } {
  const fields: Record<string, unknown> = {};
  const roleHints: string[] = [];
  const has = (key: string) => fields[key] !== undefined;
  const unquote = (value: string) => value.trim().replace(/^["“']([\s\S]*)["”']$/, "$1").trim();

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    const match = ROLE_KV_RE.exec(line);
    if (!match) continue;
    const rawKey = match[1].trim().toLowerCase();
    const key = ROLE_FIELD_ALIASES[rawKey];
    if (!key) continue;
    if (mode === "update" && (rawKey === "role" || rawKey === "position" || rawKey === "name")) {
      if (match[2].trim()) roleHints.push(unquote(match[2]));
      continue;
    }
    if (mode === "update" && key === "title" && !["title", "role title", "job title"].includes(rawKey)) continue;
    if (mode === "create" && key === "status") continue;
    let value = match[2].trim();
    if (key === "description" && !value) {
      const collected: string[] = [];
      let j = i + 1;
      for (; j < lines.length; j++) {
        const next = lines[j].trim();
        const nextKv = ROLE_KV_RE.exec(next);
        if (nextKv && ROLE_FIELD_ALIASES[nextKv[1].trim().toLowerCase()]) break;
        collected.push(lines[j].trim());
      }
      value = collected.join("\n").trim();
      i = j - 1;
    }
    value = unquote(value);
    switch (key) {
      case "title": {
        const title = cleanRoleTitle(value);
        if (title) fields.title = title;
        break;
      }
      case "description":
        if (value) fields.description = value.slice(0, 5000);
        break;
      case "required_skills": {
        const list = splitRoleList(value);
        if (list.length) fields.required_skills = list;
        break;
      }
      case "benefits":
        fields.benefits = /^(?:none|no|nothing)$/i.test(value) || !value ? [] : splitRoleList(value);
        break;
      case "location":
        fields.location = value && !/^(?:none|no)$/i.test(value) ? value.slice(0, 120) : null;
        break;
      case "is_remote": {
        const remote = parseRoleRemote(value);
        if (remote !== null) fields.is_remote = remote;
        break;
      }
      case "job_type": {
        const type = parseRoleJobType(value);
        if (type) fields.job_type = type;
        break;
      }
      case "experience_level": {
        const level = parseRoleExperience(value);
        if (level) fields.experience_level = level;
        break;
      }
      case "role_domain": {
        const domain = resolveRoleDomain(value);
        if (domain) fields.role_domain = domain;
        break;
      }
      case "budget": {
        const budget = parseRoleBudget(value);
        if (budget !== null) fields.budget = budget;
        break;
      }
      case "deadline": {
        if (/^(?:none|no|no deadline|null)$/i.test(value)) fields.deadline = null;
        else {
          const deadline = parseRoleDate(value);
          if (deadline) fields.deadline = deadline;
        }
        break;
      }
      case "application_instructions":
        fields.application_instructions = value && !/^(?:none|no)$/i.test(value) ? value.slice(0, 3000) : null;
        break;
      case "status": {
        const status = parseRoleStatus(value);
        if (status) fields.status = status;
        break;
      }
    }
  }

  if (!has("title")) {
    const patterns: RegExp[] = mode === "create"
      ? [
          /\b(?:called|named|titled)\s+["“']([^"”'\n]{2,200})["”']/i,
          /\b(?:called|named|titled)\s+([^.\n;]{2,200}?)(?=\s*(?:[.\n;]|$|\bwith\b|\bdescription\b|\bskills?\b|\blocation\b|\bbudget\b|\bremote\b|\bfull[- ]?time\b|\bpart[- ]?time\b|\bcontract\b))/i,
          /\b(?:post|create|publish|open|add|upload|make)\s+(?:a\s+|an\s+|the\s+|new\s+|another\s+)?(?:new\s+)?(?:role|job posting|position|opening|job)\s+(?:for|as)\s+["“']?([^.\n;]+?)["”']?(?=\s*(?:[.\n;]|$))/i,
          /\b(?:post|create|publish|open|add|upload|make)\s+(?:a\s+|an\s+|the\s+|new\s+|another\s+)?(?:new\s+)?([^.\n;,]{2,80}?)\s+(?:role|job posting|position|opening|job)\b/i,
          /\b(?:role|position|opening)\s*[:=]\s*["“']?([^.\n;]+?)["”']?(?=\s*(?:[.\n;]|$))/i,
        ]
      : [
          /\b(?:rename|retitle)\b[^.\n;]*?\bto\s+["“']?([^.\n;]+?)["”']?(?=\s*(?:[.\n;]|$))/i,
          /\b(?:change|update|set)\s+(?:the\s+)?(?:role\s+|job\s+)?title\s+(?:to|as)\s+["“']?([^.\n;]+?)["”']?(?=\s*(?:[.\n;]|$))/i,
        ];
    for (const pattern of patterns) {
      const match = pattern.exec(content);
      if (!match) continue;
      const title = cleanRoleTitle(match[1]);
      if (title) {
        fields.title = title;
        break;
      }
    }
  }

  if (!has("description")) {
    const quoted = /\bwith description\s*[:\-]?\s*["“']([\s\S]{20,5000}?)["”']/i.exec(content);
    if (quoted) {
      fields.description = quoted[1].trim();
    } else if (!/\b(?:skills?|location|budget|deadline|job type|benefits?)\s*[:=]/i.test(content) || content.includes("\n")) {
      const inline = /\bdescription\s*[:=]\s*([^\n]{20,5000})$/im.exec(content);
      if (inline) fields.description = inline[1].trim();
      else if (mode === "update") {
        const phrase = /\bdescription\s*(?:to|is|should be|becomes?)\s+["“']?([^\n]{20,5000}?)["”']?\s*$/im.exec(content);
        if (phrase) fields.description = phrase[1].trim();
      }
    }
  }

  if (!has("required_skills") && mode === "create") {
    const match = /\b(?:required\s+)?skills?\s*(?:are|include|includes|including|:|-)\s*([^\n]+)$/im.exec(content);
    if (match) {
      const list = splitRoleList(match[1].split(/\s+(?:location|budget|deadline|benefits?|description|remote|status)\b/i)[0]);
      if (list.length) fields.required_skills = list;
    }
  }

  if (!has("location")) {
    const match = /\blocation\s*(?:(?:is|to|at|of)\s+|[:=]\s*)?["“']?([A-Za-z][A-Za-z0-9 .,'()/+-]{1,80})/i.exec(content);
    if (match) {
      const value = match[1]
        .split(/\s+(?:skills?|budget|deadline|remote|benefits?|description|job type|experience|status|domain)\b/i)[0]
        .replace(/[.;"“”']+$/g, "")
        .trim();
      if (value) fields.location = value;
    }
  }

  if (!has("is_remote")) {
    if (mode === "create") {
      if (/\b(?:hybrid|on-?site|in[- ]office|in[- ]person)\b/i.test(content)) fields.is_remote = false;
      else if (/\b(?:remote|work from home|wfh|anywhere)\b/i.test(content)) fields.is_remote = true;
    } else {
      const match = /\b(?:make|set|mark|switch|turn|change|move)\b[^.\n]{0,30}\b(remote|hybrid|on-?site|in[- ]office)\b/i.exec(content);
      if (match) fields.is_remote = /remote/i.test(match[1]);
    }
  }

  if (!has("job_type")) {
    const inline = /\b(?:job\s*type|employment\s*type)\s*(?:to|is|as|:|=)?\s*(full[- ]?time|part[- ]?time|freelance|contract(?:or)?)\b/i.exec(content)
      ?? (mode === "create" ? /\b(full[- ]?time|part[- ]?time|freelance|contract(?:or)?)\b/i.exec(content) : null);
    if (inline) {
      const type = parseRoleJobType(inline[1]);
      if (type) fields.job_type = type;
    }
  }

  if (!has("experience_level")) {
    const inline = /\b(?:experience(?:\s+level)?|seniority|level)\s*(?:to|is|as|:|=)?\s*(entry[- ]?level|junior|mid[- ]?level|mid|senior|lead|staff|principal|any(?:\s+level)?)\b/i.exec(content)
      ?? (mode === "create" ? /\b(entry[- ]level|junior|mid[- ]level|senior|lead|principal)\b/i.exec(content) : null);
    if (inline) {
      const level = parseRoleExperience(inline[1]);
      if (level) fields.experience_level = level;
    }
  }

  if (!has("budget")) {
    const match = /\b(?:budget|salary|pay|compensation)\s*(?:of|to|is|at|around|:|=)?\s*\$?([\d][\d,]*(?:\.\d+)?\s*k?(?:\s*(?:-|–|—|to)\s*\$?[\d][\d,]*(?:\.\d+)?\s*k?)?)/i.exec(content);
    if (match) {
      const budget = parseRoleBudget(match[1]);
      if (budget !== null) fields.budget = budget;
    }
  }

  if (!has("deadline")) {
    const match = /\b(?:deadline|closes(?:\s+on)?|closing\s+date|apply\s+by)\s*(?:is|on|by|:|=)?\s*([A-Za-z0-9 ,/-]{4,30})/i.exec(content);
    if (match) {
      const raw = match[1].split(/\s+(?:skills?|budget|location|benefits?|description|remote|status|job type)\b/i)[0].replace(/[.;]+$/g, "").trim();
      const deadline = parseRoleDate(raw);
      if (deadline) fields.deadline = deadline;
    }
  }

  if (mode === "update" && !has("status")) {
    const explicit = /\b(?:status|mark(?:\s+(?:it|the\s+role))?\s+(?:as)?|set\s+(?:the\s+)?(?:role\s+)?status\s+(?:to|as)?)\s*[:=]?\s*(open|in[ _-]?progress|completed?|closed?|cancelled|canceled|archived?|paused?|active|live)\b/i.exec(content);
    if (explicit) {
      const status = parseRoleStatus(explicit[1]);
      if (status) fields.status = status;
    } else if (/\b(?:reopen|re-open|republish|reactivate)\b/i.test(content)) {
      fields.status = "open";
    } else if (/\bcancel\b/i.test(content)) {
      fields.status = "cancelled";
    } else if (/\b(?:close|archive)\b/i.test(content)) {
      fields.status = "completed";
    } else if (/\bpause\b/i.test(content)) {
      fields.status = "in_progress";
    }
  }

  return { fields, roleHint: roleHints.join(" ") };
}

const FOLLOW_UP_RE = /\b(follow[- ]?up|nudge|remind|chase|ping)\b/i;
const FOLLOW_UP_WORDS_RE = /\b(assessment|assessments?|invite[sd]?|invitation[s]?|candidate[s]?|applicant[s]?|pending|them|yet to|haven'?t|hasn'?t|has not|not (?:yet )?(?:taken|started|completed))\b/i;
const STATUS_WORDS_RE = /\b(who|which|status|progress|pending|yet to|hasn'?t|has not|haven'?t|have not|not (?:yet )?(?:taken|started|completed))\b/i;
const ASSESSMENT_WORDS_RE = /\b(?:assessment|assessments|invite[sd]?|invitation[s]?|follow[- ]?up)\b|\b(?:who|which)\b[^.!?]{0,30}\b(?:hasn'?t|has not|haven'?t|have not|not yet|pending)\b[^.!?]{0,20}\b(?:taken|started|completed)\b|\b(?:taken|started|completed)\s+the\s+assessment\b/i;

// ---------------------------------------------------------------------------
// Talent-flow intents (deterministic, no model required)
// ---------------------------------------------------------------------------
const TALENT_HELP_RE = /^(hi|hello|hey|help|start|get started|what can you do|how does this work)[\s!.?]*$/i;
const TALENT_HELP_TEXT_RE = /\b(what can you do|how does this work|what should i do next|where do i start)\b/i;
const CONNECT_RE = /\b(connect|reconnect|link)\b[^.!?]{0,20}\bvaultio\b/i;
const REFRESH_RE = /\b(refresh|update|regenerate|recheck|re-check|show|view|see|read|check)\b[^.!?]{0,40}\b(report|evidence|verification|verified skills?)\b|\bmy (verified |verification )?report\b|\bevidence check\b/i;
// Natural ways people ask for a job search — "find matching jobs", "find
// companies matching my skills", "show me roles that fit", "just find" — not
// only the literal word "jobs" after a verb.
const JOBS_RE = new RegExp([
  "\\b(?:find|source|search(?:\\s+for)?|look(?:ing)?\\s+for|scan|show|get|fetch|refresh|see|more|any|pull|match)\\b[^.!?]{0,45}\\b(?:jobs?|roles?|openings?|positions?|vacanc(?:y|ies)|matches|companies|employers|work)\\b",
  "\\b(?:jobs?|roles?|openings?|positions?|vacanc(?:y|ies)|companies|employers)\\b[^.!?]{0,30}\\b(?:match(?:es|ing)?|for me|that fit|fit(?:ting)?)\\b",
  "\\b(?:job\\s+matches?|job\\s+search|match\\s+me|matching\\s+(?:jobs?|roles?|companies)|source\\s+jobs|find\\s+(?:me\\s+)?(?:a\\s+)?(?:job|work|something)|just\\s+find|what'?s\\s+out\\s+there)\\b",
].join("|"), "i");
const RESEARCH_RE = /^(?:\s*(?:please|can you|could you|would you|will you|go ahead and|i want you to|i need you to)\s+)*(?:research|investigate|look into|deep[- ]dive(?:\s+into)?)\b|\b(?:run|do|start|refresh|redo|begin)\b[^.!?]{0,25}\b(?:company research|company report|background check)\b|\bresearch job\s*#?\d+\b/i;
const PITCH_RE = /\b(draft|write|create|prepare|make|update|redo)\b[^.!?]{0,30}\b(pitch|cover letter|application|intro|outreach email|application email)\b|\bpitch draft\b|\bdraft my pitch\b|\bcover letter\b/i;
const APPROVE_RE = /^(?:yes[,\s]+)?(?:i\s+)?(?:approve(?:d)?(?:\s+(?:it|the pitch|this pitch|draft))?|looks (?:good|great)(?:\s+to me)?|sign off|ship it|send it)[\s!.]*$/i;
const CHANGES_RE = /^(?:please\s+)?(?:request\s+)?(?:changes?|edits?|feedback)\b[^:\n]{0,40}[:\-–—]\s*(.+)$/is;
const SCHEDULE_RE = /\b(schedule|schedules|remind me|every day|every morning|every week|every month|daily|weekly|monthly|every (sunday|monday|tuesday|wednesday|thursday|friday|saturday))\b/i;
const NEXTISH_RE = /^(ok(ay)?|next|continue|go ahead|yes+|yeah+|yep+|yup+|yessir|sure|sounds good|do it|please do|ready|definitely|go for it|run it)[\s!.]*$/i;
// Affirmative replies to a question/offer the assistant just asked.
const AFFIRM_RE = /^(?:yes+|yeah+|yep+|yup+|yessir|yes sir|sure(?: thing)?|ok(?:ay)?|alright|all right|go ahead|go for it|do it|please do|please|run it|start it|let'?s do it|bet|sounds good|definitely|absolutely|of course|why not)(?:[\s,]+(?:please|then|tho|though|do it|go ahead|let'?s go))?[\s!.,]*$/i;
// The assistant just offered to run a job/matching search in prose (not a button).
const JOB_OFFER_RE = /\b(?:want me to|should i|shall i|ready for me to|shall we|should we|do you want me to)\b[^.!?]{0,80}\b(?:run|start|do|kick off|pull|scan|search|find|look)\b[^.!?]{0,60}\b(?:search|scan|jobs?|roles?|matches|matching|companies|listings?|openings?|positions?)\b|\b(?:run|start)\s+(?:the\s+|that\s+|your\s+)?(?:matching\s+)?(?:search|scan|job\s+search)\b/i;
// "just find", "find me something", "whatever you think" — stop asking and scan.
const JUST_FIND_RE = /\b(?:just\s+(?:find|search|scan|pick|go)|find\s+(?:me\s+)?(?:something|anything|whatever)|search\s+(?:something|anything)|whatever\s+(?:works|you\s+think)|don'?t\s+care|idc|you\s+(?:pick|choose|decide))\b/i;

// ---------------------------------------------------------------------------
// Autonomous-work intents (shared opportunities, weekly focus, strict limits)
// ---------------------------------------------------------------------------
// Mass pitches / mass applications: Xeera never does these — one tailored
// pitch per company, hard cap 10 per week, never sends or applies for anyone.
const MASS_APPLY_RE = new RegExp([
  "\\b(?:mass|bulk|batch|spray|shotgun|auto[-\\s]?apply)\\b[^.!?]{0,30}\\b(?:apply|applications?|pitches|pitch|jobs?|roles?)\\b",
  "\\bapply\\s+(?:to\\s+|for\\s+)?(?:all|every|everything|everywhere|every\\s+job|all\\s+jobs|all\\s+roles|as\\s+many|many|a\\s+bunch|\\d{2,})\\b",
  "\\b(?:draft|write|create|prepare|send|make|fire\\s+off|blast)\\b[^.!?]{0,40}\\b(?:all|every|each|multiple|many|several|a\\s+bunch\\s+of|\\d{2,})\\b[^.!?]{0,30}\\b(?:pitch(?:es)?|applications?|cover\\s+letters?|jobs?|roles?|companies)\\b",
  "\\b(?:all|every|each|multiple|many|several|\\d{2,})\\b[^.!?]{0,20}\\b(?:pitch\\s+drafts?|applications?|cover\\s+letters?)\\b",
  "\\b(?:apply|submit\\s+(?:my\\s+)?applications?)\\s+(?:for\\s+me|on\\s+my\\s+behalf)\\b",
].join("|"), "i");
const OPPORTUNITY_RESEARCH_RE = /\bresearch\s+(?:the\s+)?(?:shared\s+)?opportunit(?:y|ies)\s+#?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{1,2})\b/i;
const OPPORTUNITY_LIST_RE = /\b(?:shared\s+opportunit(?:y|ies)|opportunit(?:y|ies)|shared\s+(?:jobs?|leads?|roles?)|jobs?\s+shared\s+with\s+me|leads?\s+for\s+me|new\s+opportunit(?:y|ies)|anything\s+new\s+for\s+me)\b/i;
const FOCUS_CONFIRM_RE = /\b(?:confirm|lock\s+in|lock|go\s+with)\b[^.!?]{0,40}\b(?:focus|this\s+week'?s?\s*(?:3|three|companies|picks?)|the\s+(?:3|three)\s+compan(?:y|ies)|these\s+(?:3|three)?|them|those)\b|\bconfirm\s+(?:this\s+week'?s?\s+)?(?:3|three|focus|companies|picks?)\b|\block\s+(?:them|these|those)\s+in\b/i;
const FOCUS_SWAP_RE = /\b(?:swap|replace|change|switch)\b[^.!?]{0,40}\b(?:focus\s*(?:compan(?:y|ies))?\s*#?\s*|#\s*|compan(?:y|ies)\s*#?\s*|slot\s*#?\s*|number\s*)([1-3])\b/i;
const FOCUS_SOLUTION_RE = /\b(?:solution|approach|outreach\s+angle|game\s+plan|how\s+(?:do|should)\s+i\s+(?:pitch|approach|reach|win))\b[^.!?]{0,40}\b(?:focus|compan(?:y|ies)|#\s*[1-3]|(?:number|no\.?)\s*[1-3]|for\s+[1-3])\b|\bfocus\s*#?\s*[1-3]\b[^.!?]{0,30}\b(?:solution|approach|plan)\b|\bsolution\s+for\s+focus\s*#?\s*[1-3]\b/i;
const FOCUS_SHOW_RE = /\b(?:weekly\s+focus|focus\s+compan(?:y|ies)|my\s+focus|this\s+week'?s?\s+focus|this\s+week'?s?\s+(?:3|three|companies|plan|picks?)|plan\s+my\s+week|focus\s+for\s+(?:the|this)\s+week|who\s+are\s+my\s+(?:3|three)|(?:3|three)\s+compan(?:y|ies)\s+for\s+(?:this|the)\s+week|show\s+(?:me\s+)?(?:my\s+)?focus|open\s+focus|propose\s+(?:this\s+week'?s?\s+)?(?:3|three|focus))\b/i;

/** Plain one-line preview for the conversation list (no markdown noise). */
function previewText(value: string | null | undefined): string | null {
  if (!value) return null;
  const clean = value
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s*(?:[#>]+|[-*•])\s*/gm, "")
    .replace(/\s+/g, " ")
    .trim();
  return clean || null;
}

function parseFocusPosition(content: string): number | null {
  const match = /\b(?:focus\s*(?:compan(?:y|ies))?\s*#?\s*|#\s*|compan(?:y|ies)\s*#?\s*|slot\s*#?\s*|number\s*|no\.?\s*)([1-3])\b/i.exec(content);
  if (match) return Number(match[1]);
  const word = /\b(one|two|three)\b/i.exec(content);
  if (word) return ({ one: 1, two: 2, three: 3 } as Record<string, number>)[word[1].toLowerCase()] ?? null;
  return null;
}

/** Which source the candidate chose for job sourcing: their Vaultio account or across the net. */
const WEB_SCOPE_RE = /\b(?:across\s+(?:the\s+|th\s+)?(?:net|web|next|internet|all(?:\s+(?:job\s+boards?|boards?|jobs?|roles?|sites?|openings?|positions?))?|every(?:thing|\s+(?:job\s+)?boards?|\s+site)?)|the\s+(?:net|web)|internet|all\s+(?:the\s+)?(?:job\s+boards?|boards?|sites?|jobs?|openings?|positions?)|every\s+(?:job\s+)?board|any\s+(?:job\s+)?boards?|everywhere|anywhere|job\s+boards?|boards?|online|external|open\s+web|wider\s+web|whole\s+web)\b/i;
const VAULTIO_SCOPE_RE = /\bvaultio\b/i;
export function parseJobScope(content: string): JobScope | null {
  const text = content.trim();
  if (!text) return null;
  const web = WEB_SCOPE_RE.test(text);
  const vaultio = VAULTIO_SCOPE_RE.test(text);
  if (web && !vaultio) return "web";
  if (vaultio && !web) return "vaultio";
  if (web && vaultio) {
    if (/\b(?:not|skip|no|without|instead\s+of)\s+(?:the\s+)?vaultio\b/i.test(text)) return "web";
    if (/\b(?:vaultio\s+only|only\s+vaultio|(?:from|in|on)\s+vaultio)\b/i.test(text)) return "vaultio";
    return null;
  }
  return null;
}

// A whole message that picks a source ("across the net", "all job boards",
// "vaultio jobs", "find across all, top 3") must act immediately even if the
// source question was already answered or scrolled away — never loop back into
// another "which source?" prompt.
const SCOPE_START_RE = /^(?:(?:please|ok(?:ay)?|yes|sure|go\s+ahead(?:\s+and)?|do\s+it|run\s+it|alright)[,\s]+)*(?:(?:can\s+you|could\s+you|would\s+you|will\s+you)\s+)?(?:(?:find|search|scan|source|look(?:\s+for)?|show|get|pull|pick|do)\s+)?(?:(?:me|us)\s+)?(?:(?:some|a\s+few|the\s+top|top\s+\d+|all|new)\s+)*(?:jobs?\s+|roles?\s+|openings?\s+|positions?\s+|vacanc(?:y|ies)\s+)?(?:across\b|all\s+(?:the\s+)?(?:job\s+)?boards?\b|all\s+sites?\b|every\s+(?:job\s+)?board\b|everywhere\b|anywhere\b|online\b|open\s+web\b|wider\s+web\b|whole\s+web\b|internet\b|external\b|job\s+boards?\b|boards?\b|my\s+vaultio\b|vaultio\b|(?:from|in|on)\s+vaultio\b)/i;
export function parseJobScopeReply(content: string): JobScope | null {
  const text = content.trim();
  if (!text || text.includes("?")) return null;
  if (!SCOPE_START_RE.test(text)) return null;
  return parseJobScope(text);
}
const GREETING_RE = /^(?:hi|hey|hello|yo|sup|good (?:morning|afternoon|evening)|how are you|how'?s it going|what'?s up)\b/i;
// Whole-message greeting/small talk. Unlike GREETING_RE this never matches a
// message that goes on to ask for something ("hey, find me jobs"), so a plain
// "hey" can be answered as conversation without firing a workflow or attaching
// a card the person didn't ask for.
const SMALL_TALK_RE = /^(?:(?:hi|hey|hello|yo|sup|hiya|howdy|good (?:morning|afternoon|evening)|how are you(?: doing)?|how'?s it going|what'?s up|thanks(?: a lot| so much)?|thank you|cheers|nice|cool|awesome|got it)(?: there| xeera| again)?[\s!,.?~-]*)+$/i;
const UNSURE_RE = /^(?:i (?:don'?t know|am not sure)|not sure|no idea|what do you (?:recommend|suggest|think))\b/i;

/**
 * Questions *about* a topic or about how Xeera works ("How do you screen
 * applicants?", "What happens after I invite someone?") should be answered by
 * the model, not hijacked by a workflow-intent regex that starts a screening or
 * replies with a canned script. Real commands ("Can you screen ...", "Screen
 * ...") do not match this.
 */
const META_QUESTION_RE =
  /\b(?:how (?:do|does|would|will|can|should) (?:you|xeera|this|it|that|i|we)|what (?:do|does|can|will) (?:you|xeera|this|it)|what happens (?:when|if|after)|why (?:do|does|would|did|should|is|are|not)|what(?:'s| is) (?:the (?:difference|point|deal)|xeera|this)|explain (?:how|what|why)|tell me (?:about|how|what|why)|what can you do|who are you|how are you)\b/i;

function isMetaQuestion(content: string): boolean {
  return META_QUESTION_RE.test(content.trim());
}

const FIELD_LABEL: Record<TalentIntakeField, string> = {
  desired_role: "Desired role",
  locations: "Location & setup",
  seniority: "Seniority",
  skills: "Skills to lead with",
  preferences: "What matters most",
  compensation: "Compensation & timing",
};

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

interface ParsedSchedule {
  title: string;
  prompt: string;
  kind: ScheduleKind;
  cadence: ScheduleCadence;
  time_of_day: string;
  day_of_week: number | null;
  day_of_month: number | null;
}

/** Parse simple natural-language schedules such as "remind me every Monday at 09:00 to find new jobs". */
export function parseScheduleRequest(content: string): ParsedSchedule | null {
  const text = content.trim();
  let cadence: ScheduleCadence | null = null;
  if (/\b(?:every day|every morning|daily)\b/i.test(text)) cadence = "daily";
  else if (/\b(?:every month|monthly)\b/i.test(text)) cadence = "monthly";
  else if (/\bevery\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.test(text) || /\b(?:every week|weekly)\b/i.test(text)) cadence = "weekly";
  else if (/\b(?:once|one time|one-time|tomorrow)\b/i.test(text)) cadence = "once";
  if (!cadence) return null;

  let day_of_week: number | null = null;
  let day_of_month: number | null = null;
  if (cadence === "weekly") {
    const dayMatch = WEEKDAYS.findIndex((day) => new RegExp(`\\b${day}\\b`, "i").test(text));
    day_of_week = dayMatch >= 0 ? dayMatch : 1;
  }
  if (cadence === "monthly") {
    // Remove clock times first so "every month on the 5th at 09:00" never captures "09".
    const dateText = text
      .replace(/\b\d{1,2}:\d{2}\b/g, " ")
      .replace(/\b(?:at\s+)?\d{1,2}\s*(?:am|pm)\b/gi, " ");
    const domMatch = /\b(?:on\s+(?:the\s+)?)?(\d{1,2})(?:st|nd|rd|th)?\b/i.exec(dateText);
    const parsed = domMatch ? Number(domMatch[1]) : 1;
    day_of_month = parsed >= 1 && parsed <= 28 ? parsed : 1;
  }

  let time_of_day = "09:00";
  const m12 = /\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(text);
  const m24 = /\bat\s+(\d{1,2}):(\d{2})\b/i.exec(text);
  if (m12) {
    let hour = Number(m12[1]);
    const minute = Number(m12[2] ?? "0");
    if (hour < 1 || hour > 12 || minute > 59) return null;
    if (m12[3].toLowerCase() === "pm" && hour !== 12) hour += 12;
    if (m12[3].toLowerCase() === "am" && hour === 12) hour = 0;
    time_of_day = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  } else if (m24) {
    const hour = Number(m24[1]);
    const minute = Number(m24[2]);
    if (hour > 23 || minute > 59) return null;
    time_of_day = `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
  }

  let prompt = text
    .replace(/^(please\s+)?(can you\s+|could you\s+)?(remind me|set (?:a|an) reminder|schedule(?: a)?(?: reminder)?|create a schedule)\b/i, " ")
    .replace(/\b(?:every day|every morning|every week|every month|daily|weekly|monthly)\b/gi, " ")
    .replace(/\bevery\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/gi, " ")
    .replace(/\b(?:on\s+)?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)s?\b/gi, " ")
    .replace(/\b(?:at\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, " ")
    .replace(/\bat\s+\d{1,2}:\d{2}\b/gi, " ")
    .replace(/\b(?:once|one time|one-time|tomorrow)\b/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s,:\-–—]+|[\s.!?]+$/g, "")
    .replace(/^(?:to|and|that|about)\s+/i, "")
    .replace(/^[\s,:\-–—]+|[\s.!?]+$/g, "")
    .trim();

  let kind: ScheduleKind = "reminder";
  if (/\b(jobs?|roles?|openings?|positions?|matches|hiring|vacanc(?:y|ies))\b/i.test(text)) kind = "job_scan";
  else if (/\b(evidence|report|verification|verify|skills?|assessments?)\b/i.test(text)) kind = "evidence_check";

  if (prompt.length < 3) {
    prompt = kind === "job_scan"
      ? "Find new jobs that match my profile and report back."
      : kind === "evidence_check"
        ? "Refresh my verified evidence report and tell me what to verify next."
        : "Check in with me about my job search.";
  }
  const title = prompt.length > 60 ? `${prompt.slice(0, 57).trim()}…` : prompt;
  return { title, prompt: prompt.slice(0, 1000), kind, cadence, time_of_day, day_of_week, day_of_month };
}

function pickJobFromText(content: string, run: JobSourcingRun | null): string | null {
  if (!run || !run.jobs.length) return null;
  const index = parseJobIndex(content);
  if (index !== null) return run.jobs[index]?.id ?? null;
  const tokens = normalizeText(content)
    .split(" ")
    .filter((token) => token.length >= 4 && !["research", "company", "about", "please", "this", "that", "role", "jobs", "deep", "dive", "into", "look", "background", "check", "report"].includes(token));
  if (!tokens.length) return null;
  const matches = run.jobs.filter((job) => {
    const haystack = `${job.title} ${job.company ?? ""} ${job.snippet ?? ""}`.toLowerCase();
    return tokens.some((token) => haystack.includes(token));
  });
  return matches.length === 1 ? matches[0].id : null;
}

/** 1-based job reference in chat: "research job 2", "research job #2", "the first one". */
function parseJobIndex(content: string): number | null {
  const match = /\b(?:job|role|listing|option|number|no\.?|#)\s*#?(\d{1,2})\b/i.exec(content)
    ?? /\bresearch\s+(?:the\s+)?(\d{1,2})\b/i.exec(content);
  if (match) {
    const n = Number(match[1]);
    return Number.isInteger(n) && n >= 1 ? n - 1 : null;
  }
  if (/\b(?:first|1st)\b/i.test(content)) return 0;
  if (/\b(?:second|2nd)\b/i.test(content)) return 1;
  if (/\b(?:third|3rd)\b/i.test(content)) return 2;
  return null;
}

/** Strip generic pitch words to see whether the user named a specific company/role. */
function explicitPitchTarget(content: string): string {
  return content
    .toLowerCase()
    .replace(/\b(?:please|can you|could you|would you|draft|write|create|prepare|make|update|redo|a|an|the|my|me|for|to|pitch|cover letter|cover letter|application|intro|outreach email|application email|this|that|company|role|at|of|focus)\b/g, " ")
    .replace(/\b\d+\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export class ChatService {
  constructor(
    private readonly db: XeeraDb,
    private readonly config: XeeraConfig,
    private readonly integrations: IntegrationStore,
    private readonly missions: MissionService,
    private readonly talent: TalentService,
    private readonly schedules: ScheduleService,
    private readonly activity: ActivityLog,
    private readonly approvals: ApprovalService,
    private readonly memory: UserMemoryService,
  ) {}

  private modelConfigured(): boolean {
    return modelEndpoints(this.config.model).length > 0;
  }

  /** Load who the user is (display name + durable memory) for prompt personalisation. */
  private async aboutUser(organizationId: string, userId: string): Promise<string[]> {
    const lines: string[] = [];
    try {
      const user = await this.db.get<{ display_name: string | null }>(`SELECT display_name FROM users WHERE id = ?`, userId);
      const name = user?.display_name?.trim();
      if (name) lines.push(`You're talking with ${name}. Use their name only when it feels natural — not in every reply.`);
      lines.push(...(await this.memory.promptLines(organizationId, userId)));
    } catch (error) {
      console.warn("[xeera] could not load user memory", error);
    }
    return lines;
  }

  private workspaceSystemPrompt(accountType: AccountType, context: string[]): string {
    const workspace = accountType === "talent"
      ? "a talent workspace, helping one person land their next role"
      : "a company workspace, helping a recruiter hire with evidence";
    return [
      `You are Xeera, Vaultio's work partner, chatting inside ${workspace}.`,
      "",
      XEERA_VOICE,
      "",
      "Keep most replies to 2–5 short sentences (go longer when the question genuinely needs it). Light markdown is fine.",
      "Write like someone worth talking to: specific, alive, occasionally funny, never like a support bot reading a script. If you're not adding something they couldn't have guessed, cut it.",
      "",
      XEERA_HARD_RULES,
      "",
      "When the user wants to do something you can't do from chat, point them to the right button, tab or Settings.",
      ...context,
    ].join("\n");
  }

  private async recentTurns(conversationId: string, limit = 14): Promise<Array<{ role: "user" | "assistant"; content: string }>> {
    const rows = await this.db.all<{ role: string; content: string }>(
      `SELECT role, content FROM messages WHERE conversation_id = ? AND role IN ('user','assistant') ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      conversationId,
      limit,
    );
    return rows.reverse().map((row) => ({
      role: row.role === "assistant" ? "assistant" as const : "user" as const,
      content: row.content,
    }));
  }

  /**
   * Answer a free-form message with the model (Nexus → DeepSeek fallback).
   * `deterministic` is only used in the explicit offline/test mode where no
   * model is configured at all; when a model is configured, a failure throws
   * ModelUnavailableError instead of sending scripted text.
   */
  private async naturalReply(conversationId: string, system: string, deterministic: string): Promise<string> {
    if (!this.modelConfigured()) return deterministic;
    const turns = await this.recentTurns(conversationId);
    const reply = await generateConversationReply({ config: this.config, system, turns });
    return reply.text;
  }

  /** Brief, human reply to a plain greeting or "thanks" — no workflow push, no cards. */
  private async smallTalkReply(conversationId: string, accountType: AccountType, about: string[], deterministic: string): Promise<string> {
    const system = this.workspaceSystemPrompt(accountType, [
      "This message is just a greeting, thanks or small talk — not a task. Reply briefly and warmly like a person in 1–2 short sentences, with a little personality. Do not pitch features, list steps, or steer into a workflow unless they ask.",
      ...about,
    ]);
    return this.naturalReply(conversationId, system, deterministic);
  }

  async listConversations(organizationId: string, userId: string): Promise<ConversationSummary[]> {
    const rows = await this.db.all<ConversationRow>(
      `SELECT c.*, (SELECT m.content FROM messages m WHERE m.conversation_id = c.id ORDER BY m.rowid DESC LIMIT 1) AS last_message
       FROM conversations c
       WHERE c.organization_id = ? AND c.user_id = ?
       ORDER BY c.updated_at DESC LIMIT 50`,
      organizationId,
      userId,
    );
    return rows.map((row) => this.conversationSummary(row));
  }

  async createConversation(organizationId: string, userId: string, title?: unknown): Promise<ConversationSummary> {
    const cleanTitle = typeof title === "string" && title.trim() ? title.trim().slice(0, 120) : null;
    const id = newId();
    const timestamp = nowIso();
    await this.db.run(
      `INSERT INTO conversations (id, organization_id, user_id, channel, title, created_at, updated_at) VALUES (?, ?, ?, 'web', ?, ?, ?)`,
      id,
      organizationId,
      userId,
      cleanTitle,
      timestamp,
      timestamp,
    );
    return this.conversationSummary(await this.requireConversationRow(organizationId, userId, id));
  }

  async getConversation(organizationId: string, userId: string, conversationId: string): Promise<{ conversation: ConversationSummary; messages: MessageView[] }> {
    const row = await this.requireConversationRow(organizationId, userId, conversationId);
    return { conversation: this.conversationSummary(row), messages: await this.messages(conversationId) };
  }

  /** Wipe the transcript but keep the conversation (and any saved artifacts) intact. */
  async clearConversation(organizationId: string, userId: string, conversationId: string): Promise<{ conversation: ConversationSummary; messages: MessageView[] }> {
    await this.requireConversationRow(organizationId, userId, conversationId);
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(`DELETE FROM messages WHERE conversation_id = ?`, conversationId);
      await this.db.run(
        `UPDATE conversations SET title = NULL, updated_at = ? WHERE id = ? AND organization_id = ? AND user_id = ?`,
        timestamp,
        conversationId,
        organizationId,
        userId,
      );
    });
    return this.getConversation(organizationId, userId, conversationId);
  }

  /** Delete a conversation and its transcript. Missions/reports are kept and simply detached. */
  async deleteConversation(organizationId: string, userId: string, conversationId: string): Promise<{ id: string }> {
    await this.requireConversationRow(organizationId, userId, conversationId);
    await this.db.transaction(async () => {
      await this.db.run(`DELETE FROM messages WHERE conversation_id = ?`, conversationId);
      await this.db.run(
        `DELETE FROM conversations WHERE id = ? AND organization_id = ? AND user_id = ?`,
        conversationId,
        organizationId,
        userId,
      );
    });
    return { id: conversationId };
  }

  async messages(conversationId: string): Promise<MessageView[]> {
    const rows = await this.db.all<MessageRow>(
      `SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC LIMIT 500`,
      conversationId,
    );
    return rows.filter((row) => row.role !== "tool" && row.role !== "system").map((row) => ({
      id: row.id,
      conversation_id: row.conversation_id,
      role: row.role as MessageView["role"],
      content: row.content,
      metadata: parseJson(row.metadata, {}),
      created_at: row.created_at,
    }));
  }

  /**
   * Run a scheduled prompt as a fresh conversation through the same chat
   * orchestration (same guardrails). Returns a short summary for the schedule.
   */
  async runPrompt(organizationId: string, userId: string, prompt: string, title: string, options: { kind?: ScheduleKind } = {}): Promise<{ conversation_id: string; summary: string }> {
    const conversation = await this.createConversation(organizationId, userId, `Scheduled: ${title}`.slice(0, 120));
    // Scheduled job scans can't ask the source question interactively. Honour
    // an explicit source in the prompt ("find jobs across the net") and default
    // to the candidate's own Vaultio jobs otherwise. Reminders never scan jobs
    // just because the reminder text mentions "job search".
    const scheduledScope = options.kind === "job_scan" && JOBS_RE.test(prompt) ? parseJobScope(prompt) ?? "vaultio" : null;
    const result = await this.postMessage(
      organizationId,
      userId,
      conversation.id,
      scheduledScope
        ? { content: prompt, action: "source_jobs", job_scope: scheduledScope }
        : { content: prompt },
      { scheduledKind: options.kind },
    );
    const lastAssistant = [...result.messages].reverse().find((message) => message.role === "assistant");
    return {
      conversation_id: conversation.id,
      summary: (lastAssistant?.content ?? "Completed.").replace(/\s+/g, " ").slice(0, 600),
    };
  }

  async postMessage(
    organizationId: string,
    userId: string,
    conversationId: string,
    input: unknown,
    options: { scheduledKind?: ScheduleKind } = {},
  ): Promise<{ conversation: ConversationSummary; messages: MessageView[]; mission: MissionView | null }> {
    const parsed = postMessageSchema.safeParse(input);
    if (!parsed.success) {
      throw new ChatError("validation_error", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "), 400);
    }
    const conversation = await this.requireConversationRow(organizationId, userId, conversationId);
    const dedupeKey = parsed.data.client_message_id ? `client:${conversationId}:${parsed.data.client_message_id}` : null;
    if (dedupeKey) {
      const existing = await this.db.get<{ id: string }>(`SELECT id FROM messages WHERE dedupe_key = ?`, dedupeKey);
      if (existing) {
        return {
          conversation: this.conversationSummary(await this.requireConversationRow(organizationId, userId, conversationId)),
          messages: await this.messages(conversationId),
          mission: null,
        };
      }
    }

    const timestamp = nowIso();
    const userMessageId = newId();
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO messages (id, conversation_id, role, content, metadata, dedupe_key, created_at) VALUES (?, ?, 'user', ?, '{}', ?, ?)`,
        userMessageId,
        conversationId,
        parsed.data.content,
        dedupeKey,
        timestamp,
      );
      await this.db.run(
        `UPDATE conversations SET updated_at = ?, title = COALESCE(title, ?) WHERE id = ?`,
        timestamp,
        parsed.data.content.slice(0, 80),
        conversationId,
      );
    });

    // Learn durable, explicitly shared facts/preferences from this message
    // before building the reply prompt, so Xeera can use them right away and
    // in later conversations. Never let a memory hiccup break chat.
    try {
      await this.memory.observeUserMessage(organizationId, userId, conversationId, parsed.data.content);
    } catch (error) {
      console.warn("[xeera] could not update user memory", error);
    }

    let mission: MissionView | null;
    try {
      mission = await this.respond(organizationId, userId, conversation, parsed.data, userMessageId, options);
    } catch (error) {
      if (error instanceof ModelUnavailableError) {
        // No reply was produced: remove the unanswered user message so a retry
        // does not duplicate it, and surface a retryable error to the UI.
        await this.db.run(`DELETE FROM messages WHERE id = ?`, userMessageId);
        throw new ChatError("model_unavailable", error.message, 503);
      }
      throw error;
    }
    return {
      conversation: this.conversationSummary(await this.requireConversationRow(organizationId, userId, conversationId)),
      messages: await this.messages(conversationId),
      mission,
    };
  }

  private async respond(
    organizationId: string,
    userId: string,
    conversation: ConversationRow,
    input: z.infer<typeof postMessageSchema>,
    userMessageId: string,
    options: { scheduledKind?: ScheduleKind } = {},
  ): Promise<MissionView | null> {
    const accountType: AccountType = await this.integrations.workspaceAccountType(organizationId);
    if (accountType === "talent") {
      await this.respondTalent(organizationId, userId, conversation, input, userMessageId, options);
      return null;
    }
    return this.respondRecruiter(organizationId, userId, conversation, input, userMessageId);
  }

  // =========================================================================
  // Recruiter (company) flow
  // =========================================================================
  private connectCard(accountType: AccountType, integration: IntegrationView | null): ConnectVaultioCard {
    return {
      type: "connect_vaultio",
      account_type: accountType,
      connected: Boolean(integration && integration.status === "active"),
      status: integration?.status ?? null,
      reason: integration?.last_error ?? undefined,
      oauth_ready: Boolean(this.config.vaultioOAuthAuthorizeUrl),
    };
  }

  private async respondRecruiter(
    organizationId: string,
    userId: string,
    conversation: ConversationRow,
    input: z.infer<typeof postMessageSchema>,
    userMessageId: string,
  ): Promise<MissionView | null> {
    const integration = await this.integrations.get(organizationId);
    const about = await this.aboutUser(organizationId, userId);
    if (this.modelConfigured() && !input.action && !input.role_id && SMALL_TALK_RE.test(input.content.trim())) {
      const text = await this.smallTalkReply(conversation.id, "company", about, "Hey — what's on your mind?");
      await this.assistant(conversation.id, text, []);
      return null;
    }
    if (!integration) {
      const deterministic = "I'm Xeera, your recruiting work partner. Connect Vaultio first so I can read the roles, applicants and verified evidence I need. I never see or store more than the key needs.";
      const text = await this.naturalReply(
        conversation.id,
        this.workspaceSystemPrompt("company", [
          "Vaultio connection status: not connected yet.",
          "Because Vaultio isn't connected, you cannot read roles, applicants or evidence right now. Answer what they actually said first like a real person — give your honest take, chat, or explain how things work. If they want to see data or get moving, tell them connecting Vaultio (read-only) is the next step and point them to the Connect Vaultio button below; otherwise don't make the whole reply about connecting.",
          ...about,
        ]),
        deterministic,
      );
      const showConnectCta = !this.modelConfigured() || !isMetaQuestion(input.content);
      await this.assistant(conversation.id, text, showConnectCta ? [
        { label: "Connect Vaultio", kind: "connect" },
      ] : [], showConnectCta ? { cards: [this.connectCard("company", integration)] } : {});
      return null;
    }
    if (integration.status === "reauthorization_required") {
      const deterministic = "Your Vaultio connection needs attention before I can read anything. Vaultio rejected the stored key or it could not be decrypted. Reconnect with a current API key and I'll pick up where we left off.";
      const text = await this.naturalReply(
        conversation.id,
        this.workspaceSystemPrompt("company", [
          "Vaultio connection status: needs reconnecting — Vaultio rejected the stored key or it could not be decrypted.",
          "You cannot read roles, applicants or evidence until they reconnect. Answer what they actually said first like a real person; if they want to read data or move forward, explain the connection needs attention and point them to the Reconnect Vaultio button below. Don't make the whole reply about reconnecting.",
          ...about,
        ]),
        deterministic,
      );
      const showReconnectCta = !this.modelConfigured() || !isMetaQuestion(input.content);
      await this.assistant(conversation.id, text, showReconnectCta ? [
        { label: "Reconnect Vaultio", kind: "connect" },
        { label: "Open approvals", kind: "open_approvals" },
      ] : [], showReconnectCta ? { cards: [this.connectCard("company", integration)] } : {});
      return null;
    }
    if (integration.status !== "active") {
      const deterministic = "The Vaultio connection is not active. Connect a Vaultio API key in Settings to continue.";
      const text = await this.naturalReply(
        conversation.id,
        this.workspaceSystemPrompt("company", [
          "Vaultio connection status: not active.",
          "You cannot read roles, applicants or evidence until the connection is active again. Answer what they actually said first like a real person; if they want to read data or move forward, point them to Connect Vaultio or Settings. Don't make the whole reply about connecting.",
          ...about,
        ]),
        deterministic,
      );
      const showConnectCta = !this.modelConfigured() || !isMetaQuestion(input.content);
      await this.assistant(conversation.id, text, showConnectCta ? [
        { label: "Connect Vaultio", kind: "connect" },
      ] : [], showConnectCta ? { cards: [this.connectCard("company", integration)] } : {});
      return null;
    }

    const content = input.content;
    const meta = this.modelConfigured() && isMetaQuestion(content);

    // Follow-up reminders / assessment status for already-invited candidates.
    const wantsFollowUp = input.action === "follow_up_pending" || (!meta && FOLLOW_UP_RE.test(content) && FOLLOW_UP_WORDS_RE.test(content));
    const wantsAssessmentStatus = input.action === "follow_up_status" || (!meta && !wantsFollowUp && STATUS_WORDS_RE.test(content) && ASSESSMENT_WORDS_RE.test(content));
    if (wantsFollowUp || wantsAssessmentStatus) {
      const mission = await this.resolveCompletedMission(organizationId, content);
      if (!mission) {
        await this.assistant(
          conversation.id,
          "I haven't screened a role yet, so there are no invitations to follow up on. Tell me which role to screen first — for example, \"Screen the applicants for Senior Backend Engineer\" — then I'll help you invite candidates and nudge anyone who hasn't started.",
          [],
        );
        return null;
      }
      await this.respondFollowUps(organizationId, userId, conversation.id, mission, wantsFollowUp ? "prepare" : "status");
      return null;
    }

    // Posting or updating a role never writes to Vaultio directly: it always
    // prepares an approval for the exact payload. Checked before screening /
    // invite because a role description can mention those words.
    if (!input.action && !meta && ROLE_POST_INTENT.test(content)) {
      await this.respondRoleWrite(organizationId, userId, conversation.id, userMessageId, content, "create", integration);
      return null;
    }
    if (!input.action && !meta && ROLE_UPDATE_INTENT.test(content)) {
      await this.respondRoleWrite(organizationId, userId, conversation.id, userMessageId, content, "update", integration);
      return null;
    }

    const wantsScreening = input.action === "screen_role" || Boolean(input.role_id) || (!meta && SCREENING_INTENT.test(content));

    if (wantsScreening) {
      let roleId = input.role_id ?? null;
      let roleTitle: string | null = null;
      if (!roleId) {
        let roles: VaultioRole[];
        try {
          roles = await this.listRoles(organizationId, userId, conversation.id, userMessageId);
        } catch (error) {
          await this.assistant(conversation.id, this.describeProviderFailure(error), this.failureActions(error));
          return null;
        }
        if (!roles.length) {
          await this.assistant(conversation.id, "The connected Vaultio organisation has no roles visible to this key, so there is nothing to screen yet.", [
            { label: "Open settings", kind: "open_profile" },
          ]);
          return null;
        }
        const matches = matchRoles(content, roles);
        if (matches.length === 1) {
          roleId = matches[0].id;
          roleTitle = matches[0].title;
        } else {
          const options = matches.length > 1 ? matches : roles;
          await this.assistant(
            conversation.id,
            matches.length > 1
              ? "More than one role matches. Which role should I screen?"
              : "I can screen the applicants on any role this connection can read. Which one should I start with?",
            options.slice(0, 10).map((role) => ({ label: `Screen: ${role.title}`, kind: "screen_role" as const, role_id: role.id })),
          );
          return null;
        }
      } else {
        try {
          const { client, scopes } = await this.integrations.clientFor(organizationId);
          const executor = new ToolExecutor(this.db, { organizationId, missionId: null, userId, scopes, client });
          const role = await executor.run<VaultioRole>("vaultio.get_role", { role_id: roleId }, {
            idempotencyKey: `chat:${conversation.id}:${userMessageId}:role:${roleId}`,
            input: { role_id: roleId },
          });
          roleTitle = role.title;
        } catch {
          roleTitle = null;
        }
      }

      try {
        const mission = await this.missions.create({
          organizationId,
          userId,
          roleId,
          conversationId: conversation.id,
          idempotencyKey: `chat:${userMessageId}:mission:${roleId}`,
        });
        await this.assistant(
          conversation.id,
          "I've queued an evidence-backed screening mission. I'll retrieve the role's applicants, their Vaultio profiles and verified evidence, label every requirement honestly, and post the report here when it is saved. Nothing is sent to candidates and no one is rejected.",
          [{ label: "Open mission status", kind: "open_mission", mission_id: mission.id }],
          {
            mission_id: mission.id,
            cards: [{
              type: "mission",
              mission_id: mission.id,
              role_title: mission.role_title ?? roleTitle,
              status: mission.status,
              phase_label: mission.progress.label,
              progress: mission.progress,
              report_ready: Boolean(mission.report_id),
            }],
          },
        );
        return mission;
      } catch (error) {
        if (error instanceof IntegrationError) {
          await this.assistant(conversation.id, error.message, [{ label: "Reconnect Vaultio", kind: "connect" }], { cards: [this.connectCard("company", integration)] });
          return null;
        }
        const message = error instanceof Error ? error.message : "The mission could not be created.";
        await this.assistant(conversation.id, `I couldn't start that screening: ${message}`, []);
        return null;
      }
    }

    if (!meta && INVITE_INTENT.test(content)) {
      const mission = await this.resolveCompletedMission(organizationId, content);
      if (!mission) {
        await this.assistant(
          conversation.id,
          "I can prepare assessment invitations as soon as a screening report is complete. Tell me which role to screen first — for example, \"Screen the applicants for Senior Backend Engineer\" — then I'll help you invite the candidates you choose. Once you approve and confirm consent, Vaultio emails the invite for me.",
          [],
        );
        return null;
      }
      const report = await this.db.get<{ id: string }>(
        `SELECT id FROM screening_reports WHERE mission_id = ? AND organization_id = ?`,
        mission.id,
        organizationId,
      );
      const findings = report
        ? await this.db.all<{ external_candidate_id: string; candidate_name: string | null }>(
            `SELECT external_candidate_id, candidate_name FROM screening_findings WHERE report_id = ? AND organization_id = ?`,
            report.id,
            organizationId,
          )
        : [];
      const lower = content.toLowerCase();
      const matches = findings.filter((finding) => {
        const name = (finding.candidate_name ?? "").toLowerCase().trim();
        if (!name) return false;
        if (lower.includes(name)) return true;
        const parts = name.split(/\s+/).filter((part) => part.replace(/[^a-z0-9]/g, "").length >= 3);
        return parts.some((part) => {
          const clean = part.replace(/[^a-z0-9]/g, "");
          return clean.length >= 3 && new RegExp(`\\b${clean}\\b`, "i").test(lower);
        });
      });
      if (matches.length === 1) {
        try {
          await this.approvals.create(organizationId, userId, mission.id, { candidate_id: matches[0].external_candidate_id });
          await this.assistant(
            conversation.id,
            `I've prepared an assessment invitation for **${matches[0].candidate_name ?? "that candidate"}** on **${mission.role_title ?? "the role"}**. Nothing is sent yet — open approvals, review it, approve it and confirm candidate consent; then Vaultio will create the invitation link and email it to the candidate.`,
            [
              { label: "Review approvals", kind: "open_approvals" },
              { label: "Open report", kind: "open_report", mission_id: mission.id },
            ],
          );
        } catch (error) {
          if (error instanceof ApprovalError) {
            await this.assistant(conversation.id, error.message, [{ label: "Open report", kind: "open_report", mission_id: mission.id }]);
            return null;
          }
          if (error instanceof IntegrationError) {
            await this.assistant(conversation.id, error.message, [{ label: "Reconnect Vaultio", kind: "connect" }], {
              cards: [this.connectCard("company", integration)],
            });
            return null;
          }
          throw error;
        }
        return null;
      }
      await this.assistant(
        conversation.id,
        matches.length > 1
          ? `More than one candidate in the **${mission.role_title ?? "role"}** report matches that name. Open the report and choose **Prepare invitation** next to the person you mean — or tell me their full name.`
          : `I can invite any candidate from the **${mission.role_title ?? "role"}** screening report. Open the report and choose **Prepare invitation** next to their name — or tell me their name (for example, "Invite Avery Stone"). Once you approve and confirm consent, Vaultio emails the invite for me.`,
        [
          { label: "Open report", kind: "open_report", mission_id: mission.id },
          { label: "Review approvals", kind: "open_approvals" },
        ],
      );
      return null;
    }

    const greetings = /\b(hi|hello|hey|help|what can you do)\b/i.test(content);
    const deterministic = greetings || content.length < 3
      ? "I'm Xeera, your recruiting work partner. Tell me which role to screen — for example, \"Screen the applicants for Senior Backend Engineer\" — and I'll build an evidence-labelled report. After you approve and confirm consent, I can email assessment invitations through Vaultio and follow up with anyone who hasn't started yet."
      : "I can screen a role's existing Vaultio applicants and produce an evidence-backed report, email assessment invitations after your approval and candidate consent, and follow up with anyone who hasn't completed the assessment yet. Tell me which role to start with.";
    const recentMissions = (await this.missions.list(organizationId)).slice(0, 5);
    const missionContext = recentMissions.length
      ? [`Recent screening missions: ${recentMissions.map((mission) => `${mission.role_title ?? "Untitled role"} — ${mission.status}${mission.progress?.label ? ` (${mission.progress.label})` : ""}`).join("; ")}.`]
      : [];
    const system = this.workspaceSystemPrompt("company", [
      `Vaultio connection: active${integration.external_account_name ? ` (${integration.external_account_name})` : ""}.`,
      ...missionContext,
      "What you can do in this workspace: screen the applicants already on a Vaultio role and produce an evidence-backed report with honest labels (proven, partial, not shown, not assessed); prepare assessment invitations and follow-up reminders that only run after the recruiter approves and confirms candidate consent; create recurring check-ins; open reports, approvals or Settings.",
      "This message is free-form, not a workflow command. Respond as Xeera with a real reaction and your honest take first — push back if their premise is weak. Only bring up screening or a button when it's what they're actually after; don't funnel every message into 'tell me which role to screen', and don't end every reply with a question. If they do want to screen a role, ask which one (or point to the role chips) — don't start screening on your own.",
      "Leave them with something worth thinking about — a sharp observation, a useful distinction or a concrete suggestion — not a menu of buttons.",
      ...about,
    ]);
    const text = await this.naturalReply(conversation.id, system, deterministic);
    await this.assistant(
      conversation.id,
      text,
      this.modelConfigured()
        ? []
        : [{ label: "Choose a role to screen", kind: "screen_role", prompt: "Screen the applicants" }, { label: "Open approvals", kind: "open_approvals" }],
    );
    return null;
  }

  /**
   * Deterministic role posting / update flow. Parses the message into the exact
   * Vaultio role fields, resolves the target role for updates, and asks for
   * anything required that is missing. Always ends in prepareRoleApproval.
   */
  private async respondRoleWrite(
    organizationId: string,
    userId: string,
    conversationId: string,
    userMessageId: string,
    content: string,
    mode: "create" | "update",
    integration: IntegrationView | null,
  ): Promise<void> {
    const parsed = parseRoleDraft(content, mode);
    const fields = parsed.fields;

    if (mode === "create") {
      if (typeof fields.title !== "string" || !fields.title.trim()) {
        await this.assistant(
          conversationId,
          "I can prepare a new role posting for your approval. What should the role be called?\n\nSend it in one message, for example:\nTitle: Senior Backend Engineer\nDescription: Build and maintain our backend services and APIs.\nSkills: TypeScript, Node.js, SQL\nLocation: Remote\nJob type: full_time\nExperience: senior\nBudget: 120000",
          [],
        );
        return;
      }
      if (typeof fields.description !== "string" || fields.description.trim().length < 20) {
        await this.assistant(
          conversationId,
          `Got it - **${fields.title}**. Add a short description for the role (at least 20 characters) so I can prepare the posting for your approval. You can include other details too (Skills:, Location:, Job type:, Experience:, Budget:, Deadline:).`,
          [],
        );
        return;
      }
      await this.submitRoleApproval(organizationId, userId, conversationId, {
        kind: "role_post",
        conversation_id: conversationId,
        ...fields,
      }, integration);
      return;
    }

    let roles: VaultioRole[];
    try {
      roles = await this.listRoles(organizationId, userId, conversationId, userMessageId);
    } catch (error) {
      await this.assistant(conversationId, this.describeProviderFailure(error), this.failureActions(error));
      return;
    }
    if (!roles.length) {
      await this.assistant(conversationId, "The connected Vaultio organisation has no roles visible to this key, so there is nothing to update yet.", [
        { label: "Open settings", kind: "open_profile" },
      ]);
      return;
    }
    const matches = matchRoles(`${content} ${parsed.roleHint}`, roles);
    const role = matches.length === 1 ? matches[0] : matches.length === 0 && roles.length === 1 ? roles[0] : null;
    if (!role) {
      const options = (matches.length > 1 ? matches : roles).slice(0, 10);
      await this.assistant(
        conversationId,
        `${matches.length > 1 ? "More than one role matches. Which role should I update?" : "Which role should I update?"}\n${options.map((item) => `- **${item.title}** (${item.status})`).join("\n")}\n\nReply with the role name and the change, for example: "Close the ${options[0].title} role".`,
        [],
      );
      return;
    }

    const nextFields: Record<string, unknown> = { ...fields };
    if (typeof nextFields.title === "string" && nextFields.title.trim() === role.title) delete nextFields.title;
    if (Object.keys(nextFields).length === 0) {
      await this.assistant(
        conversationId,
        `What would you like to change on **${role.title}** (${role.status})? For example:\n- status: completed (closes the role)\n- budget: 120000\n- location: Berlin\n- title: Staff Backend Engineer\n- skills: TypeScript, Node.js, SQL\n- description: Updated role description (at least 20 characters)`,
        [],
      );
      return;
    }
    await this.submitRoleApproval(organizationId, userId, conversationId, {
      kind: "role_update",
      conversation_id: conversationId,
      role_id: role.id,
      ...nextFields,
    }, integration);
  }

  private async submitRoleApproval(
    organizationId: string,
    userId: string,
    conversationId: string,
    input: Record<string, unknown>,
    integration: IntegrationView | null,
  ): Promise<void> {
    try {
      const approval = await this.approvals.prepareRoleApproval(organizationId, userId, input);
      const title = approval.action_payload.role_title ?? "the role";
      await this.assistant(
        conversationId,
        approval.action_type === "role_post"
          ? `I've prepared the role posting for **${title}** and added it to your approvals. Nothing is posted to Vaultio until you approve the exact details there.`
          : `I've prepared the update to **${title}** and added it to your approvals. Nothing changes in Vaultio until you approve the exact change there.`,
        [{ label: "Review approval", kind: "open_approvals" }],
      );
    } catch (error) {
      if (error instanceof ApprovalError) {
        if (error.code === "missing_scope") {
          await this.assistant(conversationId, error.message, [{ label: "Reconnect Vaultio", kind: "connect" }], {
            cards: [this.connectCard("company", integration)],
          });
          return;
        }
        await this.assistant(conversationId, error.code === "role_not_found" ? error.message : `I couldn't prepare that role change: ${error.message}`, []);
        return;
      }
      if (error instanceof IntegrationError) {
        await this.assistant(conversationId, error.message, [{ label: "Reconnect Vaultio", kind: "connect" }], {
          cards: [this.connectCard("company", integration)],
        });
        return;
      }
      if (error instanceof VaultioApiError) {
        await this.assistant(conversationId, this.describeProviderFailure(error), this.failureActions(error));
        return;
      }
      throw error;
    }
  }

  /** Most recent completed screening mission, preferring one whose role title is mentioned. */
  private async resolveCompletedMission(
    organizationId: string,
    content: string,
  ): Promise<{ id: string; role_title: string | null; external_role_id: string | null; conversation_id: string | null } | null> {
    const missions = await this.db.all<{ id: string; role_title: string | null; external_role_id: string | null; conversation_id: string | null }>(
      `SELECT id, role_title, external_role_id, conversation_id FROM missions
       WHERE organization_id = ? AND status = 'completed'
         AND EXISTS (SELECT 1 FROM screening_reports r WHERE r.mission_id = missions.id)
       ORDER BY created_at DESC LIMIT 20`,
      organizationId,
    );
    if (!missions.length) return null;
    const text = ` ${content.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;
    const matched = missions.find((mission) => {
      const title = (mission.role_title ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (!title) return false;
      if (text.includes(` ${title} `)) return true;
      const tokens = title.split(" ").filter((token) => token.length >= 4 && !STOP_WORDS.has(token));
      return tokens.length >= 2 && tokens.every((token) => text.includes(` ${token} `));
    });
    return matched ?? missions[0];
  }

  /** Answer assessment status questions and prepare human-approved follow-up reminders. */
  private async respondFollowUps(
    organizationId: string,
    userId: string,
    conversationId: string,
    mission: { id: string; role_title: string | null },
    mode: "prepare" | "status",
  ): Promise<void> {
    const roleTitle = mission.role_title ?? "the role";
    let result;
    try {
      result = await this.approvals.prepareFollowUps(organizationId, userId, mission.id, { dry_run: mode === "status" });
    } catch (error) {
      if (error instanceof IntegrationError) {
        await this.assistant(conversationId, error.message, [{ label: "Reconnect Vaultio", kind: "connect" }]);
        return;
      }
      throw error;
    }

    const stateLabel: Record<string, string> = {
      completed: "completed",
      in_progress: "started, not finished",
      not_started: "not started",
      unknown: "couldn't check status",
    };
    const skipLabel: Record<string, string> = {
      completed: "already completed",
      invitation_not_sent: "invitation not emailed",
      status_unavailable: "status unavailable",
      follow_up_limit_reached: "follow-up limit reached",
      followed_up_recently: "followed up recently",
    };

    if (result.reason === "no_invitations") {
      await this.assistant(
        conversationId,
        `I haven't emailed any assessment invitations for **${roleTitle}** yet. Open the report and choose **Prepare invitation** on the candidates you want to invite — once you approve and confirm consent, Vaultio sends the invite for me. After that I can follow up with anyone who hasn't started.`,
        [{ label: "Open report", kind: "open_report", mission_id: mission.id }],
      );
      return;
    }

    const pending = result.statuses.filter((item) => item.state !== "completed");
    if (mode === "status") {
      const lines = [`Here's where the **${roleTitle}** invitations stand:`];
      for (const item of result.statuses) {
        const extra = item.follow_up_count > 0 ? ` · ${item.follow_up_count} follow-up${item.follow_up_count === 1 ? "" : "s"} sent` : "";
        lines.push(`- **${item.candidate_name}** — ${stateLabel[item.state]}${extra}`);
      }
      if (result.reason === "all_completed") {
        lines.push("Everyone invited has completed the assessment — nothing to follow up on.");
      } else if (pending.length) {
        const eligibleCount = result.statuses.filter((item) => item.eligible).length;
        lines.push(
          eligibleCount
            ? `${pending.length} candidate${pending.length === 1 ? " hasn't" : "s haven't"} completed it yet. Say "follow up with pending candidates" and I'll prepare gentle reminders for your approval.`
            : `${pending.length} candidate${pending.length === 1 ? " hasn't" : "s haven't"} completed it yet, but they were followed up recently or reached the follow-up limit.`,
        );
      }
      await this.assistant(
        conversationId,
        lines.join("\n"),
        pending.some((item) => item.eligible)
          ? [{ label: "Prepare follow-ups", kind: "follow_up_pending" }, { label: "Open report", kind: "open_report", mission_id: mission.id }]
          : [{ label: "Open report", kind: "open_report", mission_id: mission.id }],
      );
      return;
    }

    if (result.reason === "all_completed") {
      await this.assistant(
        conversationId,
        `Good news — everyone invited for **${roleTitle}** has already completed the assessment. Nothing to follow up on.`,
        [{ label: "Open report", kind: "open_report", mission_id: mission.id }],
      );
      return;
    }

    if (result.reason === "none_eligible") {
      const notes = result.statuses
        .filter((item) => item.state !== "completed")
        .map((item) => `- **${item.candidate_name}** — ${stateLabel[item.state]} (${skipLabel[item.reason ?? ""] ?? "not eligible yet"})`);
      await this.assistant(
        conversationId,
        `I checked the **${roleTitle}** invitations — nobody is due a reminder right now:\n${notes.join("\n")}\n\nI space follow-ups out and cap them so candidates aren't spammed.`,
        [{ label: "Open report", kind: "open_report", mission_id: mission.id }],
      );
      return;
    }

    if (result.approval) {
      const eligible = result.statuses.filter((item) => item.eligible);
      const list = eligible.map((item) => `- **${item.candidate_name}** — ${stateLabel[item.state]}`).join("\n");
      const skipped = result.statuses.filter((item) => !item.eligible && item.state !== "completed");
      const skippedNote = skipped.length
        ? `\n\nNot included: ${skipped.map((item) => `${item.candidate_name} (${skipLabel[item.reason ?? ""] ?? item.reason ?? "skipped"})`).join(", ")}.`
        : "";
      await this.assistant(
        conversationId,
        `Here's who hasn't completed the **${roleTitle}** assessment yet:\n${list}${skippedNote}\n\nI've prepared a gentle follow-up reminder for your approval. Approve it and Vaultio will email them their assessment link again — nothing is sent until you approve.`,
        [{ label: "Review approval", kind: "open_approvals" }],
      );
    }
  }

  private async listRoles(organizationId: string, userId: string, conversationId: string, messageId: string): Promise<VaultioRole[]> {
    const { client, scopes } = await this.integrations.clientFor(organizationId);
    const executor = new ToolExecutor(this.db, {
      organizationId,
      missionId: null,
      userId,
      scopes,
      client,
    });
    const page = await executor.run<{ data: VaultioRole[]; pagination: { next_cursor: string | null; has_more: boolean } }>(
      "vaultio.list_roles",
      { limit: 50 },
      { idempotencyKey: `chat:${conversationId}:${messageId}:roles`, input: { limit: 50 } },
    );
    return page.data;
  }

  private describeProviderFailure(error: unknown): string {
    if (error instanceof VaultioApiError) {
      if (error.status === 401) return "Vaultio rejected the connected key. Reconnect with a current API key and try again.";
      if (error.status === 403) return "The connected Vaultio key does not grant the scopes needed to list roles. Reconnect with roles, applicants, candidates and evidence read access.";
      if (error.isTransient) return "Vaultio did not respond just now. Nothing was changed — try again in a moment.";
      return `Vaultio couldn't list roles: ${error.message}`;
    }
    if (error instanceof IntegrationError) return error.message;
    if (error instanceof PolicyError) return error.message;
    return "I couldn't read the roles from Vaultio.";
  }

  private failureActions(error: unknown): MessageAction[] {
    if (error instanceof VaultioApiError && error.status === 401) return [{ label: "Reconnect Vaultio", kind: "connect" }];
    if (error instanceof VaultioApiError && error.status === 403) return [{ label: "Reconnect Vaultio", kind: "connect" }];
    if (error instanceof IntegrationError) return [{ label: "Reconnect Vaultio", kind: "connect" }];
    return [];
  }

  // =========================================================================
  // Talent flow
  // =========================================================================
  private intakeCard(view: TalentIntakeView): IntakeProgressCard {
    const filled: Partial<Record<TalentIntakeField, string>> = {};
    for (const field of TALENT_INTAKE_FIELDS) {
      const value = view.intake[field];
      if (value) filled[field] = value;
    }
    return {
      type: "intake_progress",
      step: view.step,
      answered: view.answered,
      total: view.total,
      next_field: view.next_field,
      filled,
    };
  }

  private reportCard(report: TalentVerificationReport): MessageCard {
    return { type: "verification_report", report };
  }

  private jobsCard(run: JobSourcingRun): MessageCard {
    return { type: "jobs", run };
  }

  private researchCard(report: CompanyResearchReport): MessageCard {
    return { type: "company_research", report };
  }

  private questionsCard(report: CompanyResearchReport): MessageCard {
    return { type: "research_questions", research: report };
  }

  /** Research card, plus the candidate's solution questions while they are open. */
  private researchCards(report: CompanyResearchReport): MessageCard[] {
    const cards: MessageCard[] = [this.researchCard(report)];
    const questions = (report.candidate_questions ?? []).filter((question) => question.question?.trim());
    if (questions.length && report.candidate_questions_skipped !== true) cards.push(this.questionsCard(report));
    return cards;
  }

  private pitchCard(pitch: PitchDraft): MessageCard {
    return { type: "pitch", pitch };
  }

  private talentIntro(): string {
    return [
      "I'm Xeera, your talent work partner. Here's how we'll work together:",
      "1. You tell me the role you want, in your own words — I'll ask a few quick questions.",
      "2. You connect your Vaultio talent account (approve in Vaultio or paste a key from Vaultio Settings → API access). I only get read access to your own profile, verified evidence and job matches.",
      "3. I read your Vaultio Verified evidence and show you your proven skills and gaps, with deep links to verify more.",
      "4. When you want jobs, I first ask whether to scan your Vaultio jobs or the wider net, then source only from that choice, research companies with cited sources and public ratings, and draft a pitch grounded in your verified evidence.",
      "5. You approve the draft, then copy, export or open it in your own mail app. I never send anything myself, and I never invent company claims or upgrade a skill to verified without Vaultio evidence.",
    ].join("\n");
  }

  private async postConnectPrompt(conversationId: string, integration: IntegrationView | null, active: boolean, withIntro: boolean): Promise<void> {
    const reauth = integration && (integration.status === "reauthorization_required" || integration.status === "error");
    const text = active
      ? "Your Vaultio talent account is connected. Just tell me what you'd like to do next — for example “find jobs”, “refresh my report”, or “research job 1”."
      : reauth
        ? "Your Vaultio connection needs attention before I can read your verified evidence. Reconnect your talent account — approve it in Vaultio or paste a fresh talent key from Vaultio Settings → API access."
        : `${withIntro ? `${this.talentIntro()}\n\n` : ""}Connect your Vaultio talent account next. Choose **Connect Vaultio** to approve read-only access in Vaultio, or paste a talent API key from Vaultio → Settings → API access (scopes: talent:profile:read, talent:evidence:read, talent:jobs:read). I never see your Vaultio password or store more than the key needs.`;
    await this.assistant(conversationId, text, active ? [] : [{ label: reauth ? "Reconnect Vaultio" : "Connect Vaultio", kind: "connect" }], {
      cards: active ? [] : [this.connectCard("talent", integration)],
    });
  }

  /** Persist the durable parts of a talent intake answer as user memory. */
  private async rememberIntakeField(organizationId: string, userId: string, field: TalentIntakeField, value: string): Promise<void> {
    const content = value.trim();
    if (!content) return;
    const mapping: Record<TalentIntakeField, { kind: UserMemoryKind; prefix: string }> = {
      desired_role: { kind: "goal", prefix: "Target role" },
      locations: { kind: "fact", prefix: "Location & setup" },
      seniority: { kind: "fact", prefix: "Seniority" },
      skills: { kind: "fact", prefix: "Skills to lead with" },
      preferences: { kind: "preference", prefix: "What matters most" },
      compensation: { kind: "preference", prefix: "Compensation & timing" },
    };
    const mapped = mapping[field];
    if (!mapped) return;
    try {
      await this.memory.remember({
        organizationId,
        userId,
        kind: mapped.kind,
        content: `${mapped.prefix}: ${content}`,
        salience: 2,
        source: "intake",
      });
    } catch (error) {
      console.warn("[xeera] could not save intake memory", error);
    }
  }

  private async respondTalent(
    organizationId: string,
    userId: string,
    conversation: ConversationRow,
    input: z.infer<typeof postMessageSchema>,
    userMessageId: string,
    options: { scheduledKind?: ScheduleKind } = {},
  ): Promise<void> {
    const content = input.content.trim();
    const action = input.action ?? null;
    const meta = this.modelConfigured() && isMetaQuestion(content);
    let view = await this.talent.profileView(organizationId, userId);
    const integration = await this.integrations.get(organizationId);
    const active = Boolean(integration && integration.status === "active" && integration.account_type === "talent");
    const about = await this.aboutUser(organizationId, userId);

    // Explicit connect/reconnect request.
    if (action === "connect" || CONNECT_RE.test(content)) {
      await this.postConnectPrompt(conversation.id, integration, active, false);
      return;
    }

    // 1. Intake comes first — before Vaultio is connected.
    if (view.next_field) {
      // A plain "hey" while we're getting to know them should feel like meeting
      // a person, not trigger the feature tour or a progress card.
      if (this.modelConfigured() && !action && SMALL_TALK_RE.test(content)) {
        const system = this.workspaceSystemPrompt("talent", [
          `Current step: talent intake (before Vaultio is connected). The next intake question is: ${view.next_question}`,
          "They just greeted you or said thanks — it's not an answer to the intake question. Reply in 1–2 warm, natural sentences like a person meeting them for the first time. You can lightly invite them to say what they're looking for, in your own words, but don't dump a feature list, don't interrogate them, and don't pretend their greeting was saved as an answer.",
          ...about,
        ]);
        const text = await this.naturalReply(conversation.id, system, "Hey — good to see you. What kind of role are you chasing?");
        await this.assistant(conversation.id, text, []);
        return;
      }
      if (TALENT_HELP_RE.test(content) || TALENT_HELP_TEXT_RE.test(content)) {
        const deterministic = `${this.talentIntro()}\n\nLet's start with your search. ${view.next_question}`;
        const system = this.workspaceSystemPrompt("talent", [
          `Current step: talent intake (before Vaultio is connected). The next intake question is: ${view.next_question}`,
          "What you can do overall: capture their search brief, read their Vaultio-verified evidence once connected, show proven skills and gaps, ask whether to source jobs from Vaultio or across the net before scanning, research companies with cited sources, and draft a pitch they approve before export. You never send anything yourself.",
          "They asked a question instead of answering the intake question. Answer it like a person with your own take — it's fine to be honest that it depends on what they want — then gently return to the next intake question. Don't pretend their message was saved as an answer.",
          ...about,
        ]);
        const text = await this.naturalReply(conversation.id, system, deterministic);
        await this.assistant(conversation.id, text, [], {
          cards: [this.intakeCard(view)],
        });
        return;
      }
      // With a real model configured, side questions, greetings and "not sure"
      // replies during intake get a real answer instead of being saved as the
      // answer to the intake question. Offline/test mode keeps the simple flow.
      const sideQuestion = meta || GREETING_RE.test(content) || UNSURE_RE.test(content) || /^why\b/i.test(content);
      if (this.modelConfigured() && sideQuestion) {
        const deterministic = `Let's start with your search. ${view.next_question}`;
        const system = this.workspaceSystemPrompt("talent", [
          `Current step: talent intake (before Vaultio is connected). The next intake question is: ${view.next_question}`,
          "They sent a side question, comment or greeting instead of answering that question. Respond to what they actually said first like a person — answer it, or give your own honest suggestion if they're unsure — then gently come back to the intake question if it fits. Don't pretend their message was saved as their answer.",
          "What you can do overall: capture their search brief, read their Vaultio-verified evidence once connected, show proven skills and gaps, ask whether to source jobs from Vaultio or across the net before scanning, research companies with cited sources, and draft a pitch they approve before export. You never send anything yourself.",
          ...about,
        ]);
        const text = await this.naturalReply(conversation.id, system, deterministic);
        await this.assistant(conversation.id, text, [], { cards: [this.intakeCard(view)] });
        return;
      }
      const field = view.next_field;
      view = await this.talent.saveIntakeAnswer(organizationId, userId, field, content);
      await this.rememberIntakeField(organizationId, userId, field, content);
      if (view.next_field) {
        const deterministic = `Got it — saved under **${FIELD_LABEL[field]}**.\n\n${view.next_question}`;
        if (this.modelConfigured()) {
          const filled = TALENT_INTAKE_FIELDS
            .filter((item) => view.intake[item])
            .map((item) => `${FIELD_LABEL[item]}: ${view.intake[item]}`)
            .join("; ");
          const system = this.workspaceSystemPrompt("talent", [
            `Current step: talent intake. You just saved their answer for ${FIELD_LABEL[field]}: "${content}".`,
            `Search brief so far — ${filled}.`,
            `Reply like a person in 1–3 short sentences: react to the specific thing they said with a quick honest take (not generic praise), then ask the next question naturally: ${view.next_question}`,
            "Don't say 'Got it — saved under' and don't read the brief back as a list; this should feel like a sharp friend helping them think, not a form. If they packed extra detail into their answer, acknowledge the most interesting part.",
            ...about,
          ]);
          const text = await this.naturalReply(conversation.id, system, deterministic);
          await this.assistant(conversation.id, text, [], { cards: [this.intakeCard(view)] });
          return;
        }
        await this.assistant(conversation.id, deterministic, [], {
          cards: [this.intakeCard(view)],
        });
        return;
      }
      await this.activity.record({
        organizationId,
        userId,
        kind: "talent.intake_completed",
        title: "Search brief captured",
        detail: "Talent intake complete; next step is connecting Vaultio.",
        status: "ok",
      });
      view = await this.talent.profileView(organizationId, userId);
      const afterIntake = await this.integrations.get(organizationId);
      const afterIntakeActive = Boolean(afterIntake && afterIntake.status === "active" && afterIntake.account_type === "talent");
      if (afterIntakeActive) {
        await this.talentRefreshReport(organizationId, userId, conversation.id, view);
        return;
      }
      const briefText = `**${view.intake.desired_role}**${view.intake.locations ? ` · ${view.intake.locations}` : ""}`;
      const deterministic = `Thanks — I've got your search brief: ${briefText}.\n\nNext, connect your Vaultio talent account. I only get read access to your own profile, verified evidence and job matches — nothing else. You can approve the connection in Vaultio or paste a talent key from Vaultio → Settings → API access.`;
      if (this.modelConfigured()) {
        const system = this.workspaceSystemPrompt("talent", [
          `Current step: talent intake just finished. Their search brief: ${briefText}.`,
          "Their Vaultio talent account isn't connected yet. React to their last answer like a real person in 1–2 short sentences (share a quick honest take if it fits), then tell them the next step is connecting Vaultio (read-only) and point them to the Connect Vaultio button below. Don't say 'Got it — saved' and don't read the brief back as a list.",
          ...about,
        ]);
        const text = await this.naturalReply(conversation.id, system, deterministic);
        await this.assistant(conversation.id, text, [{ label: "Connect Vaultio", kind: "connect" }], {
          cards: [this.intakeCard(view), this.connectCard("talent", afterIntake)],
        });
        return;
      }
      await this.assistant(
        conversation.id,
        deterministic,
        [{ label: "Connect Vaultio", kind: "connect" }],
        { cards: [this.intakeCard(view), this.connectCard("talent", afterIntake)] },
      );
      return;
    }

    // 2. Not connected yet.
    if (!active) {
      const reauth = Boolean(integration && (integration.status === "reauthorization_required" || integration.status === "error"));
      if (!action && SMALL_TALK_RE.test(content)) {
        const text = await this.smallTalkReply(conversation.id, "talent", about, "Hey — what's on your mind?");
        await this.assistant(conversation.id, text, this.modelConfigured() ? [] : [{ label: reauth ? "Reconnect Vaultio" : "Connect Vaultio", kind: "connect" }]);
        return;
      }
      const deterministic = reauth
        ? "Your Vaultio connection needs attention before I can read your verified evidence. Reconnect your talent account — approve it in Vaultio or paste a fresh talent key from Vaultio Settings → API access."
        : `${TALENT_HELP_RE.test(content) ? `${this.talentIntro()}\n\n` : ""}Connect your Vaultio talent account next. Choose **Connect Vaultio** to approve read-only access in Vaultio, or paste a talent API key from Vaultio → Settings → API access (scopes: talent:profile:read, talent:evidence:read, talent:jobs:read). I never see your Vaultio password or store more than the key needs.`;
      const brief = view.intake.desired_role
        ? `Their search brief so far: ${view.intake.desired_role}${view.intake.locations ? ` · ${view.intake.locations}` : ""}.`
        : "They haven't finished their search brief yet.";
      const system = this.workspaceSystemPrompt("talent", [
        `Vaultio talent connection status: ${reauth ? "needs reconnecting" : "not connected yet"}. ${brief}`,
        "What you can do once connected: read their Vaultio-verified evidence and show proven skills and gaps, find matching jobs, research companies with cited sources, and draft a pitch they approve before export. Nothing is sent by Xeera.",
        "Answer what they actually said first like a real person with your own take. If they want to read their evidence, find jobs or get moving, tell them the next step is connecting their Vaultio talent account (read-only) and point them to the Connect Vaultio button below; if they're just chatting or asking something general, don't make the whole reply about connecting.",
        ...about,
      ]);
      const text = await this.naturalReply(conversation.id, system, deterministic);
      await this.assistant(conversation.id, text, [{ label: reauth ? "Reconnect Vaultio" : "Connect Vaultio", kind: "connect" }], {
        cards: [this.connectCard("talent", integration)],
      });
      return;
    }

    // 3. Connected: explicit intents first, then step-based continuation.
    try {
      // Plain "hey" / "thanks" is conversation, not a command: answer briefly
      // and don't attach the current step's card or action chips.
      if (!action && !input.job_id && !input.research_report_id && SMALL_TALK_RE.test(content)) {
        const text = await this.smallTalkReply(conversation.id, "talent", about, "Hey — what's on your mind?");
        await this.assistant(conversation.id, text, []);
        return;
      }

      const parsedSchedule = meta ? null : parseScheduleRequest(content);
      if (parsedSchedule) {
        const schedule = await this.schedules.create(organizationId, userId, {
          ...parsedSchedule,
          timezone_offset_minutes: input.timezone_offset_minutes ?? 0,
        });
        await this.assistant(
          conversation.id,
          `Scheduled — I'll run “${schedule.prompt}” ${schedule.cadence === "daily" ? "every day" : schedule.cadence === "weekly" ? "every week" : schedule.cadence === "monthly" ? "every month" : "once"} at ${schedule.time_of_day}. Next run: ${schedule.next_run_at}. Each run starts a new conversation here with the result.`,
          [{ label: "Open schedules", kind: "open_schedules" }],
          { cards: [{ type: "schedule", schedule, created: true }] },
        );
        return;
      }

      if (action === "refresh_evidence" || (!meta && REFRESH_RE.test(content))) {
        await this.talentRefreshReport(organizationId, userId, conversation.id, view);
        return;
      }

      // Strict anti-spam rule: no mass pitches, no mass applications.
      if (!action && MASS_APPLY_RE.test(content)) {
        await this.assistant(
          conversation.id,
          `I don't do mass pitches or mass applications — that's a hard rule. ${FOCUS_PHILOSOPHY} I'll draft one tailored pitch per company, up to ${WEEKLY_PITCH_CAP} a week, and you approve every one. I never send anything or apply on your behalf.`,
          [
            { label: "Show this week's focus", kind: "open_focus", prompt: "Show this week's focus" },
            { label: "Draft my pitch", kind: "draft_pitch" },
          ],
        );
        return;
      }

      // Weekly focus: confirm the proposed 3 companies.
      if (action === "confirm_focus" || (!meta && FOCUS_CONFIRM_RE.test(content))) {
        const current = await this.talent.getWeeklyFocus(organizationId, userId, { generate: false, timezone_offset_minutes: input.timezone_offset_minutes });
        if (!current) {
          await this.assistant(
            conversation.id,
            "I haven't proposed this week's 3 companies yet. Say “show this week's focus” and I'll pick the 3 that fit best, research them and build a solution plan for each.",
            [{ label: "Show this week's focus", kind: "open_focus", prompt: "Show this week's focus" }],
          );
          return;
        }
        const focus = await this.talent.confirmWeeklyFocus(organizationId, userId, { timezone_offset_minutes: input.timezone_offset_minutes });
        await this.assistant(conversation.id, this.focusIntro(focus, "Locked in — these are your focus companies for the week."), this.focusActions(focus));
        return;
      }

      // Weekly focus: swap one of the 3 for another good-fit company.
      const swapMatch = !action && !meta ? FOCUS_SWAP_RE.exec(content) : null;
      if (action === "swap_focus" || swapMatch) {
        const pos = swapMatch ? Number(swapMatch[1]) : parseFocusPosition(content) ?? 1;
        const run = await this.talent.latestRun(organizationId);
        const jobId = pickJobFromText(content, run) ?? undefined;
        const focus = await this.talent.replaceFocusCompany(
          organizationId,
          userId,
          pos,
          jobId ? { sourced_job_id: jobId } : {},
          { timezone_offset_minutes: input.timezone_offset_minutes },
        );
        await this.assistant(conversation.id, this.focusIntro(focus, `Swapped focus company #${pos} — here's your updated week.`), this.focusActions(focus));
        return;
      }

      // Weekly focus: show the solution plan for one focus company (collaborative).
      if (action === "show_solution" || (!meta && FOCUS_SOLUTION_RE.test(content))) {
        const focus = await this.talent.getWeeklyFocus(organizationId, userId, { generate: false, timezone_offset_minutes: input.timezone_offset_minutes });
        if (!focus || !focus.items.length) {
          await this.assistant(
            conversation.id,
            "There's no weekly focus yet. Say “show this week's focus” and I'll propose 3 companies with cited research and a solution plan for each.",
            [{ label: "Show this week's focus", kind: "open_focus", prompt: "Show this week's focus" }],
          );
          return;
        }
        const pos = parseFocusPosition(content) ?? 1;
        const item = focus.items.find((entry) => entry.position === pos);
        if (!item) {
          await this.assistant(conversation.id, `Focus #${pos} is empty. Here's your week instead.`, this.focusActions(focus));
          return;
        }
        await this.assistant(conversation.id, this.solutionIntro(focus, item), this.solutionActions(item));
        return;
      }

      // Weekly focus: show (or propose) this week's 3 companies.
      if (action === "open_focus" || (!meta && FOCUS_SHOW_RE.test(content))) {
        const focus = await this.talent.getWeeklyFocus(organizationId, userId, { generate: true, timezone_offset_minutes: input.timezone_offset_minutes });
        if (!focus || !focus.items.length) {
          await this.assistant(
            conversation.id,
            "I need a few sourced jobs or researched companies before I can propose your weekly 3. Say “find jobs” and I'll scan, then pick the 3 that fit best and research them for you.",
            [{ label: "Find jobs", kind: "source_jobs", prompt: "Find jobs" }],
          );
          return;
        }
        await this.assistant(conversation.id, this.focusIntro(focus), this.focusActions(focus));
        return;
      }

      // Shared public opportunities matched to this talent.
      const oppResearch = !action && !meta ? OPPORTUNITY_RESEARCH_RE.exec(content) : null;
      if (action === "research_opportunity" || oppResearch) {
        await this.talentResearchOpportunity(organizationId, userId, conversation.id, oppResearch?.[1] ?? content);
        return;
      }
      if (action === "open_opportunities" || (!meta && OPPORTUNITY_LIST_RE.test(content))) {
        await this.talentListOpportunities(organizationId, userId, conversation.id);
        return;
      }

      const changes = CHANGES_RE.exec(content);
      if (changes) {
        const focusHint = /\bfocus\s*(?:compan(?:y|ies))?\s*#?\s*[1-3]\b|\bfor\s+focus\b/i.test(content);
        if (focusHint) {
          const pos = parseFocusPosition(content) ?? 1;
          const refined = await this.talent.refineFocusSolution(organizationId, userId, pos, changes[1], {
            timezone_offset_minutes: input.timezone_offset_minutes,
          });
          await this.assistant(
            conversation.id,
            `Got it — I've added that direction to focus #${pos}.\n\n${this.solutionIntro(refined.focus, refined.item)}`,
            this.solutionActions(refined.item),
          );
          return;
        }
        const latest = await this.talent.latestPitch(organizationId);
        if (!latest) {
          await this.assistant(conversation.id, "There's no pitch draft to change yet. Pick a job to research and I'll draft one first.", [
            { label: "Find jobs", kind: "source_jobs" },
          ]);
          return;
        }
        const pitch = await this.talent.requestPitchChanges(organizationId, userId, latest.id, changes[1]);
        const revised = pitch.body !== latest.body || pitch.subject !== latest.subject;
        const intro = revised
          ? "Reworked — here's the updated draft with your direction. **Not sent by Xeera** — approve it when it reads right, or reply “changes: …” again."
          : this.pitchIntro(pitch);
        await this.assistant(conversation.id, intro, revised ? [] : [{ label: "Open pitch", kind: "open_pitch" }], { cards: [this.pitchCard(pitch)] });
        return;
      }

      // Job sourcing never scans on its own: first make the candidate choose
      // between their Vaultio jobs and roles across the net, then scan only
      // the chosen source. A typed choice ("find jobs across the net") counts.
      const pendingScopeQuestion = await this.pendingJobScopeQuestion(conversation.id);
      const chosenScope: JobScope | null = input.job_scope ?? parseJobScope(content);
      // If Xeera's last message offered to run a matching/job search and the
      // person simply says "yessir" / "go ahead", treat that as a job request
      // instead of letting the model claim it can't search from chat.
      const confirmedJobOffer = !action && !input.job_scope && !pendingScopeQuestion
        && AFFIRM_RE.test(content)
        && JOB_OFFER_RE.test(await this.lastAssistantText(conversation.id));
      const reminderMentionsJobSearch = options.scheduledKind === "reminder"
        && !action && !input.job_scope && !chosenScope
        && !/\b(?:find|scan|search(?:\s+for)?|look(?:ing)?\s+for)\b[^.!?]{0,30}\b(?:jobs?|roles?|openings?|matches?)\b/i.test(content);
      if (!reminderMentionsJobSearch && (action === "source_jobs" || (!meta && JOBS_RE.test(content)) || confirmedJobOffer)) {
        if (chosenScope) {
          await this.talentSourceJobs(organizationId, userId, conversation.id, chosenScope);
        } else if (confirmedJobOffer || JUST_FIND_RE.test(content)) {
          // They already said yes to an offered search or "just find" — don't
          // make them answer another question first. Prefer the wider net when
          // it's configured; otherwise use their Vaultio jobs.
          await this.talentSourceJobs(organizationId, userId, conversation.id, this.talent.searchProviderName() ? "web" : "vaultio");
        } else {
          await this.talentAskJobScope(conversation.id);
        }
        return;
      }
      if (!meta && pendingScopeQuestion && chosenScope) {
        await this.talentSourceJobs(organizationId, userId, conversation.id, chosenScope);
        return;
      }
      // A standalone "across the net" / "all job boards" / "vaultio jobs"
      // reply goes straight to sourcing — no second source question.
      if (!meta && !action && !input.job_scope) {
        const scopeReply = parseJobScopeReply(content);
        if (scopeReply) {
          await this.talentSourceJobs(organizationId, userId, conversation.id, scopeReply);
          return;
        }
      }

      if (action === "research_job" || input.job_id || (!meta && RESEARCH_RE.test(content))) {
        const run = await this.talent.latestRun(organizationId);
        if (!input.job_id && (!action || action === "research_job")) {
          const explicitIndex = parseJobIndex(content);
          if (explicitIndex !== null) {
            const picked = run?.jobs[explicitIndex];
            if (!picked) {
              const count = run?.jobs.length ?? 0;
              await this.assistant(
                conversation.id,
                count
                  ? `I only have ${count} sourced job${count === 1 ? "" : "s"} right now — pick one below or say “research job 1”${count > 1 ? ` through “research job ${count}”` : ""}.`
                  : "There are no sourced jobs to research yet. Say “find jobs” first and I'll find some.",
                run
                  ? run.jobs.slice(0, 8).map((job, index) => ({
                      label: `Research ${index + 1}: ${job.title.slice(0, 36)}${job.company ? ` — ${job.company}` : ""}`,
                      kind: "research_job" as const,
                      job_id: job.id,
                    }))
                  : [],
              );
              return;
            }
            await this.talentResearch(organizationId, userId, conversation.id, picked.id);
            return;
          }
        }
        const jobId = input.job_id ?? pickJobFromText(content, run) ?? undefined;
        if (!jobId && run && run.jobs.length > 1 && !view.intake.selected_job_id) {
          await this.assistant(
            conversation.id,
            "Which job should I research? Pick one below, or say “research job 1”.",
            run.jobs.slice(0, 8).map((job, index) => ({
              label: `Research ${index + 1}: ${job.title.slice(0, 36)}${job.company ? ` — ${job.company}` : ""}`,
              kind: "research_job" as const,
              job_id: job.id,
            })),
            { cards: [this.jobsCard(run)] },
          );
          return;
        }
        await this.talentResearch(organizationId, userId, conversation.id, jobId);
        return;
      }

      if (action === "draft_pitch" || (!meta && PITCH_RE.test(content))) {
        await this.talentDraftPitch(organizationId, userId, conversation.id, input.research_report_id, {
          content,
          timezone_offset_minutes: input.timezone_offset_minutes,
        });
        return;
      }

      if (!meta && APPROVE_RE.test(content)) {
        const latest = await this.talent.latestPitch(organizationId);
        if (latest && latest.status !== "approved") {
          const pitch = await this.talent.approvePitch(organizationId, userId, latest.id);
          await this.assistant(conversation.id, this.pitchIntro(pitch), [{ label: "Open pitch", kind: "open_pitch" }], { cards: [this.pitchCard(pitch)] });
          return;
        }
      }

      if (action === "open_schedules" || (!meta && SCHEDULE_RE.test(content))) {
        await this.assistant(
          conversation.id,
          "Open the **Schedules** tab to create, pause or delete recurring check-ins. You can also tell me in chat, for example: “every Monday at 09:00 find new jobs” or “every day at 18:00 remind me to refresh my evidence report”.",
          [{ label: "Open schedules", kind: "open_schedules" }],
        );
        return;
      }

      if (action === "open_research") {
        const latest = await this.talent.latestResearch(organizationId);
        if (latest) {
          // The research card carries the next step; questions follow while open.
          await this.assistant(conversation.id, `Here's your latest company research for **${latest.job.title}**${latest.job.company ? ` at ${latest.job.company}` : ""}.`, [], { cards: this.researchCards(latest) });
          return;
        }
      }

      if (action === "open_pitch") {
        const latest = await this.talent.latestPitch(organizationId);
        if (latest) {
          await this.assistant(conversation.id, this.pitchIntro(latest), [{ label: "Open pitch", kind: "open_pitch" }], { cards: [this.pitchCard(latest)] });
          return;
        }
      }

      if (action === "open_profile") {
        view = await this.talent.profileView(organizationId, userId);
        await this.assistant(conversation.id, `Here's where your search stands. Step: **${view.step}**. ${view.next_question ?? ""}`.trim(), [], {
          cards: [this.intakeCard(view)],
        });
        return;
      }

      if (action === "open_computer") {
        await this.assistant(conversation.id, "The **Xeera's computer** tab shows everything I've done for you — activity, counts, and your Vaultio connection status.", [
          { label: "Open Xeera's computer", kind: "open_computer" },
        ]);
        return;
      }

      const nextish = NEXTISH_RE.test(content) || content.length < 3;
      const naturalMode = this.modelConfigured();

      let stepContext: string[] = [];
      // In natural (model) mode a free-form message gets a reply, not a wall of
      // cards and action chips. Offline/test mode keeps the deterministic hints.
      let stepActions: MessageAction[] = naturalMode ? [] : this.talentStatusActions(view);
      let stepCards: MessageCard[] = naturalMode ? [] : [this.intakeCard(view)];

      // With a real model configured, only short "ok / go ahead" replies auto-run
      // the next workflow step. Real questions or comments get a real answer
      // first. Offline/test mode keeps the simple step continuation.
      if (view.step === "verify" && (!naturalMode || nextish)) {
        await this.talentRefreshReport(organizationId, userId, conversation.id, view);
        return;
      }

      if (view.step === "jobs" && (!naturalMode || nextish)) {
        await this.talentAskJobScope(conversation.id);
        return;
      }

      if (view.step === "research") {
        if (nextish) {
          await this.talentResearch(organizationId, userId, conversation.id, input.job_id);
          return;
        }
        const run = await this.talent.latestRun(organizationId);
        stepContext = ["Their verified report is ready and sourced jobs are waiting in the job card. If they're asking which to pick or want a company researched, help them choose — don't claim you ran anything yet."];
        if (!naturalMode) {
          stepActions = run
            ? run.jobs.slice(0, 8).map((job, index) => ({
                label: `Research ${index + 1}: ${job.title.slice(0, 36)}${job.company ? ` — ${job.company}` : ""}`,
                kind: "research_job" as const,
                job_id: job.id,
              }))
            : [{ label: "Find jobs", kind: "source_jobs" }];
          stepCards = run ? [this.jobsCard(run)] : [this.intakeCard(view)];
          await this.assistant(
            conversation.id,
            "Your verified report is ready. Pick a job below and I'll research the company with cited sources and a concrete solution angle.",
            stepActions,
            run ? { cards: stepCards } : {},
          );
          return;
        }
      }

      if (view.step === "pitch" || view.step === "ready") {
        const latest = await this.talent.latestPitch(organizationId);
        if (latest) {
          if (!naturalMode || nextish) {
            await this.assistant(conversation.id, this.pitchIntro(latest), [{ label: "Open pitch", kind: "open_pitch" }], { cards: [this.pitchCard(latest)] });
            return;
          }
          stepContext = [`A pitch draft exists (status: ${latest.status}); it has not been sent by Xeera. If they want edits they can say "changes: ..." or approve it — never claim it was sent.`];
        } else if (nextish) {
          await this.talentDraftPitch(organizationId, userId, conversation.id, input.research_report_id);
          return;
        } else {
          stepContext = ["Company research is ready but no pitch draft exists yet. If they ask what's next or want the draft, say you can draft it from their Vaultio-labelled evidence and the cited research — they approve before anything is exportable, and you never send it yourself."];
          if (!naturalMode) {
            const research = await this.talent.latestResearch(organizationId);
            stepActions = [{ label: "Draft pitch", kind: "draft_pitch" }, ...(research ? [{ label: "Open research", kind: "open_research" as const }] : [])];
            stepCards = research ? this.researchCards(research) : [this.intakeCard(view)];
            await this.assistant(
              conversation.id,
              "I've researched the company — next I can draft your pitch using only your Vaultio-labelled evidence and the cited research. You'll approve it before anything is exportable, and I never send it myself.",
              stepActions,
              research ? { cards: stepCards } : {},
            );
            return;
          }
        }
      }

      // Free-form message: answer it naturally with the model. Cards/actions
      // only appear for explicit commands or completed steps, never just
      // because a message arrived while the flow was parked on a step.
      const deterministic = this.talentStatusText(view);
      const briefParts = [
        view.intake.desired_role ? `desired role: ${view.intake.desired_role}` : null,
        view.intake.locations ? `locations: ${view.intake.locations}` : null,
      ].filter(Boolean).join("; ");
      const focusContext = await this.talent.getWeeklyFocus(organizationId, userId, {
        generate: false,
        timezone_offset_minutes: input.timezone_offset_minutes,
      });
      if (focusContext && focusContext.items.length) {
        stepContext = [
          ...stepContext,
          `This week's focus (${focusContext.status}): ${focusContext.items.map((item) => `#${item.position} ${item.company ?? item.role_title} — ${item.role_title}${item.solution_plan ? ` · approach: ${item.solution_plan.proposed_approach.slice(0, 160)}${item.solution_plan.refinements?.length ? ` · talent direction: ${item.solution_plan.refinements.join(" | ").slice(0, 200)}` : ""}` : ""}${item.pitch_id ? " · pitch drafted" : ""}`).join("; ")}. Pitch drafts this week: ${focusContext.pitches_this_week}/${focusContext.pitch_cap}.`,
        ];
      }
      const sharedOpportunities = await this.talent.listOpportunities(organizationId, 5);
      const freshOpportunities = sharedOpportunities.filter((item) => item.status === "new");
      if (freshOpportunities.length) {
        stepContext = [
          ...stepContext,
          `Shared public opportunities waiting for them: ${freshOpportunities.slice(0, 3).map((item) => `${item.title}${item.company ? ` at ${item.company}` : ""}`).join("; ")}. They can say “show shared opportunities” to see them.`,
        ];
      }
      const latestRunForChat = await this.talent.latestRun(organizationId);
      const latestResearchForChat = await this.talent.latestResearch(organizationId);
      const latestPitchForChat = await this.talent.latestPitch(organizationId);
      stepContext = [
        ...stepContext,
        ...buildTalentStateContext({ run: latestRunForChat, research: latestResearchForChat, pitch: latestPitchForChat }),
        ...buildEnrichmentChatContext(latestResearchForChat, latestPitchForChat),
      ];
      const system = this.workspaceSystemPrompt("talent", [
        `Current step in the talent flow: ${view.step}. Background (not something to recite): ${deterministic}`,
        ...(briefParts ? [`Search brief: ${briefParts}.`] : []),
        ...stepContext,
        "This message is free-form, not a workflow command. Respond as Xeera with a real reaction and your honest take first — push back if their premise is weak, or just chat if they're chatting. Only steer to a workflow step when it's genuinely what they're after; never funnel every reply into the next step, and don't end every reply with a question.",
        "Make it worth replying to: give one specific observation or insight from what they said, and if you ask something make it genuinely interesting rather than a generic check-in. No 'How can I help?' or 'Anything else?' endings.",
        "What you can do in chat when asked: refresh the verified report, find matching jobs, research a company, draft or approve a pitch, or create recurring check-ins. You CAN start a job/matching search from chat — when they ask for jobs, matches or companies that fit their skills, the app runs it. Never tell them you can't search from chat or that they have to go to the Jobs tab; never claim any of those happened unless it actually did in this conversation.",
        "You can also show this week's focus companies, shared opportunities, solution plans and research. If they ask what to focus on, explain honestly why 3 well-researched companies with tailored solutions beat mass pitching. Hard rules: never draft mass pitches or mass applications; one pitch per company per week and at most 10 pitch drafts per week; Xeera never sends anything or applies on their behalf.",
        ...about,
      ]);
      const text = await this.naturalReply(conversation.id, system, deterministic);
      await this.assistant(conversation.id, text, stepActions, {
        cards: stepCards,
      });
    } catch (error) {
      await this.respondTalentFailure(organizationId, conversation.id, error);
    }
  }

  private talentStatusText(view: TalentIntakeView): string {
    switch (view.step) {
      case "intake":
        return view.next_question ?? "Tell me about the role you're looking for.";
      case "connect":
        return "Next step: connect your Vaultio talent account so I can read your verified evidence.";
      case "verify":
        return "Your Vaultio talent account is connected. Say **“refresh my report”** and I'll read your verified evidence and gaps.";
      case "jobs":
        return "Your verified report is ready. Say **“find jobs”** and I'll ask whether you want Vaultio jobs or roles across the net, then hand-pick a short list from only that source.";
      case "research":
        return "Pick one shortlisted job — I'll dig into the company, ratings, public posts, and who to pitch.";
      case "pitch":
        return "Say **“draft pitch”** and I'll combine your verified evidence with the company research. You approve the draft before export.";
      case "ready":
        return "Your pitch is approved — draft ready, not sent by Xeera. Copy or export it from the pitch card and send it yourself.";
    }
  }

  private talentStatusActions(view: TalentIntakeView): MessageAction[] {
    switch (view.step) {
      case "connect":
        return [{ label: "Connect Vaultio", kind: "connect" }];
      case "verify":
        return [{ label: "Refresh my report", kind: "refresh_evidence" }];
      case "jobs":
        return [{ label: "Find jobs", kind: "source_jobs" }];
      case "research":
        return [{ label: "Find jobs", kind: "source_jobs" }, { label: "Open research", kind: "open_research" }];
      case "pitch":
        return [{ label: "Draft pitch", kind: "draft_pitch" }, { label: "Open research", kind: "open_research" }];
      case "ready":
        return [{ label: "Open pitch", kind: "open_pitch" }];
      default:
        return [];
    }
  }

  private async talentRefreshReport(
    organizationId: string,
    userId: string,
    conversationId: string,
    view: TalentIntakeView,
  ): Promise<void> {
    const report = await this.talent.generateVerificationReport(organizationId, userId);
    const proven = report.verified_skills.filter((item) => item.status === "proven");
    const partial = report.verified_skills.filter((item) => item.status === "partial");
    const unverified = report.gaps;
    const lines = [
      "Your verified report is ready, built only from your own Vaultio evidence.",
      proven.length
        ? `**Proven (${proven.length}):** ${proven.map((item) => item.skill).join(", ")}`
        : "**Proven:** none yet — nothing is labelled proven without Vaultio Verified evidence.",
      partial.length ? `**Partial (${partial.length}):** ${partial.map((item) => item.skill).join(", ")}` : null,
      unverified.length
        ? `**Not yet verified (${unverified.length}):** ${unverified.slice(0, 8).map((item) => item.skill).join(", ")}${unverified.length > 8 ? "…" : ""}. These are gaps to verify, not proof of inability.`
        : null,
      report.verification_steps.length
        ? "The verification steps are in the report card — each one opens Vaultio directly."
        : null,
      "When you're ready, say **“find jobs”** — I'll ask whether you want Vaultio jobs or roles across the net, then hand-pick a short list from your choice.",
    ].filter(Boolean) as string[];
    const refreshed = await this.talent.profileView(organizationId, userId);
    await this.assistant(conversationId, lines.join("\n\n"), [
      { label: "Find jobs", kind: "source_jobs" },
      { label: "Refresh report", kind: "refresh_evidence" },
    ], {
      cards: [this.reportCard(report), this.intakeCard(refreshed)],
    });
  }

  /** Ask which source to scan before touching Vaultio jobs or the web. */
  private async talentAskJobScope(conversationId: string): Promise<void> {
    await this.assistant(
      conversationId,
      "On it. Where do you want me to look?\n\n**Vaultio jobs** — your matches and cached listings.\n**Across the net** — I scan the job boards and wider web and pick your top 3 fits.",
      [
        { label: "Vaultio jobs", kind: "source_jobs", job_scope: "vaultio" },
        { label: "Across the net", kind: "source_jobs", job_scope: "web" },
      ],
      { job_scope_prompt: true },
    );
  }

  private async lastAssistantText(conversationId: string): Promise<string> {
    const row = await this.db.get<{ content: string }>(
      `SELECT content FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      conversationId,
    );
    return row?.content ?? "";
  }

  private async pendingJobScopeQuestion(conversationId: string): Promise<boolean> {
    const row = await this.db.get<MessageRow>(
      `SELECT * FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      conversationId,
    );
    if (!row) return false;
    return parseJson<Record<string, unknown>>(row.metadata, {}).job_scope_prompt === true;
  }

  private async talentSourceJobs(
    organizationId: string,
    userId: string,
    conversationId: string,
    scope: JobScope,
  ): Promise<void> {
    const run = await this.talent.sourceJobs(organizationId, userId, scope);
    const vaultioTotal = run.vaultio_match_count + run.vaultio_external_count;
    const total = scope === "vaultio" ? vaultioTotal : run.web_count;
    const sourceLabel = scope === "vaultio" ? "your Vaultio jobs" : "all job boards and the wider web";
    const lines = [
      run.jobs.length
        ? scope === "web"
          ? `I scanned ${sourceLabel} (${total} listing${total === 1 ? "" : "s"} found) and hand-picked the **top ${run.jobs.length}** fit${run.jobs.length === 1 ? "" : "s"} for you.`
          : `I hand-picked **${run.jobs.length}** role${run.jobs.length === 1 ? "" : "s"} for you from ${total} candidate${total === 1 ? "" : "s"} in ${sourceLabel}.`
        : `No jobs came back from ${sourceLabel} this time.`,
      ...(scope === "vaultio"
        ? [
            `• Vaultio matches: ${run.vaultio_match_count} found`,
            `• Vaultio cached listings: ${run.vaultio_external_count} found`,
          ]
        : [
            `• Job boards & web (${run.searched_web ? "unverified leads" : "not configured"}): ${run.web_count} found`,
            run.web_message ? run.web_message : null,
          ]),
      run.jobs.length
        ? "I shortlisted a small set instead of dumping every hit. Each one has a reason it made the cut. Pick one and I'll go deep: customer/employee ratings, public social posts, and who to pitch."
        : scope === "vaultio"
          ? "Vaultio had no matches or cached listings for your brief yet. Want me to scan across the net instead?"
          : "No board or web listings came back. Check your search brief's role and location, or configure a search provider (Firecrawl works best for job boards).",
      ...run.jobs.slice(0, 5).map((job, index) => `${index + 1}. **${job.title}**${job.company ? ` — ${job.company}` : ""}${job.match_reasons?.length ? ` · ${job.match_reasons.slice(0, 2).join("; ")}` : ""}`),
    ].filter(Boolean) as string[];
    const actions: MessageAction[] = run.jobs.slice(0, 6).map((job, index) => ({
      label: `Research ${index + 1}: ${job.title.slice(0, 36)}${job.company ? ` — ${job.company}` : ""}`,
      kind: "research_job",
      job_id: job.id,
    }));
    if (!run.jobs.length) {
      actions.push(scope === "vaultio"
        ? { label: "Scan across the net", kind: "source_jobs", job_scope: "web" }
        : { label: "Try Vaultio jobs", kind: "source_jobs", job_scope: "vaultio" });
    }
    await this.assistant(conversationId, lines.join("\n\n"), actions, { cards: [this.jobsCard(run)] });
  }

  private async talentResearch(
    organizationId: string,
    userId: string,
    conversationId: string,
    jobId?: string,
  ): Promise<void> {
    const research = await this.talent.researchJob(organizationId, userId, jobId ? { sourced_job_id: jobId } : {});
    await this.postResearch(conversationId, research);
  }

  private async postResearch(conversationId: string, research: CompanyResearchReport): Promise<void> {
    const decisionMakers = research.enrichment?.decision_makers ?? [];
    const webLine = research.web_research_status === "completed"
      ? `${research.citations.filter((citation) => citation.source_kind === "web_page").length} quoted passage(s) from fetched public pages, all cited.`
      : research.web_research_status === "not_configured"
        ? "Web research isn't configured, so this is limited to the job listing."
        : "Web research was only partial — any gaps are flagged in the sources.";
    const questions = (research.candidate_questions ?? []).filter((question) => question.question?.trim());
    const painCount = research.solution_angle.customer_pain_points?.length ?? 0;
    const questionsLine = questions.length && research.candidate_questions_skipped !== true
      ? `Before I draft your pitch, I have ${questions.length} question${questions.length === 1 ? "" : "s"} about how you'd ${painCount ? "solve the customer pain points cited in the reviews and community posts" : "deliver what the listing asks for"}. Answer below and I'll use your words in the pitch — or skip straight to the draft.`
      : null;
    const text = [
      `I researched **${research.job.title}**${research.job.company ? ` at ${research.job.company}` : ""}.`,
      `The card below pulls out what the role needs and how your verified evidence lines up. ${webLine}${decisionMakers.length ? ` I also found ${decisionMakers.length} suggested ${decisionMakers.length === 1 ? "person" : "people"} to pitch.` : ""}`,
      ...(questionsLine ? [questionsLine] : []),
    ].join("\n\n");
    // Cards carry their own actions, so no duplicate action chips are stacked underneath.
    await this.assistant(conversationId, text, [], { cards: this.researchCards(research) });
  }

  private async talentResearchOpportunity(
    organizationId: string,
    userId: string,
    conversationId: string,
    ref: string,
  ): Promise<void> {
    const opportunities = await this.talent.listOpportunities(organizationId, 20);
    const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(ref)?.[1] ?? null;
    const indexMatch = /\b(?:opportunity\s*)?#?\s*(\d{1,2})\b/i.exec(ref.replace(uuid ?? "", ""));
    let target: TalentOpportunityView | undefined;
    if (uuid) target = opportunities.find((item) => item.opportunity_id === uuid);
    else if (indexMatch) target = opportunities[Number(indexMatch[1]) - 1];
    if (!target) {
      await this.assistant(
        conversationId,
        "I couldn't find that shared opportunity. Say “shared opportunities” to see what's waiting for you — each one is matched to your own brief and evidence.",
        [{ label: "Shared opportunities", kind: "open_opportunities", prompt: "Show my shared opportunities" }],
      );
      return;
    }
    const research = await this.talent.researchOpportunity(organizationId, userId, target.opportunity_id);
    await this.postResearch(conversationId, research);
  }

  private async talentListOpportunities(organizationId: string, userId: string, conversationId: string): Promise<void> {
    const opportunities = await this.talent.listOpportunities(organizationId, 10);
    if (!opportunities.length) {
      await this.assistant(
        conversationId,
        "No shared opportunities are waiting right now. When Xeera spots a public job that fits your brief and proven skills, it lands here and in your morning brief. You can also say “find jobs” to scan yourself.",
        [{ label: "Find jobs", kind: "source_jobs", prompt: "Find jobs" }],
      );
      return;
    }
    const lines = [
      "Here are public opportunities matched to your own brief and evidence. Only the listing details are shared — never anyone else's identity, evidence, pitch or conversation.",
      ...opportunities.slice(0, 8).map((item, index) => {
        const where = [item.company, item.location].filter(Boolean).join(" · ");
        return `${index + 1}. **${item.title}**${where ? ` — ${where}` : ""}${item.match_reasons.length ? ` · ${item.match_reasons.slice(0, 2).join("; ")}` : ""}${item.status === "researched" ? " · researched" : ""}`;
      }),
      "Say “research opportunity 1” (or tap below) and I'll dig into the company with cited sources.",
    ];
    const actions: MessageAction[] = opportunities.slice(0, 4).map((item, index) => ({
      label: `Research ${index + 1}: ${item.title.slice(0, 30)}${item.company ? ` — ${item.company.slice(0, 18)}` : ""}`,
      kind: "research_opportunity",
      prompt: `Research opportunity ${item.opportunity_id}`,
    }));
    await this.assistant(conversationId, lines.join("\n\n"), actions);
  }

  private focusIntro(focus: WeeklyFocusView, lead?: string): string {
    const statusLine = focus.status === "confirmed"
      ? "Status: locked in."
      : "Status: proposed — confirm these 3 to lock in the week.";
    const lines = [
      lead ?? `This week's focus (${focus.week_start} → ${focus.week_end})`,
      statusLine,
      ...focus.items.map((item) => {
        const company = item.company ? `**${item.company}**` : `**${item.role_title}**`;
        const role = item.company ? ` — ${item.role_title}` : "";
        const where = item.location ? ` · ${item.location}` : "";
        const plan = item.solution_plan ? " · solution plan ready" : " · research pending";
        const pitch = item.pitch_id ? ` · pitch ${item.pitch_status ?? "draft"}` : "";
        return `${item.position}. ${company}${role}${where}${plan}${pitch}`;
      }),
      focus.message,
      `Pitch drafts this week: ${focus.pitches_this_week} of ${focus.pitch_cap}.`,
    ];
    return lines.join("\n\n");
  }

  private focusActions(focus: WeeklyFocusView): MessageAction[] {
    const actions: MessageAction[] = [];
    if (focus.status === "proposed") {
      actions.push({ label: "Confirm these 3", kind: "confirm_focus", prompt: "Confirm this week's 3 companies" });
    }
    for (const item of focus.items.slice(0, 3)) {
      actions.push({ label: `Solution #${item.position}`, kind: "show_solution", prompt: `Show solution for focus ${item.position}` });
    }
    const next = focus.items.find((item) => !item.pitch_id);
    if (next) {
      actions.push({ label: `Draft pitch #${next.position}`, kind: "draft_pitch", prompt: `Draft pitch for focus ${next.position}` });
    }
    return actions.slice(0, 6);
  }

  private solutionIntro(focus: WeeklyFocusView, item: WeeklyFocusItemView): string {
    const plan = item.solution_plan;
    const title = `**Focus #${item.position} — ${item.company ?? item.role_title}${item.company ? ` · ${item.role_title}` : ""}**`;
    if (!plan) {
      return `${title}\n\nI haven't finished the research and solution plan for this company yet. Give it a moment, or say “show this week's focus” to refresh.`;
    }
    const lines: string[] = [title];
    if (plan.company_need.length) {
      lines.push(`**What the listing asks for**\n${plan.company_need.slice(0, 4).map((need) => `• ${need.text} — “${need.quote}”${need.citation_url ? ` (source: ${need.citation_url})` : ""}`).join("\n")}`);
    }
    lines.push(`**Proposed approach**\n${plan.proposed_approach}`);
    if (plan.evidence_to_lead.length) {
      lines.push(`**Lead with your evidence**\n${plan.evidence_to_lead.map((entry) => `• ${entry.skill} — ${entry.status}. ${entry.note}`).join("\n")}`);
    }
    lines.push(`**Outreach angle**\n${plan.outreach_angle}`);
    if (plan.refinements?.length) {
      lines.push(`**Your direction so far**\n${plan.refinements.map((note) => `• ${note}`).join("\n")}`);
    }
    if (plan.cautions.length) {
      lines.push(`**Caveats**\n${plan.cautions.slice(0, 4).map((note) => `• ${note}`).join("\n")}`);
    }
    lines.push(`Let's shape it together: reply “changes for focus ${item.position}: …” with how you want to lead, and when it feels right say “draft pitch for focus ${item.position}”. Xeera drafts one tailored pitch for this company — you approve it and send it yourself.`);
    return lines.join("\n\n");
  }

  private solutionActions(item: WeeklyFocusItemView): MessageAction[] {
    return [
      { label: "Draft pitch for this company", kind: "draft_pitch", prompt: `Draft pitch for focus ${item.position}` },
      { label: "Show this week's focus", kind: "open_focus", prompt: "Show this week's focus" },
    ];
  }

  private async talentDraftPitch(
    organizationId: string,
    userId: string,
    conversationId: string,
    researchReportId?: string,
    options: { content?: string; timezone_offset_minutes?: number } = {},
  ): Promise<void> {
    let targetResearchId = researchReportId;
    const content = options.content ?? "";
    if (!targetResearchId) {
      const focus = await this.talent.getWeeklyFocus(organizationId, userId, {
        generate: false,
        timezone_offset_minutes: options.timezone_offset_minutes,
      });
      const items = focus?.items ?? [];
      const pos = parseFocusPosition(content);
      const targetText = explicitPitchTarget(content);
      let item: WeeklyFocusItemView | undefined;

      if (pos) {
        item = items.find((entry) => entry.position === pos);
        if (!item) {
          await this.assistant(
            conversationId,
            items.length
              ? `I don't have a focus company #${pos} this week. Your focus list is: ${items.map((entry) => `#${entry.position} ${entry.company ?? entry.role_title}`).join(", ")}.`
              : "There's no weekly focus list yet, so there's no focus company #" + pos + " to draft for. Say “show this week's focus” or name the company.",
            [],
          );
          return;
        }
      }
      if (!item && targetText) {
        item = items.find((entry) => {
          const company = entry.company?.trim().toLowerCase() ?? "";
          const role = entry.role_title.trim().toLowerCase();
          return (company && (targetText.includes(company) || company.includes(targetText)))
            || role.includes(targetText);
        });
      }
      if (!item && !pos && !targetText) {
        // Generic "draft my pitch": use the first focus company without a pitch.
        item = items.find((entry) => !entry.pitch_id) ?? items[0];
      }
      if (item) {
        if (item.research_report_id) {
          targetResearchId = item.research_report_id;
        } else if (item.opportunity_id) {
          const report = await this.talent.researchOpportunity(organizationId, userId, item.opportunity_id);
          targetResearchId = report.id;
        } else if (item.sourced_job_id) {
          const report = await this.talent.researchJob(organizationId, userId, { sourced_job_id: item.sourced_job_id });
          targetResearchId = report.id;
        } else {
          await this.assistant(
            conversationId,
            `I don't have a sourced job or research report for **${item.company ?? item.role_title}** yet. Say “show this week's focus” to see what's ready, or find jobs first.`,
            [],
          );
          return;
        }
      } else if (targetText) {
        // Explicit company/role that isn't in focus: only draft if we already
        // researched that exact company; never silently substitute another one.
        const researchList = await this.talent.listResearch(organizationId);
        const matched = researchList.find((report) => {
          const company = report.job.company?.trim().toLowerCase() ?? "";
          const title = report.job.title.trim().toLowerCase();
          if (company && (targetText.includes(company) || company.includes(targetText))) return true;
          const tokens = targetText.split(/\s+/).filter((token) => token.length >= 4);
          return tokens.some((token) => title.includes(token) || company.includes(token));
        });
        if (matched) {
          targetResearchId = matched.id;
        } else {
          await this.assistant(
            conversationId,
            items.length
              ? `I couldn't match that to a company I've researched. This week's focus is: ${items.map((entry) => `#${entry.position} ${entry.company ?? entry.role_title}`).join(", ")}. Say “draft pitch for focus N” — or research the company you mean first.`
              : "I couldn't match that to a company I've researched yet. Research the company first, then I'll draft the pitch from its cited research.",
            [],
          );
          return;
        }
      }
    }
    const pitch = await this.talent.draftPitch(organizationId, userId, {
      ...(targetResearchId ? { research_report_id: targetResearchId } : {}),
      ...(options.timezone_offset_minutes !== undefined ? { timezone_offset_minutes: options.timezone_offset_minutes } : {}),
    });
    const warning = pitch.focus_warning ? `${pitch.focus_warning}\n\n` : "";
    // The pitch card carries every action (approve, edit, rework, copy/export),
    // so no duplicate chips are stacked underneath it.
    await this.assistant(conversationId, `${warning}${this.pitchIntro(pitch)}`, [], {
      cards: [this.pitchCard(pitch)],
    });
  }

  private pitchIntro(pitch: PitchDraft): string {
    const recipientNote = pitch.recipient_drafts?.length
      ? ` I also found ${pitch.recipient_drafts.length} suggested public contact${pitch.recipient_drafts.length === 1 ? "" : "s"} and drafted personalised versions — expand "Suggested contacts & personalised drafts" in the card.`
      : "";
    if (pitch.status === "approved") {
      return "Approved — **draft ready, not sent by Xeera**. Use the pitch card to copy it, download it, or open it in your own mail app. Xeera has no mailbox access and did not send anything.";
    }
    if (pitch.status === "changes_requested") {
      return `I've noted your requested changes: “${pitch.feedback ?? ""}”. The draft below is still **not sent by Xeera**. Approve it when it looks right, or reply “changes: …” with more edits.`;
    }
    return `Your pitch draft is ready — **draft ready, not sent by Xeera**. It's built only from your Vaultio-labelled evidence and the cited research.${recipientNote} Review it below, then approve it to copy or export — or reply “changes: …” and I'll rework it.`;
  }

  private async respondTalentFailure(organizationId: string, conversationId: string, error: unknown): Promise<void> {
    // A model outage must bubble to postMessage, which removes the unanswered
    // user message and returns a retryable 503 instead of a fake assistant turn.
    if (error instanceof ModelUnavailableError) throw error;
    const integration = await this.integrations.get(organizationId);
    const connectionCodes = ["integration_missing", "integration_revoked", "reauthorization_required", "missing_scope", "talent_account_required", "invalid_credentials"];
    if (error instanceof TalentError) {
      if (connectionCodes.includes(error.code)) {
        await this.assistant(conversationId, error.message, [{ label: "Reconnect Vaultio", kind: "connect" }], {
          cards: [this.connectCard("talent", integration)],
        });
        return;
      }
      await this.assistant(conversationId, error.message, [], {
        cards: [{ type: "notice", tone: error.status >= 500 ? "error" : "warning", title: "That didn't work", detail: error.message }],
      });
      return;
    }
    if (error instanceof IntegrationError) {
      await this.assistant(conversationId, error.message, [{ label: "Reconnect Vaultio", kind: "connect" }], {
        cards: [this.connectCard("talent", integration)],
      });
      return;
    }
    if (error instanceof VaultioApiError) {
      const message = error.status === 401
        ? "Vaultio rejected the connected key. Reconnect Vaultio to continue."
        : error.status === 403
          ? "The connected Vaultio key is missing a scope this needs. Reconnect with profile, evidence and jobs read access."
          : error.isTransient
            ? "Vaultio did not respond just now. Nothing was changed — try again in a moment."
            : `Vaultio couldn't complete that: ${error.message}`;
      await this.assistant(conversationId, message, [{ label: "Reconnect Vaultio", kind: "connect" }], {
        cards: [this.connectCard("talent", integration)],
      });
      return;
    }
    console.error("[xeera] talent chat failure", error);
    const message = "I couldn't finish that just now. Nothing was changed — try again in a moment.";
    await this.assistant(conversationId, message, [], {
      cards: [{ type: "notice", tone: "error", title: "Something went wrong", detail: message }],
    });
  }

  // =========================================================================
  // Conversational onboarding handoff
  // =========================================================================

  /**
   * First assistant turn after a visitor connected Vaultio during discovery
   * onboarding: their Xeera workspace was provisioned from the OAuth grant and
   * the discovery conversation was imported. Point them at the next step
   * without running any tool, mission or side effect automatically.
   */
  async onboardingHandoff(organizationId: string, userId: string, conversationId: string): Promise<void> {
    const accountType: AccountType = await this.integrations.workspaceAccountType(organizationId);
    if (accountType === "talent") {
      const view = await this.talent.profileView(organizationId, userId);
      if (view.next_field) {
        await this.assistant(
          conversationId,
          `Vaultio is connected - I can now read your verified evidence. Let's finish your search brief so I know what to look for.\n\n${view.next_question}`,
          [],
          { cards: [this.intakeCard(view)] },
        );
        return;
      }
      await this.assistant(
        conversationId,
        "Vaultio is connected - I can now read your verified evidence. Say \"refresh my report\" to see your proven skills and gaps, or \"find jobs\" to pick whether to scan Vaultio jobs or roles across the net.",
        [
          { label: "Refresh my report", kind: "refresh_evidence", prompt: "Refresh my report" },
          { label: "Find jobs", kind: "source_jobs", prompt: "Find jobs" },
        ],
      );
      return;
    }
    await this.assistant(
      conversationId,
      "Vaultio is connected - I can now read your roles, applicants and verified evidence. Pick a role to screen and I'll build an evidence-labelled report. I never reject or hire anyone, and invitations only happen after your approval and candidate consent.",
      [{ label: "Choose a role to screen", kind: "screen_role", prompt: "Screen the applicants" }],
    );
  }

  // =========================================================================
  // Shared message helpers
  // =========================================================================
  private async assistant(conversationId: string, content: string, actions: MessageAction[], extra: Record<string, unknown> = {}): Promise<void> {
    const timestamp = nowIso();
    await this.db.transaction(async () => {
      await this.db.run(
        `INSERT INTO messages (id, conversation_id, role, content, metadata, created_at) VALUES (?, ?, 'assistant', ?, ?, ?)`,
        newId(),
        conversationId,
        content,
        JSON.stringify({ ...extra, actions }),
        timestamp,
      );
      await this.db.run(`UPDATE conversations SET updated_at = ? WHERE id = ?`, timestamp, conversationId);
    });
  }

  private async requireConversationRow(organizationId: string, userId: string, conversationId: string): Promise<ConversationRow> {
    const row = await this.db.get<ConversationRow>(
      `SELECT * FROM conversations WHERE id = ? AND organization_id = ? AND user_id = ?`,
      conversationId,
      organizationId,
      userId,
    );
    if (!row) throw new ChatError("not_found", "Conversation not found.", 404);
    return row;
  }

  private conversationSummary(row: ConversationRow): ConversationSummary {
    return {
      id: row.id,
      title: row.title,
      created_at: row.created_at,
      updated_at: row.updated_at,
      last_message: previewText(row.last_message),
    };
  }
}
