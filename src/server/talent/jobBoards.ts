import type { SearchResult } from "../../shared/domain";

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
    if (segments.length < 2) return false;
    return !/^(?:job-search|search|companies|career-advice|career-advice)$/i.test(segments[0]);
  }
  return segments.length >= 2;
}

const BOARD_INDEX_TITLE_RE =
  /^(?:open (?:roles?|positions?|jobs?|vacancies)\b|current openings?\b|all (?:open )?(?:roles?|jobs?|positions?)\b|view (?:all )?(?:jobs|roles|openings)\b|join (?:us|our team)\b|life at\b|work (?:with|at) us\b|careers?\b|job openings?\b|search (?:jobs|results?)\b|browse jobs?\b)/i;

const CLOSED_LISTING_RE =
  /\b(?:no longer open|no longer available|no longer accepting|no longer active|position (?:has been|is|was) filled|role (?:has been|is|was) filled|job (?:has )?expired|listing (?:has )?expired|applications? (?:are |is )?closed|this (?:job|role|position|listing) is (?:closed|expired|filled)|posting is closed|job (?:is )?not found|vacancy is closed)\b/i;

/** True when a listing/snippet says the vacancy is closed, filled or expired. */
export function isClosedListing(input: { title?: string | null; snippet?: string | null }): boolean {
  return CLOSED_LISTING_RE.test(`${input.title ?? ""} ${input.snippet ?? ""}`);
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
    return {
      title: clean.slice(0, dashMatch.index).trim() || clean,
      company: cleanText(dashMatch[1]),
    };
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
  /\b(?:top|best|latest|new|find|browse|search|all|explore)\b[^.!?]{0,50}\b(?:jobs|roles|openings|vacancies|careers)\b|\b(?:jobs|roles|openings|vacancies)\s+(?:in|near|at|hiring|by)\b|\bjob search\b|\bsearch results?\b|\bno results? found\b|\bjob board\b/i;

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

export function buildFallbackJobQuery(role: string, location: string, remote: boolean): string {
  return `${role} ${location} ${remote ? "remote" : ""} job hiring`.replace(/\s+/g, " ").trim().slice(0, 300);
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
