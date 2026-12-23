import type { SearchResult } from "../../shared/domain";
import { mentionsSkill } from "./research";
import { roleTokens } from "./searchBrief";

/**
 * Scannable job boards Xeera checks with the configured search provider
 * (Firecrawl, Tavily, Brave or Serper). These are public listing pages, not
 * private scrapers, and every result stays an unverified lead until the
 * talent opens it.
 */
export interface JobBoard {
  id: string;
  label: string;
  host: string;
}

export const JOB_BOARDS: JobBoard[] = [
  { id: "wellfound", label: "Wellfound", host: "wellfound.com" },
  { id: "yc", label: "YC Work at a Startup", host: "workatastartup.com" },
  { id: "jobberman", label: "Jobberman", host: "jobberman.com" },
  { id: "greenhouse", label: "Greenhouse", host: "greenhouse.io" },
  { id: "lever", label: "Lever", host: "lever.co" },
  { id: "ashby", label: "Ashby", host: "ashbyhq.com" },
  { id: "workable", label: "Workable", host: "workable.com" },
  { id: "remoteok", label: "Remote OK", host: "remoteok.com" },
  { id: "weworkremotely", label: "We Work Remotely", host: "weworkremotely.com" },
];

/** Boards checked on a normal run. The rest stay available as a fallback. */
export const PRIMARY_JOB_BOARDS = JOB_BOARDS.slice(0, 6);

const SITE_LABEL_RE =
  /\s*(?:[|•·]|[-–—]\s*)?\s*(Wellfound|AngelList Talent|Y Combinator|Work at a Startup|Jobberman|Greenhouse|Lever|Ashby|Workable|Remote OK|We Work Remotely|LinkedIn Jobs?)\b.*$/i;

const ENTITY_MAP: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", rsquo: "’", lsquo: "‘",
  ldquo: "“", rdquo: "”", hellip: "…", mdash: "—", ndash: "–",
};

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/&([a-z]+);/gi, (match, name) => ENTITY_MAP[String(name).toLowerCase()] ?? match);
}

/**
 * Firecrawl/Tavily snippets for job boards can be raw markdown or HTML:
 * "## Role [Apply for this job](url) [[Company Logo]](url) ### Requirements".
 * Strip all of that so the shortlist shows readable listing text.
 */
