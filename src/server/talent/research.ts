import type {
  CandidateQuestion,
  Citation,
  CompanyResearchReport,
  CustomerPainPoint,
  ResearchClaim,
  ResearchSection,
  ResearchSource,
  SearchResult,
  SolutionAngle,
  SourcedJob,
  TalentVerificationReport,
} from "../../shared/domain";
import type { XeeraConfig } from "../config";
import { newId, nowIso } from "../crypto";
import { enrichCompanyResearch, pageFetchFallbacks } from "../research/enrichment";
import { fetchPage, SearchProviderError, type SearchProvider } from "../research/provider";

const REFERENCE_STOP_WORDS = new Set([
  "the", "and", "for", "with", "our", "this", "that", "role", "job", "company", "team", "you", "your", "are", "will", "from", "have", "has", "was", "were", "into", "about", "over", "more", "than", "they", "their", "them", "who", "what", "when", "where", "which", "while", "with", "within", "across", "using", "use", "join", "looking", "work", "working", "years", "experience", "senior", "junior", "lead", "staff",
]);

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/**
 * Scraped job-board search pages, cookie banners and filter sidebars are full
 * of navigation chrome ("Job Title, Company or Keyword", "No Results Found",
 * "Fully RemoteHybridOn Site", concatenated category lists). Quoting that as
 * evidence makes a research card look broken, so drop it everywhere.
 */
