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
  const fromTitle = companyFromTitle(result.title || "Untitled listing");
  const snippet = cleanText(result.snippet).slice(0, 500);
  const company = fromTitle.company ?? companyFromSnippet(snippet);
  const title = fromTitle.title.replace(/^(?:job|role|hiring)\s*[:\-–—]\s*/i, "").trim() || "Untitled listing";
  const location = locationFromText(`${result.title} ${snippet}`, intakeLocation);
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

export function buildBoardQuery(board: JobBoard, role: string, location: string, remote: boolean): string {
  const parts = [`site:${board.host}`, role, location, remote ? "remote" : "", "job"].filter(Boolean);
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
