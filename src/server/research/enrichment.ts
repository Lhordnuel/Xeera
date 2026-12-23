import type {
  Citation,
  CompanyFirmographics,
  OutreachContact,
  OutreachEnrichment,
  SearchResult,
} from "../../shared/domain";
import type { XeeraConfig } from "../config";
import { nowIso } from "../crypto";
import type { PageFetchFallback, SearchProvider } from "./provider";

/**
 * Optional enrichment providers used for company research + outreach drafting:
 *
 * - Sprout Data (SPROUTS_API_KEY) — company records / firmographics.
 * - Hunter      (HUNTER_API_KEY)  — domain search for public professional contacts.
 * - Monid.ai    (MONID_API_KEY)   — free-tier people search + LinkedIn/email enrichment.
 * - Firecrawl   (FIRECRAWL_API_KEY) — search + scrape fallback (see provider.ts).
 *
 * Lead finding falls back automatically: if Hunter fails or yields no hiring
 * contact, Monid people search runs; then Sprout Data people search; then the
 * configured web search provider is queried for public professional profiles.
 * Every adapter is optional and fails soft: a provider
 * error becomes a notice, never a fabricated claim. Suggested contacts are
 * public professional data, never consent, and Xeera never contacts anyone
 * automatically.
 */

type FetchLike = typeof fetch;
type EnrichmentConfig = XeeraConfig["enrichment"];

const THIRD_PARTY_HOSTS = [
  "linkedin.com", "indeed.com", "glassdoor.com", "greenhouse.io", "lever.co", "workable.com", "ashbyhq.com",
  "wellfound.com", "remoteok.com", "weworkremotely.com", "ycombinator.com", "dice.com", "ziprecruiter.com",
  "monster.com", "smartrecruiters.com", "workday.com", "myworkdayjobs.com", "recruiterbox.com", "bamboohr.com",
  "teamtailor.com", "personio.com", "jobvite.com", "icims.com", "breezy.hr", "jobscore.com",
  "twitter.com", "x.com", "facebook.com", "instagram.com", "youtube.com", "crunchbase.com", "wikipedia.org",
  "github.com", "medium.com", "reddit.com", "growjo.com", "jobright.ai", "rocketreach.co", "zoominfo.com",
  "apollo.io", "signalhire.com", "lusha.com", "workatastartup.com", "amazonaws.com", "cloudfront.net",
  "trustpilot.com", "g2.com", "capterra.com", "levels.fyi", "ambitionbox.com", "comparably.com", "yelp.com",
  "producthunt.com", "saasworthy.com", "getapp.com", "glassdoor.co.uk", "glassdoor.ca", "glassdoor.com.au",
  "glassdoor.ie", "indeed.co.uk", "indeed.ca", "indeed.com.au", "indeed.ie", "indeed.fr", "indeed.de",
];

const MULTI_PART_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "com.br", "com.mx",
  "com.ar", "com.ng", "co.za", "co.in", "com.sg", "com.hk", "com.tr", "co.kr", "com.cn", "com.tw",
  "co.id", "com.ph", "com.my", "co.th", "com.vn", "com.pk", "com.eg", "co.ke", "com.gh",
]);