export function isPageNoise(text: string): boolean {
  const clean = normalizeText(text);
  if (!clean) return true;
  if (/\bjob title,?\s*company or keyword\b|\bno results? found\b|\bfull(?:y)? remote\s*hybrid\s*on[- ]?site\b/i.test(clean)) return true;
  if (/\b(?:post a job|upload your (?:resume|cv)|(?:create|set) (?:a )?job alert|browse jobs|find jobs|search jobs)\b/i.test(clean)) return true;
  if (/\b(?:cookie|cookies|privacy policy|terms of service|all rights reserved|subscribe to)\b/i.test(clean)) return true;
  // Unbroken or camel-cased category soup from scraped filter lists.
  if (/[A-Za-z]{28,}/.test(clean)) return true;
  if (/(?:[a-z][A-Z]){10,}/.test(clean)) return true;
  if (/(?:\(\d{2,}\)){3,}/.test(clean)) return true;
  if (clean.length > 120 && (clean.match(/\(/g)?.length ?? 0) >= 4 && (clean.match(/\d/g)?.length ?? 0) >= 10) return true;
  return false;
}

/** Buttons, headings and apply chrome that job boards glue into the listing text. */
const LISTING_CHROME_RE =
  /^(?:apply (?:for this job|now|today|here|now)|easy apply|save (?:this )?job|share(?: this job)?|back to (?:jobs|search|all jobs)|report (?:this )?(?:job|listing)|job details|view (?:all )?jobs|similar jobs|related jobs|show more|read more|see more|learn more|next|previous|submit|send application|autofill with resume|powered by [a-z]+|apply with [a-z]+)$/i;

const SECTION_HEADING_RE =
  /^(?:about (?:us|the role|the team|the company|the job|the position|this role|this job)|who we are|what we do|the role|your role|the opportunity|overview|responsibilities|what you(?:'|’)?ll do|what you will do|what you(?:'|’)?ll be doing|requirements|qualifications|what we(?:'|’)?re looking for|what we are looking for|who you are|what you bring|must[- ]have(?:s)?|nice to have|bonus points|benefits|perks|why join(?: us)?|how to apply|compensation|salary range|equal opportunity(?: employer)?(?: statement)?|our stack|tech stack|role description|job description|the team|our team|about you)\s*:?$/i;

/** Job boards often glue section headings onto the same line ("Apply for this job About Us Every product…"). */
const GLUED_HEADING_RE =
  /\s+(Apply (?:for this job|now|today)|Easy Apply|About (?:Us|the role|the team|the company|the position|this role)|Who we are|What we do|The role|Your role|Responsibilities|What you(?:'|’)?ll do|What you will do|Requirements|Qualifications|What we(?:'|’)?re looking for|Who you are|What you bring|Must[- ]have|Nice to have|Bonus points|Benefits|Perks|Why join(?: us)?|How to apply|Our (?:stack|tech stack|mission)|Equal Opportunity(?: Employer)?(?: Statement)?)\b[:\s]*/gi;

/** A role header line such as "Senior Engineer San Francisco, CA Engineering / Full-time / Hybrid". */
function isListingMetaLine(line: string): boolean {
  if (line.length > 200 || /[.!?]$/.test(line)) return false;
  const hasEmployment = /\b(?:full[- ]time|part[- ]time|contract(?:or)?|internship|intern|hybrid|on[- ]?site|remote)\b/i.test(line);
  const hasRoleWord = /\b(?:engineering|design|product|sales|marketing|operations|finance|data|full[- ]stack|back[- ]end|front[- ]end|software|engineer|developer|manager|analyst|science|research)\b/i.test(line);
  return hasEmployment && hasRoleWord;
}

/**
 * Break a job listing into clean, readable units (sentences / bullet lines).
 * Preserves line structure from fetched pages instead of flattening everything
 * into one blob, drops apply chrome and headings, and splits glued headings.
 */
export function listingUnits(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const lines = (raw ?? "").replace(/\r\n?/g, "\n").split("\n");
  for (const rawLine of lines) {
    const spaced = rawLine.replace(/[ \t\u00a0]+/g, " ").trim();
    if (!spaced) continue;
    const withBreaks = spaced.replace(GLUED_HEADING_RE, "\n$1\n");
    for (const piece of withBreaks.split("\n")) {
      const line = piece.replace(/^[\s•·▪◦‣*–—-]+/, "").replace(/\s+/g, " ").trim();
      if (!line || line === "•") continue;
      if (LISTING_CHROME_RE.test(line) || SECTION_HEADING_RE.test(line) || isListingMetaLine(line) || isPageNoise(line)) continue;
      for (const sentence of line.split(/(?<=[.!?])\s+/)) {
        const clean = sentence.replace(/^[\s•·▪◦‣*–—-]+/, "").replace(/\s+/g, " ").trim();
        if (clean.length < 20 || clean.length > 600) continue;
        if (LISTING_CHROME_RE.test(clean) || SECTION_HEADING_RE.test(clean) || isPageNoise(clean)) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
      }
    }
  }
  return out;
}

const REQUIREMENT_CUE_RE =
  /\b(?:experience (?:with|in|building|designing|leading|shipping)|proficien(?:t|cy) (?:with|in)|strong (?:experience|background|knowledge|skills?|fundamentals)|expertise (?:with|in)|knowledge of|familiar(?:ity)? with|you(?:'|’)?ll (?:build|design|develop|own|lead|work|ship|create|partner)|you will (?:build|design|develop|own|lead|work|ship|create|partner)|responsib(?:le|ilities) for|must[- ]have|required|requirements|hands[- ]on experience|working with|build(?:ing)? (?:and|&) (?:ship|maintain|scale)|design(?:ing)? (?:and|&) (?:build|ship|implement)|develop(?:ing)? (?:and|&)|proven|track record|ability to|deep (?:knowledge|understanding) of)\b/i;

/** Sentences that describe the company's mission/culture rather than what the role needs. */
const ABOUT_FLUFF_RE =
  /\b(?:our mission|we believe|founded in|headquartered|world'?s|every physical product|customers (?:trust|love|rely)|leading (?:provider|platform)|is a (?:platform|marketplace|company) (?:that|for|built)|equal opportunity|we are an equal)\b/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whole-word mention check so "Git" does not match "digital". */
export function mentionsSkill(text: string, skill: string): boolean {
  const clean = skill.trim();
  if (!clean) return false;
  return new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(clean)}(?![A-Za-z0-9])`, "i").test(text);
}

function scoreRequirementUnit(unit: string, skills: string[]): number {
  let score = 0;
  for (const skill of skills) if (mentionsSkill(unit, skill)) score += 2;
  if (REQUIREMENT_CUE_RE.test(unit)) score += 2;
  if (ABOUT_FLUFF_RE.test(unit)) score -= 3;
  const words = unit.split(/\s+/).length;
  if (words > 55) score -= 2;
  if (words < 6) score -= 1;
  return score;
}

/** Keep only readable listing lines/sentences, one per line; drops scraped navigation soup. */
function cleanListingText(raw: string): string {
  return listingUnits(raw).join("\n").trim();
}

function clipText(value: string, max: number): string {
  const clean = normalizeText(value);
  return clean.length <= max ? clean : `${clean.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function tokensOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9+#]+/)
    .filter((token) => token.length >= 3 && !REFERENCE_STOP_WORDS.has(token));
}

function isBoilerplateSentence(sentence: string): boolean {
  return /\b(javascript|enable cookies)\b/i.test(sentence) || isPageNoise(sentence);
}

type ResearchCategory = "overview" | "role" | "reviews" | "social" | "news";

interface ResearchQuery {
  query: string;
  category: ResearchCategory;
}

const REVIEW_HOSTS = [
  "glassdoor.", "indeed.", "trustpilot.", "g2.com", "capterra.", "ambitionbox.", "levels.fyi",
  "comparably.", "yelp.", "producthunt.com", "saasworthy.", "getapp.",
];
const SOCIAL_HOSTS = [
  "linkedin.com", "x.com", "twitter.com", "reddit.com", "news.ycombinator.com", "youtube.com",
  "medium.com", "quora.com", "instagram.com", "threads.net", "mastodon.", "bsky.app",
];

function hostMatches(url: string, hosts: string[]): boolean {
  let host = url.toLowerCase();
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return hosts.some((entry) =>
    entry.endsWith(".") ? host.includes(entry) : host === entry || host.endsWith(`.${entry}`),
  );
}

function categoryForResult(url: string, fallback: ResearchCategory): ResearchCategory {
  if (hostMatches(url, REVIEW_HOSTS)) return "reviews";
  if (hostMatches(url, SOCIAL_HOSTS)) return "social";
  return fallback;
}

function researchQueries(company: string | null, roleTitle: string): ResearchQuery[] {
  if (!company) {
    return [
      { query: `${roleTitle} company overview`, category: "overview" },
      { query: `${roleTitle} employee reviews`, category: "reviews" },
      { query: `${roleTitle} customer reviews`, category: "reviews" },
    ];
  }
  return [
    { query: `${company} company overview`, category: "overview" },
    { query: `${company} ${roleTitle} role`, category: "role" },
    { query: `${company} employee reviews site:glassdoor.com OR site:indeed.com OR site:ambitionbox.com`, category: "reviews" },
    { query: `${company} customer reviews site:trustpilot.com OR site:g2.com OR site:capterra.com`, category: "reviews" },
    { query: `${company} employees site:linkedin.com/company OR site:linkedin.com/posts`, category: "social" },
    { query: `${company} site:x.com OR site:twitter.com OR site:reddit.com OR site:news.ycombinator.com`, category: "social" },
    { query: `${company} news funding hiring`, category: "news" },
  ];
}

/** Spread the page-fetch budget across query categories so reviews/social pages aren't starved. */
function selectPagesToFetch<T extends { category: ResearchCategory }>(collected: T[], maxFetch: number): T[] {
  const order: ResearchCategory[] = ["reviews", "social", "overview", "news", "role"];
  const buckets = new Map<ResearchCategory, T[]>();
  for (const category of order) buckets.set(category, []);
  for (const item of collected) buckets.get(item.category)?.push(item);
  const picked: T[] = [];
  let added = true;
  while (picked.length < maxFetch && added) {
    added = false;
    for (const category of order) {
      const bucket = buckets.get(category)!;
      const next = bucket.shift();
      if (next) {
        picked.push(next);
        added = true;
        if (picked.length >= maxFetch) break;
      }
    }
  }
  return picked;
}

function topicKeywords(category: ResearchCategory): string[] {
  if (category === "reviews") {
    return ["review", "reviews", "rating", "rated", "employees", "customers", "culture", "interview", "CEO", "recommend", "pros", "cons", "worth", "experience"];
  }
  if (category === "social") {
    return ["post", "posts", "team", "hiring", "employees", "customers", "community", "launch", "update", "culture", "posted"];
  }
  return [];
}

/** Pick verbatim sentences from fetched page text that mention the company/role/skills. */
export function pickQuotes(
  pageText: string,
  context: { company: string | null; roleTitle: string; skills: string[]; topics?: string[] },
  maxQuotes = 3,
): string[] {
  const sentences = pageText
    .split(/\n+|(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 40 && part.length <= 420 && !isPageNoise(part) && !isBoilerplateSentence(part));
  const keywords = new Set<string>([
    ...tokensOf(context.company ?? ""),
    ...tokensOf(context.roleTitle),
    ...context.skills.flatMap((skill) => tokensOf(skill)),
    ...(context.topics ?? []).flatMap((topic) => tokensOf(topic)),
  ]);
  const scored = sentences.map((sentence, index) => {
    const lower = sentence.toLowerCase();
    let score = 0;
    for (const keyword of keywords) if (lower.includes(keyword)) score += 1;
    return { sentence, index, score };
  });
  const matched = scored.filter((item) => item.score > 0).sort((a, b) => b.score - a.score || a.index - b.index);
  // Never fall back to arbitrary sentences: an unrelated page must not become a citation.
  const chosen = matched.slice(0, maxQuotes);
  const out: string[] = [];
  for (const item of chosen) {
    const quote = item.sentence;
    // Only keep quotes that are verbatim substrings of the fetched page text.
    if (!pageText.includes(quote)) continue;
    if (out.some((existing) => existing === quote)) continue;
    out.push(quote);
  }
  return out;
}

function budgetText(budget: unknown): string | null {
  if (budget === null || budget === undefined) return null;
  if (typeof budget === "string") return budget.trim() || null;
  if (typeof budget === "number") return String(budget);
  if (typeof budget === "object") {
    const record = budget as Record<string, unknown>;
    const parts = ["min", "max", "amount", "currency", "type"]
      .filter((key) => record[key] !== undefined && record[key] !== null && record[key] !== "")
      .map((key) => `${key}: ${String(record[key])}`);
    if (parts.length) return parts.join(", ");
    try {
      return JSON.stringify(budget).slice(0, 200);
    } catch {
      return null;
    }
  }
  return null;
}

export { budgetText };

// ---------------------------------------------------------------------------
// Real customer experience: cited pain points + candidate solution questions
// ---------------------------------------------------------------------------

const CUSTOMER_REVIEW_HOSTS = [
  "trustpilot.", "g2.com", "capterra.", "yelp.", "producthunt.com", "saasworthy.", "getapp.",
];
const COMMUNITY_HOSTS = [
  "reddit.com", "news.ycombinator.com", "x.com", "twitter.com", "quora.com", "linkedin.com",
  "medium.com", "youtube.com", "threads.net", "mastodon.", "bsky.app",
];
const EMPLOYEE_REVIEW_HOSTS = ["glassdoor.", "indeed.", "ambitionbox.", "levels.fyi", "comparably."];

/** Sentences that read like a complaint or unmet need from a real customer/community post. */
const PAIN_CUE_RE =
  /\b(?:wish(?:es|ed)?|frustrat\w*|annoy\w*|pain(?:ful| point)?|struggl\w*|too (?:slow|hard|expensive|complex|complicated|many|long)|hard to|difficult to|complain\w*|complaint\w*|problem\w*|issue\w*|bug(?:s|gy)?|broken|crash(?:es|ed|ing)?|missing|lack(?:s|ing)?|confus\w*|cumbersome|clunky|unreliable|outage\w*|slow(?:er|ly)?|delay\w*|tedious|manual(?:ly)?|can'?t|cannot|doesn'?t|don'?t|won'?t|not able to|no way to|overpriced|expensive|poor (?:support|service|experience|quality)|bad support|lost|duplicate\w*|error\w*)\b/i;

const CUSTOMER_CONTEXT_RE =
  /\b(?:customer|client|user|patient|clinic|practice|product|platform|software|app|tool|feature|integration|onboard\w*|support|billing|pricing|dashboard|workflow|report\w*|booking|schedul\w*|checkout|payment\w*)\b/i;

function painSourceForUrl(url: string): CustomerPainPoint["source"] | null {
  if (hostMatches(url, CUSTOMER_REVIEW_HOSTS)) return "customer_review";
  if (hostMatches(url, COMMUNITY_HOSTS) || hostMatches(url, EMPLOYEE_REVIEW_HOSTS)) return "community";
  return null;
}

/**
 * Pull verbatim complaint/pain sentences from a fetched review or community
 * page. Only real sentences on customer-review hosts, community posts or
 * (with explicit customer/product context) employee-review pages qualify, and
 * every returned quote is an exact substring of the fetched page.
 */
export function extractCustomerPainQuotes(
  pageText: string,
  context: { company: string | null; roleTitle: string; skills: string[]; url: string; pageTitle?: string | null },
  maxQuotes = 2,
): Array<{ quote: string; source: CustomerPainPoint["source"] }> {
  const source = painSourceForUrl(context.url);
  if (!source) return [];
  const employeeOnly = hostMatches(context.url, EMPLOYEE_REVIEW_HOSTS);
  const companyTokens = tokensOf(context.company ?? "").filter((token) => token.length >= 3);
  // Page-level company relevance: a review/community page about some other
  // company must never yield pain points attributed to this company.
  const pageLower = `${context.pageTitle ?? ""} ${pageText} ${context.url}`.toLowerCase();
  if (companyTokens.length && !companyTokens.some((token) => pageLower.includes(token))) return [];
  const contextTokens = new Set([
    ...companyTokens,
    ...tokensOf(context.roleTitle),
    ...context.skills.flatMap((skill) => tokensOf(skill)),
  ]);
  const sentences = pageText
    .split(/\n+|(?<=[.!?])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 40 && part.length <= 360 && !isPageNoise(part) && !isBoilerplateSentence(part));
  const scored: Array<{ quote: string; score: number; index: number }> = [];
  sentences.forEach((sentence, index) => {
    if (!pageText.includes(sentence)) return;
    if (!PAIN_CUE_RE.test(sentence)) return;
    const customerContext = CUSTOMER_CONTEXT_RE.test(sentence);
    const firstPersonOrCustomer = /\b(?:i|we|our|my|us|me|customer|client|user|patient|clinic|practice)\b/i.test(sentence);
    if (!customerContext && !firstPersonOrCustomer) return;
    // Employee-review pages only count when the complaint is explicitly about customers/the product.
    if (employeeOnly && !customerContext) return;
    const lower = sentence.toLowerCase();
    let score = 0;
    if (customerContext) score += 2;
    if ([...contextTokens].some((token) => lower.includes(token))) score += 2;
    if (/\b(?:customer|client|user|patient)s?\b/i.test(sentence)) score += 1;
    if (/\b(?:wish|frustrat\w*|complain\w*|struggl\w*|pain(?:ful| point)?|annoy\w*|hard to|difficult to|too (?:slow|hard|expensive|complex)|broken|crash\w*|missing|lack\w*|cumbersome|clunky|unreliable|bug(?:s|gy)?|issue\w*|problem\w*)\b/i.test(sentence)) score += 1;
    if (score < 2) return;
    scored.push({ quote: sentence, score, index });
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.slice(0, maxQuotes).map((item) => ({ quote: item.quote, source }));
}

/**
 * Build 1–3 deterministic questions that ask the candidate how they would
 * solve the company's cited problems (customer pain points first, then
 * listing requirements). No company facts are invented: questions only quote
 * citations already present in the research report.
 */
export function buildCandidateQuestions(input: {
  job: { title: string; company: string | null };
  painPoints: CustomerPainPoint[];
  jobNeeds: SolutionAngle["job_needs"];
}): CandidateQuestion[] {
  const roleTitle = input.job.title.trim() || "this role";
  const company = input.job.company?.trim() || null;
  const companyLabel = company ? ` at ${company}` : "";
  const questions: CandidateQuestion[] = [];
  const seen = new Set<string>();
  for (const pain of input.painPoints.slice(0, 2)) {
    const quote = clipText(pain.quote, 150);
    if (!quote) continue;
    const key = `pain:${quote.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const origin = pain.source === "customer_review" ? "customer review" : "community post";
    questions.push({
      id: `pain-${questions.length + 1}`,
      question: `A cited ${origin} says: “${quote}” As ${roleTitle}${companyLabel}, what would you do in your first 90 days to address that?`,
      why: `Cited ${origin} pain point`,
      basis: "customer_pain",
      citation_id: pain.citation_id,
      answer: null,
    });
  }
  for (const need of input.jobNeeds) {
    if (questions.length >= 3) break;
    const label = clipText(need.text, 110);
    if (!label) continue;
    const key = `need:${label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    questions.push({
      id: `need-${questions.length + 1}`,
      question: `The listing flags “${label}” — what's your concrete plan for delivering that as ${roleTitle}${companyLabel} in your first 90 days?`,
      why: "Listing requirement",
      basis: "listing_requirement",
      citation_id: need.citation_id,
      answer: null,
    });
  }
  if (!questions.length) {
    questions.push({
      id: "need-1",
      question: `What would you prioritise in your first 90 days as ${roleTitle}${companyLabel}, and why?`,
      why: "First-90-days plan",
      basis: "listing_requirement",
      citation_id: null,
      answer: null,
    });
  }
  return questions.slice(0, 3);
}

export interface BuildResearchInput {
  reportId?: string;
  organizationId: string;
  generatedAt?: string;
  job: SourcedJob;
  talentReport: TalentVerificationReport | null;
  provider: SearchProvider | null;
  search: XeeraConfig["search"];
  fetchImpl?: typeof fetch;
  model?: { provider: string; model: string };
  /** Extra honest notices from the caller (e.g. listing-page fetch failures). */
  extraNotices?: string[];
  /** Optional enrichment providers (Sprout Data, Hunter, Monid.ai, Firecrawl). */
  enrichment?: XeeraConfig["enrichment"];
  /** Optional fetch override for enrichment providers (tests); defaults to global fetch. */
  enrichmentFetchImpl?: typeof fetch;
}

/**
 * Deterministic company research built only from (a) the sourced job listing
 * and (b) fetched public pages returned by the configured search provider.
 * Every claim carries a citation id pointing at a citation with URL, verbatim
 * quote and fetch time. No employer facts are invented; unknowns are listed.
 */
export async function buildCompanyResearch(input: BuildResearchInput): Promise<CompanyResearchReport> {
  const { job, provider, search } = input;
  const reportId = input.reportId ?? newId();
  const generatedAt = input.generatedAt ?? nowIso();
  const notices: string[] = [...(input.extraNotices ?? [])];
  const unknowns: string[] = [];
  const citations: Citation[] = [];
  const sources: ResearchSource[] = [];
  const sections: ResearchSection[] = [];

  const listingUnitsRaw = listingUnits(job.description ?? job.snippet ?? "");
  const listingText = listingUnitsRaw.join("\n").slice(0, 6000);
  const listingSentences = listingUnitsRaw.filter((unit) => unit.length >= 25 && unit.length <= 420);

  // --- 1. Job listing citation (Vaultio-sourced listing text)
  let listingCitation: Citation | null = null;
  if (listingText && job.url) {
    const listingKind = job.listing_kind ?? (job.source === "web_search" ? "search_result" : "vaultio_job_listing");
    const suffix = listingKind === "vaultio_job_listing" ? "job listing" : listingKind === "search_result" ? "search result snippet" : "fetched listing page";
    listingCitation = {
      id: newId(),
      url: job.url,
      title: `${job.title}${job.company ? ` — ${job.company}` : ""} (${suffix})`,
      quote: listingText.slice(0, 320),
      fetched_at: job.retrieved_at,
      source_kind: listingKind,
    };
    citations.push(listingCitation);
  }

  // --- 2. Listing section: lead with requirement-bearing lines, not "About us" copy.
  const rankedListing = listingSentences
    .map((unit, index) => ({ unit, index, score: scoreRequirementUnit(unit, job.required_skills) }))
    .sort((a, b) => b.score - a.score || a.index - b.index);
  const listingClaims: ResearchClaim[] = [];
  if (listingCitation) {
    const sentences = rankedListing.slice(0, 4).map((item) => item.unit);
    for (const sentence of sentences) {
      if (!listingText.includes(sentence)) continue;
      listingClaims.push({
        id: newId(),
        text: sentence,
        quote: sentence,
        citation_ids: [listingCitation.id],
      });
    }
    for (const skill of job.required_skills.slice(0, 6)) {
      if (!skill.trim()) continue;
      listingClaims.push({
        id: newId(),
        text: `The listing names “${skill}” as a required skill.`,
        quote: skill,
        citation_ids: [listingCitation.id],
      });
    }
  } else {
    unknowns.push("The job listing URL or text was not available, so role requirements could not be quoted.");
  }
  if (listingClaims.length) {
    sections.push({ heading: "What the listing asks for", claims: listingClaims.slice(0, 8) });
  }

  // --- 3. Web search + fetch (company, reviews, social, news)
  let webStatus: CompanyResearchReport["web_research_status"] = "not_configured";
  let fetchedPages = 0;
  let searchErrors = 0;
  const sourceByUrl = new Map<string, ResearchSource>();
  const citationCategory = new Map<string, ResearchCategory>();
  const fetchedByCategory: Record<ResearchCategory, number> = { overview: 0, role: 0, reviews: 0, social: 0, news: 0 };
  const painPoints: CustomerPainPoint[] = [];
  const seenPainQuotes = new Set<string>();

  if (!provider) {
    notices.push("No web search provider is configured, so company research is limited to the job listing and no company claims are made from the web.");
  } else {
    const subject = job.company?.trim() || job.title;
    const queries = researchQueries(job.company?.trim() || null, job.title);
    const collected: Array<{ result: SearchResult; query: string; category: ResearchCategory }> = [];
    const seen = new Set<string>([job.url ?? ""]);
    for (const item of queries) {
      try {
        const results = await provider.search(item.query, { maxResults: search.maxResults });
        for (const result of results) {
          if (!result.url || seen.has(result.url)) continue;
          seen.add(result.url);
          collected.push({ result, query: item.query, category: categoryForResult(result.url, item.category) });
        }
      } catch (error) {
        searchErrors += 1;
        const message = error instanceof Error ? error.message : "search failed";
        notices.push(`Web search failed for "${item.query}": ${message}`);
      }
    }

    const maxFetch = Math.min(8, Math.max(4, search.maxResults));
    const catalog = collected.slice(0, 24);
    for (const { result, query } of catalog) {
      sources.push({
        id: newId(),
        url: result.url,
        title: result.title || null,
        query,
        fetched_at: generatedAt,
        status: "search_result_only",
        http_status: null,
        error: null,
        char_count: null,
        provider: provider.name,
      });
      sourceByUrl.set(result.url, sources[sources.length - 1]);
    }

    const toFetch = selectPagesToFetch(catalog, maxFetch);
    let fetchFailures = 0;
    for (const { result, category } of toFetch) {
      const source = sourceByUrl.get(result.url)!;
      try {
        const page = await fetchPage(result.url, {
          allowPrivateHosts: search.allowPrivateHosts,
          timeoutMs: search.timeoutMs,
          maxChars: search.maxPageChars,
          fetchImpl: input.fetchImpl,
          ...(input.enrichment ? pageFetchFallbacks(input.enrichment) : {}),
        });
        fetchedPages += 1;
        fetchedByCategory[category] += 1;
        source.status = "fetched";
        source.http_status = page.http_status;
        source.char_count = page.text.length;
        source.title = page.title ?? result.title ?? source.title;
        source.fetched_at = page.fetched_at;
        const quotes = pickQuotes(
          page.text,
          {
            company: job.company,
            roleTitle: job.title,
            skills: job.required_skills,
            topics: topicKeywords(category),
          },
          category === "reviews" || category === "social" ? 4 : 3,
        );
        const pageCitationByQuote = new Map<string, string>();
        for (const quote of quotes) {
          const citationId = newId();
          citations.push({
            id: citationId,
            url: page.final_url,
            title: page.title ?? result.title ?? null,
            quote,
            fetched_at: page.fetched_at,
            source_kind: "web_page",
          });
          citationCategory.set(citationId, category);
          pageCitationByQuote.set(quote.trim().toLowerCase(), citationId);
        }
        // Real customer experience: quote complaint/pain sentences verbatim and
        // cite them, reusing an existing citation when the same sentence was
        // already picked as a general review/community quote.
        for (const pain of extractCustomerPainQuotes(page.text, {
          company: job.company,
          roleTitle: job.title,
          skills: job.required_skills,
          url: page.final_url || result.url,
          pageTitle: page.title ?? result.title ?? null,
        }, 2)) {
          if (painPoints.length >= 5) break;
          const key = pain.quote.trim().toLowerCase();
          if (seenPainQuotes.has(key)) continue;
          seenPainQuotes.add(key);
          let citationId = pageCitationByQuote.get(key) ?? null;
          if (!citationId) {
            citationId = newId();
            citations.push({
              id: citationId,
              url: page.final_url,
              title: page.title ?? result.title ?? null,
              quote: pain.quote,
              fetched_at: page.fetched_at,
              source_kind: "web_page",
            });
            citationCategory.set(citationId, category);
            pageCitationByQuote.set(key, citationId);
          }
          painPoints.push({
            id: newId(),
            text: clipText(pain.quote, 140),
            quote: pain.quote,
            citation_id: citationId,
            source: pain.source,
          });
        }
      } catch (error) {
        fetchFailures += 1;
        source.status = "failed";
        source.error = error instanceof SearchProviderError ? `${error.code}: ${error.message}` : (error instanceof Error ? error.message : "fetch failed");
        source.fetched_at = nowIso();
      }
    }

    if (fetchedPages > 0) {
      webStatus = searchErrors > 0 || fetchFailures > 0 ? "partial" : "completed";
      if (fetchFailures > 0) {
        notices.push(`${fetchFailures} of ${toFetch.length} search result page(s) could not be fetched; only fetched pages are cited as evidence.`);
      }
    } else if (collected.length > 0) {
      webStatus = "partial";
      notices.push("Search found pages but none could be fetched. Search snippets alone are not treated as cited evidence, so no company claims are made from them.");
    } else {
      webStatus = "no_results";
      notices.push(`Web search returned no usable public pages about ${subject}.`);
    }
  }

  // --- 4. Web claims sections (verbatim quotes from fetched pages only)
  const webCitations = citations.filter((citation) => citation.source_kind === "web_page");
  const sectionDefinitions: Array<{ category: ResearchCategory; heading: string }> = [
    { category: "reviews", heading: "What customers and employees say — quoted from fetched review pages" },
    { category: "social", heading: "What people say publicly — quoted from fetched social and community posts" },
    { category: "overview", heading: "Company & role research — quoted from fetched public pages" },
    { category: "news", heading: "Recent news & funding — quoted from fetched public pages" },
    { category: "role", heading: "Role & hiring context — quoted from fetched public pages" },
  ];
  for (const definition of sectionDefinitions) {
    const items = webCitations.filter((citation) => (citationCategory.get(citation.id) ?? "overview") === definition.category);
    if (!items.length) continue;
    sections.push({
      heading: definition.heading,
      claims: items.slice(0, 12).map((citation) => ({
        id: newId(),
        text: citation.quote,
        quote: citation.quote,
        citation_ids: [citation.id],
      })),
    });
  }
  if (painPoints.length) {
    sections.push({
      heading: "Customer pain points — real complaints quoted from fetched reviews and community posts",
      claims: painPoints.map((pain) => ({
        id: newId(),
        text: pain.quote,
        quote: pain.quote,
        citation_ids: [pain.citation_id],
      })),
    });
  }
  if (webCitations.length) {
    if (!fetchedByCategory.reviews) {
      unknowns.push("No fetched customer or employee review page was available, so no ratings or review sentiment are asserted.");
    }
    if (!fetchedByCategory.social) {
      unknowns.push("No fetched public social or community post was available, so no social sentiment is asserted.");
    }
  } else if (provider) {
    unknowns.push("No public company pages were fetched, so this report makes no company claims beyond the job listing.");
  }

  if (fetchedPages > 0) {
    unknowns.push("Team structure, culture, compensation and internal roadmap are not asserted beyond the quoted passages.");
  } else {
    unknowns.push("Company size, funding, culture and team structure were not verified from fetched public pages.");
  }
  if (painPoints.length) {
    unknowns.push("Customer pain points are individual complaints quoted from public pages; they show what some customers or users report, not a representative survey.");
  } else if (webCitations.length && (fetchedByCategory.reviews || fetchedByCategory.social)) {
    unknowns.push("Fetched review/community pages contained no explicit customer complaints, so no customer pain points are asserted.");
  }
  unknowns.push("Ratings and social quotes are included only when a fetched public page states them; verify time-sensitive facts on the linked pages before relying on them.");

  // --- 4b. Optional enrichment (firmographics + suggested public contacts)
  let enrichment: CompanyResearchReport["enrichment"] = null;
  if (input.enrichment) {
    enrichment = await enrichCompanyResearch({
      config: input.enrichment,
      company: job.company,
      jobUrl: job.url,
      citations,
      jobDescription: job.description ?? job.snippet ?? null,
      fetchImpl: input.enrichmentFetchImpl,
      searchProvider: provider,
    });
    if (enrichment) {
      for (const notice of enrichment.notices) notices.push(notice);
      if (enrichment.contacts.length) {
        unknowns.push("Suggested outreach contacts are public professional data or provider suggestions, not consent or a verified email guarantee. Confirm before contacting anyone.");
      }
      if ((enrichment.decision_makers ?? []).length) {
        unknowns.push("The decision-maker list is ranked from public roles; it is a suggestion, not confirmation that someone owns this hire or will respond.");
      } else {
        unknowns.push("No public hiring decision-maker was identified, so the pitch defaults to the hiring team.");
      }
    }
  }

  // --- 5. Solution angle
  const basisSource = input.talentReport?.verified_skills ?? [];
  const rank = { proven: 3, partial: 1, not_shown: 0, not_assessed: 0 } as const;
  const evidence_basis = [...basisSource]
    .sort((a, b) => rank[b.status] - rank[a.status] || a.skill.localeCompare(b.skill))
    .slice(0, 8)
    .map((item) => ({ skill: item.skill, status: item.status, note: item.summary }));

  const job_needs: SolutionAngle["job_needs"] = [];
  if (listingCitation) {
    const usedQuotes = new Set<string>();
    for (const skill of job.required_skills.slice(0, 3)) {
      const cleanSkill = normalizeText(skill);
      if (!cleanSkill || isPageNoise(cleanSkill)) continue;
      // Prefer the best requirement-bearing sentence that names the skill as a
      // whole word (so "Git" never matches "digital" or an About-us blob).
      const matches = rankedListing.filter((item) => mentionsSkill(item.unit, cleanSkill));
      // Don't repeat the same listing sentence under several skills; the
      // first need keeps the quote and the rest fall back to the skill name.
      const pick = matches.find((item) => !usedQuotes.has(item.unit)) ?? null;
      if (pick) usedQuotes.add(pick.unit);
      job_needs.push({
        text: clipText(cleanSkill, 80),
        quote: clipText(pick?.unit ?? cleanSkill, 320),
        citation_id: listingCitation.id,
      });
    }
    if (job_needs.length === 0) {
      for (const item of rankedListing.slice(0, 2)) {
        job_needs.push({
          text: clipText(item.unit, 140),
          quote: clipText(item.unit, 320),
          citation_id: listingCitation.id,
        });
      }
    }
  }

  const proven = evidence_basis.filter((item) => item.status === "proven").map((item) => item.skill);
  const partial = evidence_basis.filter((item) => item.status === "partial").map((item) => item.skill);
  const gapSkills = (input.talentReport?.gaps ?? []).map((gap) => gap.skill);
  const unproven = gapSkills.filter((skill) => !proven.includes(skill)).slice(0, 8);
  const companyLabel = job.company?.trim() || "this company";
  const needsClause = job_needs.length
    ? `connect that to what the listing asks for (${job_needs.map((need) => clipText(need.text, 90)).join("; ")})`
    : "connect that to what the listing asks for";

  let summary: string;
  if (proven.length || partial.length) {
    summary = proven.length
      ? `Lead with your Vaultio-verified ${proven.join(", ")} for ${companyLabel}'s ${job.title} role, and ${needsClause}.`
      : `No skills are proven in Vaultio yet. Lead with your motivation for ${companyLabel}'s ${job.title} role and ${needsClause}, and verify a skill before presenting it as proven.`;
    if (partial.length) summary += ` Describe ${partial.join(", ")} as partial evidence in progress, not as verified.`;
    if (unproven.length) summary += ` Do not claim ${unproven.join(", ")} as verified — those are gaps to address or verify.`;
  } else {
    summary = `No skills are proven in Vaultio yet, so lead with your motivation for ${companyLabel}'s ${job.title} role and ${needsClause}; take a Vaultio Verified assessment before claiming skills as verified.`;
  }
  if (painPoints.length) {
    summary += ` Customer feedback you can name: “${clipText(painPoints[0].quote, 150)}” — tie the problem and your first move to that cited pain point.`;
  }

  const cautions: string[] = [];
  if (evidence_basis.length) {
    cautions.push(`Evidence basis: ${proven.length} proven and ${partial.length} partial skill(s) from your latest Vaultio verification report.`);
  } else {
    cautions.push("No talent verification report was available, so no skills are presented as verified.");
  }
  if (partial.length) cautions.push("Partial evidence is labelled partial in the pitch and must never be presented as verified.");
  if (webStatus === "not_configured") {
    cautions.push("Web research provider is not configured, so company claims are limited to the job listing.");
  }
  if (webCitations.length) {
    cautions.push(`Company statements are limited to ${webCitations.length} verbatim quote(s) from ${fetchedPages} fetched page(s); every claim carries its URL, quote and fetch time.`);
    if (fetchedByCategory.reviews) {
      cautions.push(`Customer/employee sentiment comes from ${fetchedByCategory.reviews} fetched review page(s); ratings are only repeated where the quoted page states them, and reviews can be unrepresentative.`);
    } else {
      cautions.push("No fetched review page was available, so no ratings are claimed.");
    }
    if (fetchedByCategory.social) {
      cautions.push(`Public social/community signals come from ${fetchedByCategory.social} fetched page(s); individual posts are anecdotal, not a survey.`);
    } else {
      cautions.push("No fetched social/community page was available, so no social sentiment is claimed.");
    }
  } else if (provider) {
    cautions.push("No public pages were fetched, so the pitch makes no company claims beyond the job listing.");
  }
  if (!job_needs.length) cautions.push("No citable job listing text was available, so role requirements are not quoted.");
  if (painPoints.length) {
    cautions.push(`Customer pain points come from ${painPoints.length} cited review/community quote(s); individual complaints are signals, not a survey.`);
  }
  cautions.push("Verify time-sensitive facts on the linked pages before sending anything.");

  const solution_angle: SolutionAngle = {
    summary,
    evidence_basis,
    job_needs,
    customer_pain_points: painPoints,
    cautions,
  };
  const candidate_questions = buildCandidateQuestions({
    job: { title: job.title, company: job.company },
    painPoints,
    jobNeeds: job_needs,
  });

  return {
    id: reportId,
    organization_id: input.organizationId,
    generated_at: generatedAt,
    job: {
      sourced_job_id: job.id,
      title: job.title,
      company: job.company,
      location: job.location,
      url: job.url,
      source: job.source,
      job_description: listingText ? listingText.slice(0, 6000) : null,
    },
    search_provider: provider?.name ?? "none",
    web_research_status: webStatus,
    notices,
    sections,
    unknowns,
    solution_angle,
    citations,
    sources,
    candidate_questions,
    candidate_questions_skipped: false,
    enrichment,
    disclosure: "Company research, customer/employee ratings and public social/community posts are compiled only from the job listing and fetched pages cited here. Quotes are verbatim excerpts; claims without a citation are not made. Xeera does not invent employer facts.",
    model: {
      provider: input.model?.provider ?? "deterministic",
      model: input.model?.model ?? "deterministic",
      used_for: "research_extraction",
    },
  };
}