export function cleanBoardSnippet(value: string | null | undefined, max = 320): string {
  if (!value) return "";
  let text = String(value);
  text = text.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ");
  text = text.replace(/<br\s*\/?>|<\/(?:p|div|li|h[1-6]|tr)>/gi, "\n");
  text = text.replace(/<[^>]+>/g, " ");
  text = decodeBasicEntities(text);
  // Markdown images/links: keep the readable label, drop the URLs (including nested [[Logo]](url)).
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  // Nested markdown links from scraped HTML: [[Logo]](url) → Logo.
  text = text.replace(/\[\[([^\[\]]+)\]\]\([^)]*\)/g, "$1");
  for (let pass = 0; pass < 3; pass += 1) text = text.replace(/\[([^\[\]]*)\]\([^)]*\)/g, "$1");
  text = text.replace(/\[([^\[\]]+)\]/g, "$1");
  text = text.replace(/\[\s*\]/g, " ");
  // Markdown headings (including glued ones like "text ### Next section"), emphasis, code, quotes, bullets and rules.
  text = text.replace(/(^|\s)#{1,6}\s+/g, "$1");
  text = text.replace(/^[ \t]*[-*_]{3,}[ \t]*$/gm, " ");
  text = text.replace(/^[ \t]*(?:[>•*\-–—]+|\d+[.)])[ \t]+/gm, "");
  text = text.replace(/[*_`~]+/g, "");
  // Boilerplate that job-board pages glue onto the snippet.
  text = text.replace(/\b(?:apply for this job|apply now|easy apply|save job|equal opportunity employer(?: statement)?|role description|job description|about us|who we are|powered by [a-z]+)\b:?/gi, " ");
  text = text
    .replace(/\s*\n+\s*/g, " ")
    .replace(/[ \t\u00a0]+/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")
    .trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return `${(lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut).replace(/[,.;:\s]+$/, "")}…`;
}

const TITLE_PREFIX_RE =
  /^(?:job application for|job opening for|apply (?:for|to) (?:the )?|jobs? at|careers? at|hiring:?|now hiring:?|we(?:'|’)re hiring:?)\s+/i;

/** Clean a job-board result title: strip markdown, board suffixes and "Job Application for…" prefixes. */
export function cleanListingTitle(title: string | null | undefined): string {
  let clean = cleanBoardSnippet(title, 180).replace(SITE_LABEL_RE, "").trim();
  clean = clean.replace(TITLE_PREFIX_RE, "").trim();
  clean = clean.replace(/\s*[—–-]\s*[^—–-]{1,40}\bcareers?\b\s*$/i, "").trim();
  return clean.replace(/^[-–—|•·\s]+|[-–—|•·\s]+$/g, "") || "Untitled listing";
}

function pathSegments(url: string | null | undefined): string[] {
  if (!url) return [];
  try {
    return new URL(url).pathname.split("/").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * True when a board URL points at one specific vacancy, not a board or careers
 * index ("Open roles", "View all jobs", a company's Greenhouse job board, …).
 */
export function isBoardListingUrl(board: JobBoard, url: string | null | undefined): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const segments = parsed.pathname.split("/").filter(Boolean);
  const host = parsed.hostname.toLowerCase();
  const hasQueryId = /[?&](?:gh_jid|job_id|jobId|id|jid)=/i.test(parsed.search);
  if (board.id === "greenhouse") {
    const jobIndex = segments.findIndex((segment) => segment.toLowerCase() === "jobs");
    if (jobIndex >= 0 && segments[jobIndex + 1] && /\d/.test(segments[jobIndex + 1])) return true;
    return /\/embed\/job_app\b/i.test(parsed.pathname) && hasQueryId;
  }
  if (board.id === "lever") {
    if (host.endsWith("api.lever.co")) return false;
    // jobs.lever.co/<company>/<posting-id>[/apply]
    return segments.length >= 2 && !/^(?:apply|search|jobs)$/i.test(segments[0]);
  }
  if (board.id === "ashby") {
    return segments.length >= 2 && !/^(?:jobs?|search)$/i.test(segments[0]);
  }
  if (board.id === "wellfound") {
    const jobIndex = segments.findIndex((segment) => segment.toLowerCase() === "jobs");
    return jobIndex >= 0 && Boolean(segments[jobIndex + 1]) && !/^(?:search|location|role|remote|skills?)$/i.test(segments[jobIndex + 1]);
  }
  if (board.id === "yc") {
    return segments.length >= 2 && segments[0].toLowerCase() === "jobs" && /\d/.test(segments[1]);
  }
  if (board.id === "jobberman") {
    // Jobberman vacancies live at /listings/<slug>; /jobs/... are category/search indexes.
    return segments.length >= 2 && segments[0].toLowerCase() === "listings";
  }
  return segments.length >= 2;
}

const BOARD_INDEX_TITLE_RE =
  /^(?:open (?:roles?|positions?|jobs?|vacancies)\b|current openings?\b|all (?:open )?(?:roles?|jobs?|positions?)\b|view (?:all )?(?:jobs|roles|openings)\b|join (?:us|our team)\b|life at\b|work (?:with|at) us\b|careers?\b|job openings?\b|search (?:jobs|results?)\b|browse jobs?\b)/i;

const CLOSED_LISTING_RE =
  /\b(?:no longer open|no longer available|no longer accepting|no longer active|no longer hiring|position (?:has been|is|was) filled|role (?:has been|is|was) filled|job (?:has )?expired|job (?:posting )?(?:has )?expired|listing (?:has )?expired|applications? (?:are |is )?closed|this (?:job|role|position|listing) is (?:closed|expired|filled)|posting is closed|job (?:is )?not found|vacancy is closed|job (?:posting )?(?:was |has been )?(?:removed|taken down|unpublished))\b/i;

/** True when a listing/snippet says the vacancy is closed, filled or expired. */
export function isClosedListing(input: { title?: string | null; snippet?: string | null }): boolean {
  return CLOSED_LISTING_RE.test(`${input.title ?? ""} ${input.snippet ?? ""}`);
}

/**
 * True when a fetched page is a soft-404 / removed-listing page rather than a
 * live vacancy (e.g. YC "Page not found", Wellfound "410: Page no longer available").
 */
export function isMissingListing(input: { title?: string | null; text?: string | null }): boolean {
  const title = cleanupText(input.title);
  const sample = `${title}\n${String(input.text ?? "").slice(0, 1400)}`;
  if (/^(?:\s*(?:404|410)\b)/.test(title)) return true;
  return /\b(?:page not found|404\s*(?:error|not found|page)|410\s*(?:gone|page no longer available)|this page (?:does not exist|isn't available|is not available)|job (?:posting )?(?:not found|was removed|has been removed|is no longer available)|position (?:not found|is no longer available)|vacancy (?:not found|is no longer available))\b/i.test(sample);
}

function cleanupText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

/**
 * Canonical key for a listing URL: strips tracking params, trailing slash and
 * board apply suffixes so Lever's `/apply` and Ashby's `/application` variants
 * collapse to one vacancy.
 */
export function listingKey(url: string | null | undefined): string | null {
  const normalized = normalizeListingUrl(url);
  if (!normalized) return null;
  try {
    const parsed = new URL(normalized);
    parsed.hostname = parsed.hostname.toLowerCase();
    const segments = parsed.pathname.split("/").filter(Boolean);
    const last = segments[segments.length - 1]?.toLowerCase();
    if (last === "apply" || last === "application") {
      segments.pop();
      parsed.pathname = `/${segments.join("/")}`;
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return normalized;
  }
}

const GENERIC_COMPANY_SLUGS = new Set(["jobs", "job", "careers", "career", "embed", "job-boards", "boards", "apply", "en", "us", "www"]);

/** Fallback company name from a Greenhouse/Lever/Ashby listing URL when the title/snippet lacks one. */
function companyFromBoardUrl(board: JobBoard, url: string | null | undefined): string | null {
  if (!url || !["greenhouse", "lever", "ashby"].includes(board.id)) return null;
  const slug = (pathSegments(url)[0] ?? "").replace(/^@/, "");
  if (!slug || GENERIC_COMPANY_SLUGS.has(slug.toLowerCase()) || /\d/.test(slug)) return null;
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 3 && part === part.toUpperCase() ? part : part[0].toUpperCase() + part.slice(1)))
    .join(" ");
}

const COMPANY_STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "for", "with", "our", "this", "that", "job", "jobs", "role", "roles",
  "remote", "hybrid", "onsite", "senior", "junior", "staff", "lead", "principal", "head", "manager",
  "director", "engineer", "developer", "designer", "sales", "marketing", "product", "hiring", "careers",
]);

function cleanText(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

function titleWithoutSite(title: string): string {
  return cleanText(title.replace(SITE_LABEL_RE, "")).replace(/^[-–—|•·\s]+|[-–—|•·\s]+$/g, "");
}

function looksLikeCompany(value: string): boolean {
  const clean = cleanText(value).replace(/[.,;:!?]+$/, "");
  if (clean.length < 2 || clean.length > 70) return false;
  const words = clean.split(/\s+/);
  if (words.length > 6) return false;
  if (words.every((word) => COMPANY_STOP_WORDS.has(word.toLowerCase()))) return false;
  return /^[A-Z0-9]/.test(clean);
}

function companyFromTitle(title: string): { title: string; company: string | null } {
  const clean = titleWithoutSite(title);
  const atMatch = /\s+(?:at|@)\s+(.+)$/i.exec(clean);
  if (atMatch && looksLikeCompany(atMatch[1])) {
    return {
      title: clean.slice(0, atMatch.index).replace(/[-–—|•·\s]+$/g, "").trim() || clean,
      company: cleanText(atMatch[1]).replace(/\s*\((?:YC|W\d{2}|S\d{2})[^)]*\)\s*$/i, "").trim(),
    };
  }
  const dashMatch = /\s+[-–—]\s+(.+)$/.exec(clean);
  if (dashMatch && looksLikeCompany(dashMatch[1])) {
    const left = clean.slice(0, dashMatch.index).trim() || clean;
    const right = cleanText(dashMatch[1]);
    // ATS pages (Lever, some Ashby pages) title the tab "Company - Role";
    // structured boards title it "Role - Company". Decide by which side names
    // the role, so we don't swap the company and the job title.
    const roleWordRe = /\b(?:engineer|engineering|developer|designer|manager|analyst|scientist|executive|consultant|architect|administrator|specialist|director|officer|representative|coordinator|technician|writer|editor|accountant|recruiter|associate|intern|sales|marketing|operations|product|support|finance|counsel|sre|devops)\b/i;
    const leftIsRole = roleWordRe.test(left);
    const rightIsRole = roleWordRe.test(right);
    if (rightIsRole && !leftIsRole) {
      return { title: right, company: left };
    }
    return { title: left, company: right };
  }
  return { title: clean || "Untitled listing", company: null };
}

function companyFromSnippet(snippet: string): string | null {
  const patterns = [
    /\b([A-Z][A-Za-z0-9&.'’\-]+(?:\s+[A-Z][A-Za-z0-9&.'’\-]+){0,4})\s+(?:is hiring|is looking for|hiring|careers|jobs)\b/,
    /\b(?:company|employer)\s*:\s*([A-Z][A-Za-z0-9&.'’\- ]{1,60})/i,
    /\b(?:at|join)\s+([A-Z][A-Za-z0-9&.'’\-]+(?:\s+[A-Z][A-Za-z0-9&.'’\-]+){0,4})\b/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(snippet);
    if (match && looksLikeCompany(match[1])) return cleanText(match[1]);
  }
  return null;
}

function locationFromText(text: string, intakeLocation: string | null): string | null {
  const remote = /\b(remote(?:[- ]first)?|hybrid|on-?site)\b/i.exec(text);
  if (remote) {
    const label = remote[1].toLowerCase().startsWith("remote") ? "Remote" : remote[1].toLowerCase() === "hybrid" ? "Hybrid" : "On-site";
    return label;
  }
  const locationField = /\blocation\s*:\s*([^|•·\n]{2,80})/i.exec(text);
  if (locationField) return cleanText(locationField[1]).replace(/[.;,]+$/, "");
  if (intakeLocation) {
    const first = intakeLocation.split(/[,;/]/)[0].trim();
    if (first && text.toLowerCase().includes(first.toLowerCase())) return first;
  }
  return null;
}

const SEARCH_PAGE_TITLE_RE =
  /\b(?:top|best|latest|new|find|browse|search|all|explore)\b[^.!?]{0,50}\b(?:jobs|roles|openings|vacancies|careers)\b|\b(?:jobs|roles|openings|vacancies)\s+(?:in|near|at|hiring|by)\b|\bjob search\b|\bsearch results?\b|\bno results? found\b|\bjob board\b|\b(?:jobs|vacancies|openings)\s*$/i;

const SEARCH_PAGE_SNIPPET_RE =
  /\bjob title,?\s*company or keyword\b|\bno results? found\b|\bfull(?:y)? remote\s*hybrid\s*on[- ]?site\b|\bpost a job\b|\bupload your (?:resume|cv)\b|\b(?:create|set) (?:a )?job alert\b|\bsign in to (?:apply|view)\b/i;

const SEARCH_PAGE_URL_RE =
  /\/(?:jobs?|careers?)\/(?:search|results?)\b|[?&](?:q|query|keywords?|search)=|\/job-search\b|\/q-[^/]+/i;

/**
 * Job-board search/aggregator pages often rank well for "role location job"
 * queries but are not a single vacancy — their title is "Top X Jobs in Y" and
 * their snippet is navigation/filter chrome. Treating one as a listing makes
 * the whole research report garbage, so drop these before shortlisting.
 */
export function isLikelyJobSearchPage(input: { title?: string | null; snippet?: string | null; url?: string | null }): boolean {
  const title = cleanText(input.title);
  const snippet = cleanText(input.snippet);
  // Known job boards: only single-vacancy URLs count. Board/careers index
  // pages ("Open roles — Waymo careers", boards.greenhouse.io/waymo) are not jobs.
  const board = boardForUrl(input.url);
  if (board) {
    if (!isBoardListingUrl(board, input.url)) return true;
    if (title && BOARD_INDEX_TITLE_RE.test(cleanListingTitle(title))) return true;
  }
  if (title && SEARCH_PAGE_TITLE_RE.test(title)) return true;
  if (snippet && SEARCH_PAGE_SNIPPET_RE.test(snippet)) return true;
  if (input.url && SEARCH_PAGE_URL_RE.test(input.url)) return true;
  return false;
}

export interface ParsedBoardJob {
  title: string;
  company: string | null;
  location: string | null;
  snippet: string;
  board: JobBoard;
}

/** Turn a board search result into a listing candidate without inventing fields. */
export function parseBoardListing(
  result: SearchResult,
  board: JobBoard,
  intakeLocation: string | null = null,
): ParsedBoardJob {
  const cleanedTitle = cleanListingTitle(result.title || "Untitled listing");
  const fromTitle = companyFromTitle(cleanedTitle);
  const snippet = cleanBoardSnippet(result.snippet, 320).slice(0, 500);
  const company = fromTitle.company ?? companyFromSnippet(snippet) ?? companyFromBoardUrl(board, result.url);
  const title = fromTitle.title.replace(/^(?:job|role|hiring)\s*[:\-–—]\s*/i, "").trim() || "Untitled listing";
  const location = locationFromText(`${cleanedTitle} ${snippet}`, intakeLocation);
  return { title, company, location, snippet, board };
}

export function boardForUrl(url: string | null | undefined): JobBoard | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    return JOB_BOARDS.find((board) => host === board.host || host.endsWith(`.${board.host}`)) ?? null;
  } catch {
    return null;
  }
}

function quotedTerm(value: string): string {
  const clean = value.replace(/["“”]+/g, " ").replace(/\s+/g, " ").trim();
  return clean.includes(" ") ? `"${clean}"` : clean;
}

export function buildBoardQuery(board: JobBoard, role: string, location: string, remote: boolean): string {
  const parts = [
    `site:${board.host}`,
    quotedTerm(role),
    location ? quotedTerm(location) : "",
    remote ? "remote" : "",
    "job",
  ].filter(Boolean);
  return parts.join(" ").replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * Board-targeted fallback queries used only when the primary board scan
 * returned too few validated vacancies. They stay on real job-board hosts
 * instead of a broad web query (which only surfaces aggregator search pages).
 */
export function buildFallbackBoardQueries(role: string, location: string, remote: boolean): string[] {
  const roleTerm = quotedTerm(role);
  const locationTerm = location ? quotedTerm(location) : "";
  const queries = [
    `${roleTerm} ${locationTerm} job site:job-boards.greenhouse.io OR site:jobs.lever.co OR site:jobs.ashbyhq.com`,
    `${roleTerm} ${locationTerm} job site:workatastartup.com OR site:wellfound.com OR site:boards.greenhouse.io`,
  ];
  if (remote || location) {
    queries.push(`${roleTerm} ${location ? locationTerm : "remote"} job site:jobs.ashbyhq.com OR site:jobs.lever.co OR site:job-boards.greenhouse.io`);
  }
  return queries.map((query) => query.replace(/\s+/g, " ").trim().slice(0, 300));
}

export type ListingLevel = "intern" | "junior" | "mid" | "senior" | "lead";

const LEVEL_RANK: Record<ListingLevel, number> = { intern: 0, junior: 1, mid: 2, senior: 3, lead: 4 };

/** Level named by a listing title, or null when the title is unleveled. */
export function listingLevel(title: string | null | undefined): ListingLevel | null {
  const text = cleanListingTitle(title ?? "");
  if (/\b(?:intern|internship|co[- ]?op)\b/i.test(text)) return "intern";
  if (/\b(?:staff|principal|lead|head of|director|vp|vice president|chief|cto|architect)\b/i.test(text)) return "lead";
  if (/\b(?:senior|sr\.?)\b/i.test(text)) return "senior";
  if (/\b(?:new grad(?:uate)?|graduate|entry[- ]?level|early[- ]?career|junior|jr\.?|associate)\b/i.test(text)) return "junior";
  if (/\b(?:mid[- ]?level|midlevel|intermediate)\b/i.test(text)) return "mid";
  return null;
}

/**
 * Whether a listing's seniority fits the candidate. A mid-level candidate is
 * not shown intern/new-grad/early-career roles or staff/principal roles; an
 * unleveled title is kept because the body may still set the bar.
 */
export function levelFitsCandidate(
  level: ListingLevel | null,
  seniority: ListingLevel | null,
  _years: number | null = null,
): boolean {
  if (!level || !seniority) return true;
  const candidate = LEVEL_RANK[seniority];
  const listing = LEVEL_RANK[level];
  return listing >= candidate && listing <= candidate + 1;
}

const ROLE_SYNONYMS: Record<string, string[]> = {
  engineer: ["engineer", "developer", "engineering", "swe", "programmer"],
  developer: ["developer", "engineer", "programmer"],
  designer: ["designer", "design"],
  manager: ["manager", "lead", "head"],
  analyst: ["analyst", "analytics"],
  scientist: ["scientist", "science"],
  executive: ["executive", "sales", "account"],
  consultant: ["consultant", "consulting"],
};

const ROLE_FAMILIES: Record<string, string[]> = {
  engineering: ["engineer", "engineering", "developer", "development", "programmer", "swe", "sde", "devops", "sre"],
  design: ["designer", "design", "ux", "ui", "user experience", "user interface"],
  product: ["product", "product manager", "product owner"],
  sales: ["sales", "account executive", "account manager", "business development", "bd"],
  marketing: ["marketing", "growth", "brand", "seo", "content marketing", "social media"],
  data: ["data", "analytics", "analyst", "scientist", "data science", "machine learning", "ml", "ai"],
  finance: ["finance", "financial", "accountant", "accounting", "bookkeeper", "controller"],
  recruiting: ["recruiter", "recruiting", "recruitment", "talent", "human resources", "hr", "people operations"],
  operations: ["operations", "ops", "coordinator", "administrator", "assistant"],
  support: ["support", "customer service", "customer success"],
  management: ["manager", "management", "director", "lead", "head", "vp", "vice president", "chief"],
};

function roleFamilies(text: string): Set<string> {
  const clean = cleanListingTitle(text ?? "");
  const families = new Set<string>();
  for (const [family, variants] of Object.entries(ROLE_FAMILIES)) {
    if (variants.some((variant) => mentionsSkill(clean, variant))) families.add(family);
  }
  return families;
}

/**
 * True when a listing title plausibly matches the candidate's search-brief role.
 * Uses role families rather than any shared token, so "Sales Engineer" never
 * matches "Software Engineer" and "Marketing Manager" never matches "Product Manager".
 */
export function titleMatchesRole(title: string | null | undefined, role: string): boolean {
  const tokens = roleTokens(role);
  if (!tokens.length) return true;
  const cleanTitle = cleanListingTitle(title ?? "");
  if (!cleanTitle || cleanTitle === "Untitled listing") return false;
  const roleFam = roleFamilies(role);
  const titleFam = roleFamilies(cleanTitle);
  if (roleFam.size) {
    const shared = [...roleFam].filter((family) => titleFam.has(family));
    const nonManagementRole = [...roleFam].filter((family) => family !== "management");
    if (nonManagementRole.length) {
      if (!shared.some((family) => family !== "management")) return false;
    } else if (!shared.length) {
      return false;
    }
    // A conflicting function family (e.g. "Sales Engineer" for a software role) rejects it.
    if ([...titleFam].some((family) => !roleFam.has(family) && family !== "management")) return false;
    return true;
  }
  return tokens.some((token) => {
    const variants = [token, ...(ROLE_SYNONYMS[token] ?? [])];
    return variants.some((variant) => mentionsSkill(cleanTitle, variant));
  });
}

/** True when a fetched URL was redirected to a board index/error page instead of a vacancy. */
export function isBoardIndexFinalUrl(originalUrl: string, finalUrl: string | null | undefined): boolean {
  if (!finalUrl) return false;
  if (/[?&](?:error=true|error=1)\b/i.test(finalUrl)) return true;
  const originalBoard = boardForUrl(originalUrl);
  const finalBoard = boardForUrl(finalUrl);
  if (!originalBoard) return false;
  if (!finalBoard) return true;
  if (finalBoard.id !== originalBoard.id) return true;
  return !isBoardListingUrl(finalBoard, finalUrl);
}

/** Drop board chrome prefixes ("Jobs at Affirm") that Firecrawl sometimes returns as a title. */
export function usableListingTitle(title: string | null | undefined): string | null {
  const clean = cleanText(title);
  if (!clean) return null;
  if (/^(?:jobs?|careers?|open roles?|job openings?)\s+(?:at|@)\b/i.test(clean)) return null;
  return clean;
}

/** Listing title recovered from a fetched page or its first readable heading/line. */
export function listingTitleFromPage(pageTitle: string | null | undefined, pageText: string, fallbackTitle?: string | null): string {
  const direct = usableListingTitle(pageTitle) ?? usableListingTitle(fallbackTitle);
  if (direct) return direct;
  for (const rawLine of String(pageText ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.replace(/^#{1,6}\s*/, "").replace(/[ \t\u00a0]+/g, " ").trim();
    if (line.length < 4 || line.length > 140) continue;
    if (/^(?:apply|about|who we are|benefits|equal opportunity|cookie|sign in|home|jobs? at\b)/i.test(line)) continue;
    return line;
  }
  return cleanText(fallbackTitle) || "Untitled listing";
}

/** Build a parsed listing from a fetched page (title/text) for a board candidate. */
export function parseFetchedBoardListing(
  result: SearchResult,
  board: JobBoard,
  page: { title?: string | null; text?: string | null },
  intakeLocation: string | null = null,
): ParsedBoardJob {
  const pageText = String(page.text ?? "");
  const title = listingTitleFromPage(page.title, pageText, result.title);
  const cleanedSnippet = cleanBoardSnippet(pageText, 320);
  const parsed = parseBoardListing(
    { ...result, title, snippet: cleanedSnippet || result.snippet },
    board,
    intakeLocation,
  );
  if (parsed.title === "Untitled listing") {
    parsed.title = cleanListingTitle(title);
  }
  return parsed;
}

export function normalizeListingUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.hash = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(utm_|ref|source|src|lever-source|gh_src|fbclid|gclid)/i.test(key)) parsed.searchParams.delete(key);
    }
    return parsed.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}