/** Registrable root domain: careers.tailor.tech → tailor.tech; brightsmile.co.uk stays intact. */
function rootDomain(host: string): string {
  const labels = host.toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (labels.length <= 2) return labels.join(".");
  const lastTwo = labels.slice(-2).join(".");
  if (MULTI_PART_SUFFIXES.has(lastTwo) && labels.length >= 3) return labels.slice(-3).join(".");
  return lastTwo;
}

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function isThirdPartyHost(host: string): boolean {
  return THIRD_PARTY_HOSTS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function slugOf(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function compactRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : {};
}

/** Best-effort company domain from the job URL, cited pages or links in the listing text. */
export function deriveCompanyDomain(input: { company: string | null; jobUrl: string | null; citations: Citation[]; jobDescription?: string | null }): string | null {
  const jobHosts: string[] = [];
  const citationHosts: string[] = [];
  const textHosts: string[] = [];
  const push = (target: string[], url: string | null | undefined) => {
    const host = hostOf(url);
    if (!host || isThirdPartyHost(host)) return;
    const root = rootDomain(host);
    if (root && !target.includes(root)) target.push(root);
  };
  push(jobHosts, input.jobUrl);
  for (const citation of input.citations) push(citationHosts, citation.url);
  if (input.jobDescription) {
    // Fetched ATS pages often link to the company's own site in their markdown
    // (e.g. [![Logo](...)](https://careers.tailor.tech/)); use that to identify the domain.
    for (const match of String(input.jobDescription).matchAll(/https?:\/\/[^\s)"'<>\]]+/gi)) {
      push(textHosts, match[0].replace(/[.,;:]+$/, ""));
    }
  }
  const companySlug = input.company ? slugOf(input.company) : "";
  if (companySlug.length >= 3) {
    const prefix = companySlug.slice(0, Math.min(6, companySlug.length));
    const matches = (host: string) => {
      const root = host.split(".")[0] ?? "";
      const labels = host.split(".").map(slugOf).filter((label) => label.length >= 3);
      return (root.length >= 3 && (root.includes(prefix) || companySlug.includes(root.slice(0, Math.min(6, root.length)))))
        || labels.some((label) => label.includes(prefix) || companySlug.includes(label.slice(0, Math.min(6, label.length))));
    };
    const match = jobHosts.find(matches) ?? citationHosts.find(matches) ?? textHosts.find(matches);
    if (match) return match;
  }
  // Only the job's own non-board host is trusted without a company-name match.
  // Citations/text links must match the company, so review sites or random CDNs
  // can never become the employer domain.
  return jobHosts[0] ?? null;
}

export function configuredEnrichmentProviders(config: EnrichmentConfig): string[] {
  const providers: string[] = [];
  if (config.sprouts.apiKey) providers.push("sprouts");
  if (config.hunter.apiKey) providers.push("hunter");
  if (config.monid.apiKey) providers.push("monid");
  return providers;
}

export function pageFetchFallbacks(config: EnrichmentConfig): { firecrawl: PageFetchFallback | null; monid: PageFetchFallback | null } {
  return {
    firecrawl: config.firecrawl.apiKey
      ? { apiKey: config.firecrawl.apiKey, baseUrl: config.firecrawl.baseUrl, timeoutMs: config.timeoutMs }
      : null,
    monid: config.monid.apiKey
      ? { apiKey: config.monid.apiKey, baseUrl: config.monid.baseUrl, timeoutMs: config.timeoutMs }
      : null,
  };
}

/** Some providers return bare hostnames or paths ("stripe.com", "linkedin.com/company/x"). */
function normalizeProfileUrl(value: string | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(trimmed)) return `https://${trimmed}`;
  return trimmed;
}

/** True when a search-result company name credibly matches the company we asked about. */
const COMPANY_GENERIC_TOKENS = new Set([
  "software", "technologies", "technology", "solutions", "group", "inc", "ltd", "llc", "corp",
  "corporation", "company", "the", "and", "limited", "gmbh", "plc",
]);

function companyNamesMatch(candidate: string | null, query: string | null): boolean {
  if (!query) return true;
  if (!candidate) return false;
  const normalized = normalizeName(candidate);
  const queryTokens = normalizeName(query).split(" ").filter((token) => token.length >= 3);
  if (!queryTokens.length) return true;
  const distinctive = queryTokens.filter((token) => !COMPANY_GENERIC_TOKENS.has(token));
  const required = distinctive.length ? distinctive : queryTokens;
  return required.every((token) => normalized.includes(token));
}

function mapFirmographics(record: Record<string, any>, fallback: { name: string | null; domain: string | null }): CompanyFirmographics {
  const r = compactRecord(record);
  const city = firstString(r.city, r.locality);
  const region = firstString(r.state, r.region);
  const country = firstString(r.country);
  const joinedHq = [city, region, country].filter(Boolean).join(", ");
  const domain = firstString(r.domain, r.primary_domain, r.website_domain, fallback.domain);
  const industry = firstString(r.industry, Array.isArray(r.industries) ? r.industries[0] : null, r.sector, r.primary_industry);
  const subIndustry = firstString(r.sub_industry, r.subIndustry);
  const industryLabel = industry && subIndustry && !industry.toLowerCase().includes(subIndustry.toLowerCase())
    ? `${industry} · ${subIndustry}`
    : industry ?? subIndustry;
  const employeeRange = compactRecord(r.employee_range);
  const employeeCount = firstString(r.employee_count, r.employees, r.num_employees, r.headcount, r.size, r.staff_count);
  const formatCount = (value: number) => value.toLocaleString("en-US");
  const rangeText = typeof employeeRange.min === "number" && typeof employeeRange.max === "number"
    ? `${formatCount(employeeRange.min)}–${formatCount(employeeRange.max)}`
    : typeof employeeRange.min === "number"
      ? `${formatCount(employeeRange.min)}+`
      : typeof employeeRange.max === "number"
        ? `up to ${formatCount(employeeRange.max)}`
        : null;
  const formattedCount = employeeCount && /^\d+$/.test(employeeCount) ? formatCount(Number(employeeCount)) : employeeCount;
  const employeeLabel = formattedCount && rangeText
    ? `${formattedCount} (${rangeText})`
    : formattedCount ?? firstString(r.employee_range);
  return {
    name: firstString(r.account_name, r.name, r.company_name, r.organization_name, r.legal_name, fallback.name),
    domain,
    industry: industryLabel,
    employee_count: employeeLabel,
    founded_year: firstString(r.founded_year, r.year_founded, r.founded, r.founding_year),
    headquarters: firstString(r.headquarters, r.hq, r.location, joinedHq || null),
    description: firstString(r.short_description, r.description, r.tagline, r.about, r.summary, r.overview),
    linkedin_url: normalizeProfileUrl(firstString(r.linkedin_url, r.li_url, r.linkedin, r.company_linkedin_url)),
    website: normalizeProfileUrl(firstString(r.website, r.url, r.homepage, domain ? `https://${domain}` : null)),
    sources: [],
  };
}

function mergeMissing(target: CompanyFirmographics, patch: Partial<CompanyFirmographics>): void {
  const keys: Array<keyof CompanyFirmographics> = [
    "name", "domain", "industry", "employee_count", "founded_year", "headquarters", "description", "linkedin_url", "website",
  ];
  for (const key of keys) {
    const existing = target[key];
    const incoming = patch[key];
    if ((existing === null || existing === "") && typeof incoming === "string" && incoming.trim()) {
      (target as any)[key] = incoming.trim();
    }
  }
}

function roleRelevance(role: string | null): number {
  if (!role) return 0;
  const lower = role.toLowerCase();
  let score = 0;
  for (const keyword of ["talent", "recruit", "hiring", "people", "human resources", "founder", "co-founder", "chief executive", "ceo"]) {
    if (lower.includes(keyword)) score += 2;
  }
  if (/\bhr\b/i.test(lower)) score += 2;
  return score;
}

/** A lead is only useful when someone plausibly owns hiring or people decisions. */
function isHiringContact(contact: OutreachContact): boolean {
  return roleRelevance(contact.role) > 0;
}

function hasHiringContact(contacts: OutreachContact[]): boolean {
  return contacts.some(isHiringContact);
}

function contactKeys(contact: OutreachContact): string[] {
  const keys: string[] = [];
  if (contact.linkedin_url) keys.push(`li:${contact.linkedin_url.toLowerCase().replace(/\/+$/, "")}`);
  if (contact.email) keys.push(`em:${contact.email.toLowerCase()}`);
  if (contact.name) keys.push(`nm:${normalizeName(contact.name)}`);
  return keys;
}

function isLinkedInProfileUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    return (host === "linkedin.com" || host.endsWith(".linkedin.com")) && /^\/in\/[^/]+/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

const LEAD_NAME_STOP_WORDS = new Set([
  "linkedin", "log", "login", "sign", "signup", "join", "jobs", "job", "hiring", "recruiter",
  "recruiting", "talent", "people", "search", "profiles", "profile", "view", "home", "feed",
  "company", "companies", "posts", "about", "contact", "sales", "navigator", "premium",
]);

function cleanLeadTitle(value: string): string {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/^\s*(?:sign\s*in|log\s*in|join(?:\s+now)?)\s*[|·•-]\s*/i, "")
    .replace(/\s*[|·•-]\s*linkedin\s*$/i, "")
    .trim();
}

