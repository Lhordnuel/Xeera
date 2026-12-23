/**
 * Candidate briefs are written in free-form chat ("i am looking for a software
 * engineering role in san fransico", "hybrid and open to relocate", "mid level
 * 4years of experince"). Job-board queries need a clean role phrase and a real
 * place name, so this module turns conversational answers into a deterministic
 * search brief without asking the candidate to re-type anything.
 */

export type SeniorityLevel = "intern" | "junior" | "mid" | "senior" | "lead";

export interface SearchBrief {
  /** Clean role phrase used in board/web queries, e.g. "Software Engineer". */
  role: string;
  /** Canonical city name found in the role or location text, or "". */
  location: string;
  remote: boolean;
  hybrid: boolean;
  relocate: boolean;
  skills: string[];
  seniority: SeniorityLevel | null;
  years: number | null;
}

const CITY_ALIASES: Array<[string, string[]]> = [
  ["San Francisco", ["san francisco", "san francisco bay area", "sf bay area", "san fran", "sf", "sfo"]],
  ["New York", ["new york", "new york city", "nyc", "manhattan", "brooklyn"]],
  ["London", ["london", "greater london"]],
  ["Lagos", ["lagos"]],
  ["Abuja", ["abuja"]],
  ["Port Harcourt", ["port harcourt"]],
  ["Berlin", ["berlin"]],
  ["Paris", ["paris"]],
  ["Amsterdam", ["amsterdam"]],
  ["Dublin", ["dublin"]],
  ["Toronto", ["toronto"]],
  ["Vancouver", ["vancouver"]],
  ["Austin", ["austin"]],
  ["Seattle", ["seattle"]],
  ["Boston", ["boston"]],
  ["Chicago", ["chicago"]],
  ["Los Angeles", ["los angeles", "la"]],
  ["Denver", ["denver"]],
  ["Atlanta", ["atlanta"]],
  ["Miami", ["miami"]],
  ["Dallas", ["dallas"]],
  ["Houston", ["houston"]],
  ["Phoenix", ["phoenix"]],
  ["San Diego", ["san diego"]],
  ["San Jose", ["san jose"]],
  ["Sunnyvale", ["sunnyvale"]],
  ["Palo Alto", ["palo alto"]],
  ["Mountain View", ["mountain view"]],
  ["Menlo Park", ["menlo park"]],
  ["Oakland", ["oakland"]],
  ["Sacramento", ["sacramento"]],
  ["Washington", ["washington dc", "washington, dc", "dc"]],
  ["Philadelphia", ["philadelphia", "philly"]],
  ["Portland", ["portland"]],
  ["Salt Lake City", ["salt lake city"]],
  ["Nashville", ["nashville"]],
  ["Raleigh", ["raleigh", "research triangle"]],
  ["Pune", ["pune"]],
  ["Bengaluru", ["bengaluru", "bangalore"]],
  ["Hyderabad", ["hyderabad"]],
  ["Mumbai", ["mumbai", "bombay"]],
  ["Delhi", ["new delhi", "delhi", "gurgaon", "gurugram", "noida"]],
  ["Chennai", ["chennai"]],
  ["Singapore", ["singapore"]],
  ["Sydney", ["sydney"]],
  ["Melbourne", ["melbourne"]],
  ["Tokyo", ["tokyo"]],
  ["Seoul", ["seoul"]],
  ["Zurich", ["zurich", "zürich"]],
  ["Geneva", ["geneva"]],
  ["Stockholm", ["stockholm"]],
  ["Copenhagen", ["copenhagen"]],
  ["Oslo", ["oslo"]],
  ["Helsinki", ["helsinki"]],
  ["Madrid", ["madrid"]],
  ["Barcelona", ["barcelona"]],
  ["Lisbon", ["lisbon"]],
  ["Milan", ["milan"]],
  ["Rome", ["rome"]],
  ["Munich", ["munich"]],
  ["Frankfurt", ["frankfurt"]],
  ["Hamburg", ["hamburg"]],
  ["Warsaw", ["warsaw"]],
  ["Prague", ["prague"]],
  ["Vienna", ["vienna"]],
  ["Brussels", ["brussels"]],
  ["Dubai", ["dubai"]],
  ["Abu Dhabi", ["abu dhabi"]],
  ["Tel Aviv", ["tel aviv"]],
  ["Cape Town", ["cape town"]],
  ["Johannesburg", ["johannesburg"]],
  ["Nairobi", ["nairobi"]],
  ["Accra", ["accra"]],
  ["Cairo", ["cairo"]],
  ["Mexico City", ["mexico city", "cdmx"]],
  ["Sao Paulo", ["sao paulo", "são paulo"]],
  ["Buenos Aires", ["buenos aires"]],
  ["Bogota", ["bogota", "bogotá"]],
  ["Santiago", ["santiago"]],
  ["Lima", ["lima"]],
  ["Manila", ["manila"]],
  ["Jakarta", ["jakarta"]],
  ["Kuala Lumpur", ["kuala lumpur"]],
  ["Bangkok", ["bangkok"]],
  ["Ho Chi Minh City", ["ho chi minh city", "ho chi minh", "saigon", "saigon"]],
  ["Hanoi", ["hanoi"]],
  ["Hong Kong", ["hong kong"]],
  ["Taipei", ["taipei"]],
  ["Beijing", ["beijing"]],
  ["Shanghai", ["shanghai"]],
  ["Shenzhen", ["shenzhen"]],
];