function cleanLeadName(segment: string): string | null {
  const base = segment.replace(/[,|].*$/, "").replace(/\s+/g, " ").trim();
  if (!base) return null;
  const words = base.split(" ");
  if (words.length < 2 || words.length > 4) return null;
  if (words.some((word) => !/^[A-Za-zÀ-ÖØ-öø-ÿ][A-Za-zÀ-ÖØ-öø-ÿ'’.-]*$/.test(word))) return null;
  if (words.some((word) => LEAD_NAME_STOP_WORDS.has(word.toLowerCase().replace(/[^a-z]/g, "")))) return null;
  if (roleRelevance(base) > 0) return null;
  return base;
}

/**
 * Parse a public LinkedIn profile from a search result into a suggested lead.
 * Requires a credible company mention, a person-shaped name and a hiring/people
 * role — otherwise returns null so unrelated profiles are never attached.
 */
export function parseLeadFromSearchResult(result: SearchResult, company: string | null): { name: string; role: string } | null {
  if (!isLinkedInProfileUrl(result.url)) return null;
  const title = cleanLeadTitle(result.title ?? "");
  const snippet = String(result.snippet ?? "").replace(/\s+/g, " ").trim();
  if (!title) return null;

  let segments = title.split(/\s+[-–—|·•]\s+/).map((segment) => segment.trim()).filter(Boolean);
  if (segments.length === 1) {
    // "Jane Doe Talent Lead at BrightSmile" (no separator): take the first two words as the name.
    const words = segments[0].split(/\s+/);
    if (words.length >= 4 && roleRelevance(words.slice(2).join(" ")) > 0) {
      segments = [words.slice(0, 2).join(" "), words.slice(2).join(" ")];
    }
  }
  if (segments.length < 1) return null;
  const name = cleanLeadName(segments[0]);
  if (!name) return null;

  let role = segments.slice(1).find((segment) => roleRelevance(segment) > 0) ?? null;
  if (!role) {
    const snippetParts = snippet.split(/[|·•]|\s+[-–—]\s+/).map((part) => part.trim()).filter(Boolean);
    role = snippetParts.find((part) => part.length <= 90 && roleRelevance(part) > 0) ?? null;
  }
  if (!role) return null;
  // Company evidence must come from the role/snippet, never the person's own
  // name: a surname like "Tailor" must not match a company called Tailor.
  const context = `${segments.slice(1).join(" ")} ${snippet}`;
  if (company && !companyNamesMatch(context, company)) return null;
  return { name, role: role.slice(0, 100) };
}

// ---------------------------------------------------------------------------
// Sprout Data — people search fallback for public hiring contacts
// ---------------------------------------------------------------------------

async function sproutPeopleEnrichment(
  config: EnrichmentConfig,
  input: { company: string | null; domain: string | null },
  existing: OutreachContact[],
  fetchImpl: FetchLike,
  notices: string[],
  used: Set<string>,
): Promise<OutreachContact[]> {
  const cfg = config.sprouts;
  if (!cfg.apiKey) return [];
  const company = input.company?.trim() ?? null;
  if (!company && !input.domain) return [];
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const limit = Math.min(25, Math.max(5, config.maxContacts * 2));
  try {
    const body: Record<string, unknown> = {
      category: "person",
      mode: "fast",
      query: company
        ? `talent acquisition, recruiting or hiring manager at ${company}`
        : "talent acquisition, recruiting or hiring manager",
      fields: ["contact_name", "title", "linkedin_url", "account_name", "location", "seniority"],
      limit,
    };
    if (input.domain) body.include_domains = [input.domain];
    const response = await fetchImpl(`${base}/v1/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-API-Key": cfg.apiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!response.ok) throw new Error(`Sprout Data HTTP ${response.status}`);
    const payload = await response.json();
    const rows = Array.isArray(payload?.results) ? payload.results : [];
    const seen = new Set(existing.flatMap(contactKeys));
    const leads: OutreachContact[] = [];
    for (const row of rows) {
      if (leads.length >= config.maxContacts) break;
      if (!row || typeof row !== "object") continue;
      const name = firstString(row.contact_name, row.full_name, row.name);
      const role = firstString(row.title, row.job_title, row.position);
      if (!name || !role || roleRelevance(role) <= 0) continue;
      const rowCompany = firstString(row.account_name, row.company_name, row.company);
      if (company && rowCompany && !companyNamesMatch(rowCompany, company)) continue;
      // Without a domain filter or a matching company on the row, there is no
      // credible evidence the person works at the company we asked about.
      if (company && !rowCompany && !input.domain) continue;
      const rawLinkedin = normalizeProfileUrl(firstString(row.linkedin_url, row.linkedin));
      const linkedin = rawLinkedin && /linkedin\.com\//i.test(rawLinkedin) ? rawLinkedin : null;
      const nameKey = `nm:${normalizeName(name)}`;
      const key = linkedin ? `li:${linkedin.toLowerCase().replace(/\/+$/, "")}` : nameKey;
      if (seen.has(key) || seen.has(nameKey)) continue;
      seen.add(key);
      seen.add(nameKey);
      leads.push({
        name,
        role,
        company: rowCompany ?? company,
        email: null,
        email_status: "not_found",
        email_confidence: null,
        linkedin_url: linkedin,
        phone: null,
        source: "sprouts",
        source_url: linkedin ?? `https://sproutsdata.ai`,
        caveat: "Public professional profile suggested by Sprout Data people search. No email found yet — verify before sending. Xeera never contacts anyone automatically.",
      });
    }
    if (leads.length) used.add("sprouts");
    return leads;
  } catch (error) {
    notices.push(`Sprout Data people search failed: ${error instanceof Error ? error.message : "request failed"}.`);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Sprout Data — company records / firmographics
// ---------------------------------------------------------------------------

async function sproutCompanyEnrichment(
  config: EnrichmentConfig,
  input: { company: string | null; domain: string | null },
  fetchImpl: FetchLike,
  notices: string[],
  used: Set<string>,
): Promise<CompanyFirmographics | null> {
  const cfg = config.sprouts;
  if (!cfg.apiKey) return null;
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json", "X-API-Key": cfg.apiKey };
  const post = async (path: string, body: unknown): Promise<any> => {
    const response = await fetchImpl(`${base}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!response.ok) throw new Error(`Sprout Data HTTP ${response.status}`);
    return response.json();
  };
  try {
    let record: Record<string, any> | null = null;
    const lookupValue = input.domain ?? input.company;
    if (lookupValue) {
      const lookup = await post("/v1/entities/companies", { by: input.domain ? "domain" : "name", ids: [lookupValue] });
      const results = Array.isArray(lookup?.results) ? lookup.results : [];
      const matches = results.flatMap((entry: any) => (Array.isArray(entry?.matches) ? entry.matches : []));
      const match = matches.find((item: any) => item && typeof item === "object");
      if (match) record = compactRecord(match);
    }
    if (!record && input.company) {
      // Search fallback only: keep the best row whose name credibly matches the
      // company we asked about, so an unrelated top hit is never attached.
      const search = await post("/v1/search", { category: "company", query: input.company, limit: 3, mode: "fast" });
      const rows = Array.isArray(search?.results) ? search.results : [];
      const expectedDomain = input.domain?.toLowerCase().replace(/^www\./, "") ?? null;
      const row = rows.find((item: any) => {
        if (!item || typeof item !== "object") return false;
        if (!companyNamesMatch(firstString(item.account_name, item.name, item.legal_name), input.company)) return false;
        if (!expectedDomain) return true;
        // With a known domain, a same-named company elsewhere is a different company.
        const rowDomain = (
          firstString(item.domain, item.primary_domain, item.website_domain)?.toLowerCase().replace(/^www\./, "")
          ?? hostOf(firstString(item.website))
          ?? ""
        );
        return rowDomain === expectedDomain;
      });
      if (row) record = compactRecord(row);
    }
    if (!record || Object.keys(record).length === 0) {
      notices.push(`Sprout Data had no company record for ${input.company ?? input.domain ?? "this company"}.`);
      return null;
    }
    used.add("sprouts");
    const firmographics = mapFirmographics(record, { name: input.company, domain: input.domain });
    firmographics.sources.push({
      provider: "sprouts",
      url: firmographics.website ?? (firmographics.domain ? `https://${firmographics.domain}` : "https://api.sproutsdata.ai"),
      fetched_at: nowIso(),
    });
    return firmographics;
  } catch (error) {
    notices.push(`Sprout Data enrichment failed: ${error instanceof Error ? error.message : "request failed"}.`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Hunter — domain search for public professional contacts
// ---------------------------------------------------------------------------

async function hunterEnrichment(
  config: EnrichmentConfig,
  input: { company: string | null; domain: string | null },
  fetchImpl: FetchLike,
  notices: string[],
  used: Set<string>,
): Promise<{ firmographics: CompanyFirmographics | null; contacts: OutreachContact[] }> {
  const cfg = config.hunter;
  if (!cfg.apiKey) return { firmographics: null, contacts: [] };
  if (!input.domain) {
    notices.push("Hunter email search skipped: no company domain could be determined from the job or research pages.");
    return { firmographics: null, contacts: [] };
  }
  const base = cfg.baseUrl.replace(/\/+$/, "");
  try {
    const url = new URL(`${base}/domain-search`);
    url.searchParams.set("domain", input.domain);
    url.searchParams.set("api_key", cfg.apiKey);
    // Hunter's default page size is 10 emails. Asking for more (e.g. limit=20)
    // returns HTTP 400 pagination_error on Free/starter plans, so use the default.
    const response = await fetchImpl(url.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
    if (!response.ok) throw new Error(`Hunter HTTP ${response.status}`);
    const body = await response.json();
    const data = compactRecord(body?.data);
    used.add("hunter");

    let firmographics: CompanyFirmographics | null = null;
    const organization = compactRecord(data.organization);
    if (Object.keys(organization).length) {
      firmographics = mapFirmographics(
        { ...organization, domain: organization.domain ?? input.domain, website: organization.website ?? `https://${input.domain}` },
        { name: input.company, domain: input.domain },
      );
      firmographics.sources.push({ provider: "hunter", url: `https://hunter.io/search/${input.domain}`, fetched_at: nowIso() });
    }

    const rows = Array.isArray(data.emails) ? data.emails : [];
    const contacts: OutreachContact[] = [];
    for (const row of rows.slice(0, 100)) {
      const email = firstString(row?.value);
      if (!email || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) continue;
      const name = [firstString(row?.first_name), firstString(row?.last_name)].filter(Boolean).join(" ").trim() || null;
      const rawConfidence = row?.confidence;
      const confidence = typeof rawConfidence === "number"
        ? rawConfidence
        : typeof rawConfidence === "string" && Number.isFinite(Number(rawConfidence))
          ? Number(rawConfidence)
          : null;
      const sources = Array.isArray(row?.sources) ? row.sources : [];
      const sourceUrl = firstString(sources[0]?.uri, sources[0]?.url);
      contacts.push({
        name,
        role: firstString(row?.position, row?.title),
        company: firmographics?.name ?? input.company,
        email,
        email_status: "found",
        email_confidence: confidence,
        linkedin_url: firstString(row?.linkedin, row?.linkedin_url),
        phone: firstString(row?.phone_number, row?.phone),
        source: "hunter",
        source_url: sourceUrl && /^https?:\/\//i.test(sourceUrl) ? sourceUrl : `https://hunter.io/search/${input.domain}`,
        caveat: `Suggested public professional contact from Hunter${confidence !== null ? ` (${confidence}% confidence)` : ""}. Verify before sending — Xeera never contacts anyone automatically.`,
      });
    }
    contacts.sort((a, b) => roleRelevance(b.role) - roleRelevance(a.role) || (b.email_confidence ?? 0) - (a.email_confidence ?? 0));
    return { firmographics, contacts };
  } catch (error) {
    notices.push(`Hunter enrichment failed: ${error instanceof Error ? error.message : "request failed"}.`);
    return { firmographics: null, contacts: [] };
  }
}

// ---------------------------------------------------------------------------
// Monid.ai — free-tier people search + LinkedIn/email enrichment
// ---------------------------------------------------------------------------

async function monidRun(
  config: EnrichmentConfig,
  provider: string,
  endpoint: string,
  input: Record<string, unknown>,
  fetchImpl: FetchLike,
): Promise<any> {
  const cfg = config.monid;
  if (!cfg.apiKey) throw new Error("Monid is not configured");
  const base = cfg.baseUrl.replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${cfg.apiKey}`, "X-Monid-Client": "xeera-research" };
  const response = await fetchImpl(`${base}/v1/run`, {
    method: "POST",
    headers,
    body: JSON.stringify({ provider, endpoint, input }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!response.ok) throw new Error(`Monid HTTP ${response.status}`);
  const run = await response.json().catch(() => null);
  let output = run?.output;
  if (!output && run?.runId) {
    for (let attempt = 0; attempt < 10 && !output; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      const detailResponse = await fetchImpl(`${base}/v1/runs/${encodeURIComponent(run.runId)}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${cfg.apiKey}`, Accept: "application/json", "X-Monid-Client": "xeera-research" },
        signal: AbortSignal.timeout(config.timeoutMs),
      });
      const detail = await detailResponse.json().catch(() => null);
      if (detail?.status === "COMPLETED") output = detail.output;
      else if (["FAILED", "BLOCKED", "STOPPED", "TIMED_OUT"].includes(detail?.status)) throw new Error(`Monid run ${detail.status}`);
    }
  }
  if (!output) throw new Error("Monid run did not finish");
  return output;
}

async function monidEnrichment(
  config: EnrichmentConfig,
  input: { company: string | null; domain: string | null },
  existing: OutreachContact[],
  fetchImpl: FetchLike,
  notices: string[],
  used: Set<string>,
): Promise<OutreachContact[]> {
  const cfg = config.monid;
  if (!cfg.apiKey) return existing;
  const contacts = existing.map((contact) => ({ ...contact }));
  const limit = config.maxContacts;
  const seen = new Set(contacts.flatMap(contactKeys));

  // 1) No hiring-relevant contact yet? Fall back to Monid's free people search.
  // Runs when Hunter failed, was not configured, or only returned unrelated roles.
  if (!hasHiringContact(contacts) && input.company) {
    try {
      const output = await monidRun(
        config,
        "sft",
        "/free/people/search-by-description",
        { body: { description: `talent acquisition, recruiting or hiring contacts at ${input.company}`, limit } },
        fetchImpl,
      );
      const people = Array.isArray(output?.people) ? output.people : [];
      let added = 0;
      for (const person of people) {
        if (added >= limit) break;
        const personCompany = firstString(person?.company);
        if (input.company && (!personCompany || !companyNamesMatch(personCompany, input.company))) continue;
        const linkedin = firstString(person?.linkedinUrl, person?.linkedin_url);
        const name = firstString(person?.name);
        const role = firstString(person?.title, person?.headline);
        const key = linkedin
          ? `li:${linkedin.toLowerCase().replace(/\/+$/, "")}`
          : name
            ? `nm:${normalizeName(name)}`
            : null;
        if (key && seen.has(key)) continue;
        contacts.push({
          name,
          role,
          company: personCompany ?? input.company,
          email: null,
          email_status: "not_found",
          email_confidence: null,
          linkedin_url: linkedin,
          phone: null,
          source: "monid",
          source_url: linkedin,
          caveat: "Public professional profile suggested by Monid's free people search. No email found yet — verify before sending. Xeera never contacts anyone automatically.",
        });
        if (key) seen.add(key);
        if (name) seen.add(`nm:${normalizeName(name)}`);
        added += 1;
      }
      if (added > 0) used.add("monid");
    } catch (error) {
      notices.push(`Monid people search failed: ${error instanceof Error ? error.message : "request failed"}.`);
    }
  }

  // 2) Fill missing work emails for named contacts (free people enrich).
  let emailLookups = 0;
  for (const contact of contacts) {
    if (emailLookups >= 2) break;
    if (contact.email || !contact.name || !input.domain) continue;
    const parts = contact.name.split(/\s+/).filter(Boolean);
    if (parts.length < 2) continue;
    try {
      const output = await monidRun(
        config,
        "sft",
        "/free/people/enrich",
        { body: { firstName: parts[0], lastName: parts.slice(1).join(" "), companyDomain: input.domain } },
        fetchImpl,
      );
      const person = compactRecord(output?.person ?? output);
      const email = firstString(output?.email, output?.workEmail, output?.work_email, person.email, person.work_email);
      if (email && /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(email)) {
        contact.email = email;
        const verified = output?.verified === true || person.verified === true || output?.email_status === "verified";
        contact.email_status = verified ? "verified" : "found";
        const confidence = output?.confidence ?? person.confidence;
        contact.email_confidence = typeof confidence === "number" ? confidence : null;
        contact.caveat = `${contact.caveat} Work email suggested via Monid's free people enrichment — verify before sending.`;
        used.add("monid");
      }
      emailLookups += 1;
    } catch (error) {
      notices.push(`Monid email enrichment skipped for ${contact.name}: ${error instanceof Error ? error.message : "request failed"}.`);
      emailLookups += 1;
    }
  }

  // 3) Fill missing profile details from a public LinkedIn URL (free LinkedIn enrich).
  let profileLookups = 0;
  for (const contact of contacts) {
    if (profileLookups >= 2) break;
    if (!contact.linkedin_url || !/linkedin\.com\//i.test(contact.linkedin_url)) continue;
    if (contact.name && contact.role) continue;
    try {
      const output = await monidRun(config, "sft", "/free/linkedin/enrich", { body: { url: contact.linkedin_url } }, fetchImpl);
      const profile = compactRecord(output?.profile ?? output);
      const name = firstString(profile.name);
      const role = firstString(profile.title, profile.headline);
      if (name && !contact.name) contact.name = name;
      if (role && !contact.role) contact.role = role;
      contact.caveat = `${contact.caveat} Profile details enriched via Monid (free LinkedIn profile lookup).`;
      used.add("monid");
      profileLookups += 1;
    } catch (error) {
      notices.push(`Monid LinkedIn enrichment skipped for ${contact.name ?? "a contact"}: ${error instanceof Error ? error.message : "request failed"}.`);
      profileLookups += 1;
    }
  }

  // Do not slice here: enrichCompanyResearch ranks all contacts (including
  // fallback people) before applying maxContacts, so fallback leads are never
  // dropped just because an earlier provider filled the cap.
  return contacts;
}

// ---------------------------------------------------------------------------
// Web search — last-resort public profile fallback for hiring leads
// ---------------------------------------------------------------------------

async function webSearchLeads(
  input: { company: string | null },
  searchProvider: SearchProvider,
  existing: OutreachContact[],
  limit: number,
  notices: string[],
  used: Set<string>,
): Promise<OutreachContact[]> {
  const company = input.company?.trim();
  if (!company) return [];
  const queries = [
    `"${company}" (recruiter OR "talent acquisition" OR "hiring manager" OR "people operations") site:linkedin.com/in`,
    `${company} hiring manager OR recruiter OR "talent acquisition" site:linkedin.com/in`,
  ];
  const seen = new Set(existing.flatMap(contactKeys));
  const leads: OutreachContact[] = [];
  let failureNoticed = false;
  for (const query of queries) {
    if (leads.length >= limit) break;
    let results: SearchResult[] = [];
    try {
      results = await searchProvider.search(query, { maxResults: 8 });
    } catch (error) {
      if (!failureNoticed) {
        notices.push(`Web search lead fallback failed: ${error instanceof Error ? error.message : "request failed"}.`);
        failureNoticed = true;
      }
      continue;
    }
    for (const result of results) {
      if (leads.length >= limit) break;
      const parsed = parseLeadFromSearchResult(result, company);
      if (!parsed) continue;
      const linkedinUrl = result.url;
      const key = `li:${linkedinUrl.toLowerCase().replace(/\/+$/, "")}`;
      const nameKey = `nm:${normalizeName(parsed.name)}`;
      if (seen.has(key) || seen.has(nameKey)) continue;
      seen.add(key);
      seen.add(nameKey);
      leads.push({
        name: parsed.name,
        role: parsed.role,
        company,
        email: null,
        email_status: "not_found",
        email_confidence: null,
        linkedin_url: linkedinUrl,
        phone: null,
        source: "web_search",
        source_url: linkedinUrl,
        caveat: `Public professional profile suggested by ${searchProvider.name} search results for ${company}. No email found yet — verify before sending. Xeera never contacts anyone automatically.`,
      });
    }
  }
  if (leads.length) used.add(searchProvider.name);
  return leads;
}

/**
 * Enrich company research with firmographics and suggested outreach contacts.
 * Returns null when no enrichment provider is configured.
 *
 * Lead finding falls back automatically: Hunter → Monid people search → Sprout Data people search (`POST /v1/search` category `person`, scoped by company domain) → configured web search provider, stopping as soon as a hiring-relevant lead is found. Provider failures become notices and never abort the chain.
 */
export async function enrichCompanyResearch(input: {
  config: EnrichmentConfig;
  company: string | null;
  jobUrl: string | null;
  citations: Citation[];
  /** Listing text; links inside it help identify the company's real domain. */
  jobDescription?: string | null;
  fetchImpl?: FetchLike;
  /** Configured web search provider, used only when no hiring lead is found yet. */
  searchProvider?: SearchProvider | null;
}): Promise<OutreachEnrichment | null> {
  const configured = configuredEnrichmentProviders(input.config);
  const leadSources = input.searchProvider ? [...new Set([...configured, input.searchProvider.name])] : configured;
  if (!leadSources.length) return null;
  const fetchImpl = input.fetchImpl ?? fetch;
  const notices: string[] = [];
  const used = new Set<string>();
  const domain = deriveCompanyDomain({
    company: input.company,
    jobUrl: input.jobUrl,
    citations: input.citations,
    jobDescription: input.jobDescription ?? null,
  });

  let firmographics = await sproutCompanyEnrichment(input.config, { company: input.company, domain }, fetchImpl, notices, used);
  const hunter = await hunterEnrichment(input.config, { company: input.company, domain: firmographics?.domain ?? domain }, fetchImpl, notices, used);
  if (hunter.firmographics) {
    if (!firmographics) {
      firmographics = hunter.firmographics;
    } else {
      mergeMissing(firmographics, hunter.firmographics);
      firmographics.sources.push(...hunter.firmographics.sources);
    }
  }

  let contacts = hunter.contacts.slice(0, input.config.maxContacts);
  contacts = await monidEnrichment(
    input.config,
    { company: input.company, domain: firmographics?.domain ?? domain },
    contacts,
    fetchImpl,
    notices,
    used,
  );

  // Next fallback: Sprout Data people search (paid per row, so only when the
  // free/cheaper sources above produced no hiring lead).
  if (!hasHiringContact(contacts)) {
    const sproutLeads = await sproutPeopleEnrichment(
      input.config,
      { company: input.company, domain: firmographics?.domain ?? domain },
      contacts,
      fetchImpl,
      notices,
      used,
    );
    contacts = [...contacts, ...sproutLeads];
  }

  // Last-resort fallback: contact databases failed or had no hiring lead.
  if (!hasHiringContact(contacts) && input.searchProvider) {
    const webLeads = await webSearchLeads(
      { company: input.company },
      input.searchProvider,
      contacts,
      input.config.maxContacts,
      notices,
      used,
    );
    contacts = [...contacts, ...webLeads];
  }

  if (!firmographics && contacts.length === 0 && notices.length === 0 && configured.length > 0) {
    notices.push("Enrichment providers were configured but returned no company profile or contacts.");
  }

  const rankedContacts = [...contacts].sort(
    (a, b) =>
      roleRelevance(b.role) - roleRelevance(a.role) ||
      (b.email_confidence ?? 0) - (a.email_confidence ?? 0) ||
      Number(Boolean(b.email)) - Number(Boolean(a.email)),
  );
  const hiringContacts = rankedContacts.filter((contact) => roleRelevance(contact.role) > 0);
  const decision_makers = hiringContacts.slice(0, 3);
  if (!decision_makers.length) {
    notices.push("No public hiring decision-maker was found; the pitch is addressed to the hiring team.");
  }

  return {
    generated_at: nowIso(),
    company: firmographics,
    contacts: rankedContacts.slice(0, input.config.maxContacts),
    decision_makers,
    providers_configured: configured,
    providers_used: [...used],
    notices,
    disclosure:
      "Outreach enrichment is compiled from the configured providers listed here. Suggested contacts, including the top decision-makers, are public professional profiles or email-provider suggestions, not verified consent — confirm before contacting anyone. Xeera never contacts anyone automatically.",
  };
}