const ROLE_WORDS =
  /\b(?:engineer|engineering|developer|development|designer|design|manager|management|analyst|analytics|scientist|science|executive|consultant|architect|administrator|specialist|director|officer|representative|coordinator|technician|writer|editor|accountant|recruiter|marketer|researcher|associate|intern|sales|marketing|operations|product|support|finance|nurse|driver|teacher|lawyer|counsel)\b/i;

const LEADING_FILLER_RE =
  /^(?:(?:hi|hello|hey)[,!\s]+)?(?:(?:i\s*(?:am|'m|’m)|i'm|im|i)\s+(?:currently\s+|really\s+|just\s+)?)?(?:(?:am\s+)?(?:looking|searching|hunting|applying|hoping)\s+(?:for|to\s+find|to\s+get|to\s+land)?\s*|(?:looking|searching|hunting)\s+(?:for|to)\s+(?:find\s+|get\s+)?|(?:seeking|want(?:ing)?|need(?:ing)?|find(?:ing)?|open\s+to|interested\s+in|apply(?:ing)?\s+(?:for|to))\s*)?(?:a|an|the|some|any|new|full[- ]time|part[- ]time)\s+/i;

const TRAILING_ROLE_NOUN_RE =
  /\s+(?:role|roles|position|positions|job|jobs|opening|openings|opportunity|opportunities|vacancy|vacancies|posting|postings|work|career|careers|gig|gigs)$/i;

const MID_FILLER_RE = /^(?:mid[- ]?level|midlevel|entry[- ]?level|entrylevel|intermediate)\s+/i;

const WORD_SUFFIX_MAP: Array<[RegExp, string]> = [
  [/\bengineering$/, "engineer"],
  [/\bdevelopment$/, "developer"],
  [/\bdesign$/, "designer"],
  [/\bmanagement$/, "manager"],
  [/\banalytics$/, "analyst"],
  [/\bscience$/, "scientist"],
  [/\bconsulting$/, "consultant"],
  [/\badministration$/, "administrator"],
];

const PHRASE_FIXES: Array<[RegExp, string]> = [
  [/\bsoftware engineering\b/g, "software engineer"],
  [/\bsoftware development\b/g, "software developer"],
  [/\bfull[- ]?stack\b/g, "full stack"],
  [/\bfront[- ]?end\b/g, "frontend"],
  [/\bback[- ]?end\b/g, "backend"],
  [/\bdev[ -]?ops\b/g, "devops"],
  [/\bsite reliability\b/g, "site reliability"],
  [/\bquality assurance\b/g, "qa"],
  [/\buser experience\b/g, "ux"],
  [/\buser interface\b/g, "ui"],
  [/\bmachine learning\b/g, "machine learning"],
  [/\bdata analytics\b/g, "data analyst"],
];

const TITLE_MINOR_WORDS = new Set(["and", "or", "of", "for", "in", "at", "the", "a", "an"]);
const TITLE_ACRONYMS: Record<string, string> = {
  qa: "QA", ux: "UX", ui: "UI", ai: "AI", ml: "ML", ios: "iOS", devops: "DevOps",
  api: "API", sre: "SRE", hr: "HR", pr: "PR", seo: "SEO", cto: "CTO", vp: "VP",
};

function titleCasePhrase(value: string): string {
  return value
    .split(/\s+/)
    .filter(Boolean)
    .map((word, index) => {
      const lower = word.toLowerCase();
      if (TITLE_ACRONYMS[lower]) return TITLE_ACRONYMS[lower];
      if (index > 0 && TITLE_MINOR_WORDS.has(lower)) return lower;
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

/** Turn a free-form role sentence into one clean role phrase for search. */
export function normalizeRoleTitle(raw: string | null | undefined): string {
  if (!raw) return "";
  let text = String(raw).toLowerCase().replace(/[\r\n]+/g, " ").replace(/[“”"]/g, " ").replace(/’/g, "'").replace(/\s+/g, " ").trim();
  if (!text) return "";
  // Strip leading filler repeatedly ("i am looking for a ...", "looking for ...").
  for (let pass = 0; pass < 4; pass += 1) {
    const next = text.replace(LEADING_FILLER_RE, "").trim();
    if (next === text) break;
    text = next;
  }
  // Cut context clauses ("... role in San Francisco", "... at a SaaS company", "... for a fintech").
  // Choose the earliest separator in the text, not the first in this list.
  const separators = [" based in ", " located in ", " open to ", " in ", " at ", " near ", " around ", " within ", " for ", " that ", " which ", " where ", " with ", ", ", "; "];
  let cutIndex = -1;
  for (const separator of separators) {
    const index = text.indexOf(separator);
    if (index <= 0 || (cutIndex >= 0 && index >= cutIndex)) continue;
    const left = text.slice(0, index).trim();
    if (left.split(/\s+/).length >= 1 && (ROLE_WORDS.test(left) || left.split(/\s+/).length >= 2)) cutIndex = index;
  }
  if (cutIndex > 0) text = text.slice(0, cutIndex).trim();
  text = text.replace(/[^a-z0-9+#./& -]/g, " ").replace(/\s+/g, " ").trim();
  text = text.replace(MID_FILLER_RE, "").trim();
  for (let pass = 0; pass < 3; pass += 1) {
    const next = text.replace(TRAILING_ROLE_NOUN_RE, "").trim();
    if (next === text) break;
    text = next;
  }
  for (const [pattern, replacement] of PHRASE_FIXES) text = text.replace(pattern, replacement);
  for (const [pattern, replacement] of WORD_SUFFIX_MAP) text = text.replace(pattern, replacement);
  // Keep a searchable phrase: at most 5 meaningful words, filler first/last removed.
  const words = text.split(/\s+/).filter((word) => word.length > 0 && word !== "a" && word !== "an" && word !== "the");
  while (words.length > 5) words.pop();
  const cleaned = words.join(" ").trim();
  if (!cleaned) return "";
  return titleCasePhrase(cleaned);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

/** Canonical city name for free text, including common typos ("san fransico"). */
export function findCityInText(raw: string | null | undefined): string {
  if (!raw) return "";
  const text = ` ${String(raw).toLowerCase().replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim()} `;
  if (text.trim().length < 2) return "";
  for (const [canonical, aliases] of CITY_ALIASES) {
    for (const alias of aliases) {
      if (text.includes(` ${alias} `)) return canonical;
    }
  }
  // Fuzzy match only multi-word aliases for common misspellings ("san fransico").
  // Single-word aliases would turn "settle" into Seattle or "parish" into Paris.
  const words = text.trim().split(" ");
  for (const [canonical, aliases] of CITY_ALIASES) {
    for (const alias of aliases) {
      if (!alias.includes(" ") || alias.length < 6) continue;
      const aliasWords = alias.split(" ");
      const maxDistance = aliasWords.join("").length <= 8 ? 1 : 2;
      for (let i = 0; i + aliasWords.length <= words.length; i += 1) {
        const chunk = words.slice(i, i + aliasWords.length);
        const candidate = chunk.join(" ");
        if (candidate === alias) return canonical;
        if (chunk.some((word) => word.length < 3)) continue;
        if (levenshtein(candidate, alias) <= maxDistance) return canonical;
      }
    }
  }
  return "";
}

function yearsFromText(text: string): number | null {
  const match = /(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\b/i.exec(text);
  if (!match) return null;
  const years = Number(match[1]);
  return Number.isFinite(years) && years >= 0 && years <= 50 ? years : null;
}

function levelFromText(text: string): SeniorityLevel | null {
  if (!text) return null;
  if (/\b(?:lead|staff|principal|head\s+of|director|vp|chief)\b/i.test(text)) return "lead";
  if (/\b(?:senior|sr\.?)\b/i.test(text)) return "senior";
  if (/\b(?:mid[- ]?level|midlevel|intermediate)\b/i.test(text)) return "mid";
  if (/\b(?:junior|jr\.?|entry[- ]?level|new\s+grad|graduate)\b/i.test(text)) return "junior";
  if (/\b(?:intern|internship)\b/i.test(text)) return "intern";
  return null;
}

/** Candidate seniority from their own words; years break ties when no level word is given. */
export function deriveSeniority(seniority: string | null | undefined, desiredRole: string | null | undefined): { seniority: SeniorityLevel | null; years: number | null } {
  const seniorityText = String(seniority ?? "");
  const roleText = String(desiredRole ?? "");
  const years = yearsFromText(seniorityText) ?? yearsFromText(roleText);
  let level = levelFromText(seniorityText);
  if (!level) {
    // Only the leading level adjective of the desired role counts ("Senior Account Executive", not "manager" tools).
    const leading = /^\s*(?:(?:i\s+am\s+|i'm\s+|i’m\s+)?(?:a|an|looking for a|seeking a)?\s*)?((?:[a-z]+\s+){0,2})/i.exec(roleText)?.[1] ?? "";
    level = levelFromText(leading);
  }
  if (!level && years !== null) {
    if (years >= 8) level = "lead";
    else if (years >= 5) level = "senior";
    else if (years >= 2) level = "mid";
    else level = "junior";
  }
  return { seniority: level, years };
}

/** Normalise free-form skills into short, non-conversational terms. */
export function normalizeSkills(raw: string | string[] | null | undefined): string[] {
  const chunks = Array.isArray(raw) ? raw : String(raw ?? "").split(/[,;/\n]+/);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const chunk of chunks) {
    for (const part of String(chunk).split(/[,;/\n]+|\s+\band\b\s+/i)) {
      const clean = part.replace(/\s+/g, " ").replace(/^[\s•*-]+|[\s.;]+$/g, "").trim();
      if (clean.length < 2 || clean.length > 40) continue;
      if (clean.split(/\s+/).length > 5) continue;
      if (/^(?:i am|i'm|looking|im\b)/i.test(clean)) continue;
      const key = clean.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(clean);
    }
  }
  return out.slice(0, 8);
}

export interface SearchBriefInput {
  desiredRole?: string | null;
  locations?: string | null;
  seniority?: string | null;
  skills?: string | string[] | null;
  extraSkills?: string[];
}

/** Deterministic search brief from the candidate's conversational intake answers. */
export function deriveSearchBrief(input: SearchBriefInput): SearchBrief {
  const roleRaw = String(input.desiredRole ?? "");
  const locationsText = String(input.locations ?? "");
  const combinedText = `${locationsText} ${roleRaw}`;
  const remote = /\b(?:remote|wfh|work\s+from\s+home)\b/i.test(combinedText);
  const hybrid = /\bhybrid\b/i.test(combinedText);
  const relocate = /\b(?:relocat\w*|open\s+to\s+(?:move|moving|relocation)|willing\s+to\s+move|anywhere)\b/i.test(combinedText);
  const location = findCityInText(locationsText) || findCityInText(roleRaw);
  const { seniority, years } = deriveSeniority(input.seniority, roleRaw);
  const role = normalizeRoleTitle(roleRaw) || (input.extraSkills?.length ? normalizeRoleTitle(input.extraSkills.slice(0, 2).join(" ")) : "") || "Jobs";
  const skills = normalizeSkills([
    ...normalizeSkills(input.skills),
    ...(input.extraSkills ?? []),
  ]);
  return { role, location, remote, hybrid, relocate, skills, seniority, years };
}

/** Meaningful role words used for relevance checks ("Software Engineer" → ["software", "engineer"]). */
export function roleTokens(role: string | null | undefined): string[] {
  const stop = new Set(["and", "or", "of", "for", "in", "at", "the", "a", "an", "senior", "sr", "junior", "jr", "staff", "lead", "principal", "mid", "level", "associate", "head"]);
  return String(role ?? "")
    .toLowerCase()
    .split(/[^a-z0-9+#]+/)
    .filter((token) => token.length >= 2 && !stop.has(token));
}
