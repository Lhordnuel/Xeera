import type { FetchedPage, SearchResult } from "../../shared/domain";
import type { XeeraConfig } from "../config";

/**
 * Pluggable web search + page fetch used for talent-side company research.
 * Xeera ships adapters for Tavily, Brave Search and Serper (configured via
 * XEERA_SEARCH_PROVIDER / *_API_KEY); with none configured the research
 * pipeline degrades honestly to "not configured" instead of inventing claims.
 */

export class SearchProviderError extends Error {
  code: string;
  status: number | null;
  constructor(code: string, message: string, status: number | null = null) {
    super(message);
    this.name = "SearchProviderError";
    this.code = code;
    this.status = status;
  }
}

export interface SearchProvider {
  readonly name: string;
  search(query: string, options?: { maxResults?: number }): Promise<SearchResult[]>;
}

type SearchConfig = XeeraConfig["search"];

function cleanHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

function textOf(value: unknown, max = 600): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function dedupeResults(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const result of results) {
    const url = cleanHttpUrl(result.url);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({ ...result, url });
  }
  return out;
}

export function createSearchProvider(search: SearchConfig, fetchImpl: typeof fetch = fetch): SearchProvider | null {
  const provider = (search.provider || "none").trim().toLowerCase();
  if (provider === "none" || !search.apiKey) return null;
  const apiKey = search.apiKey;
  const timeoutMs = search.timeoutMs;
  const defaultMax = search.maxResults;

  async function request(url: string, init: RequestInit): Promise<any> {
    let response: Response;
    try {
      response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      throw new SearchProviderError(
        "search_unreachable",
        error instanceof Error ? `Search provider request failed: ${error.message}` : "Search provider request failed",
      );
    }
    const text = await response.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      throw new SearchProviderError(
        `search_http_${response.status}`,
        `Search provider returned HTTP ${response.status}`,
        response.status,
      );
    }
    if (parsed === null) throw new SearchProviderError("search_bad_response", "Search provider returned a non-JSON response");
    return parsed;
  }

  if (provider === "tavily") {
    const base = (search.baseUrl ?? "https://api.tavily.com").replace(/\/+$/, "");
    return {
      name: "tavily",
      async search(query, options) {
        const data = await request(`${base}/search`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            api_key: apiKey,
            query,
            max_results: Math.min(10, Math.max(1, options?.maxResults ?? defaultMax)),
            search_depth: "basic",
          }),
        });
        const rows = Array.isArray(data?.results) ? data.results : [];
        return dedupeResults(rows.slice(0, 10).map((row: any) => ({
          title: textOf(row?.title, 300) || "Untitled result",
          url: String(row?.url ?? ""),
          snippet: textOf(row?.content, 800),
          score: typeof row?.score === "number" ? row.score : null,
          published_at: typeof row?.published_date === "string" ? row.published_date : null,
        })));
      },
    };
  }

  if (provider === "brave") {
    const base = (search.baseUrl ?? "https://api.search.brave.com").replace(/\/+$/, "");
    return {
      name: "brave",
      async search(query, options) {
        const url = new URL(`${base}/res/v1/web/search`);
        url.searchParams.set("q", query);
        url.searchParams.set("count", String(Math.min(20, Math.max(1, options?.maxResults ?? defaultMax))));
        const data = await request(url.toString(), {
          method: "GET",
          headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
        });
        const rows = Array.isArray(data?.web?.results) ? data.web.results : [];
        return dedupeResults(rows.slice(0, 20).map((row: any) => ({
          title: textOf(row?.title, 300) || "Untitled result",
          url: String(row?.url ?? ""),
          snippet: textOf(row?.description, 800),
          score: null,
          published_at: typeof row?.page_age === "string" ? row.page_age : null,
        })));
      },
    };
  }

  if (provider === "serper") {
    const base = (search.baseUrl ?? "https://google.serper.dev").replace(/\/+$/, "");
    return {
      name: "serper",
      async search(query, options) {
        const data = await request(`${base}/search`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-API-KEY": apiKey },
          body: JSON.stringify({ q: query, num: Math.min(10, Math.max(1, options?.maxResults ?? defaultMax)) }),
        });
        const rows = Array.isArray(data?.organic) ? data.organic : [];
        return dedupeResults(rows.slice(0, 10).map((row: any) => ({
          title: textOf(row?.title, 300) || "Untitled result",
          url: String(row?.link ?? ""),
          snippet: textOf(row?.snippet, 800),
          score: null,
          published_at: typeof row?.date === "string" ? row.date : null,
        })));
      },
    };
  }

  if (provider === "firecrawl") {
    const base = (search.baseUrl ?? "https://api.firecrawl.dev").replace(/\/+$/, "");
    return {
      name: "firecrawl",
      async search(query, options) {
        const data = await request(`${base}/v2/search`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            query,
            limit: Math.min(10, Math.max(1, options?.maxResults ?? defaultMax)),
            sources: ["web"],
          }),
        });
        const payload = data?.data ?? data;
        const rows = Array.isArray(payload?.web)
          ? payload.web
          : Array.isArray(payload)
            ? payload
            : Array.isArray(data?.results)
              ? data.results
              : [];
        return dedupeResults(rows.slice(0, 10).map((row: any) => ({
          title: textOf(row?.title, 300) || "Untitled result",
          url: String(row?.url ?? ""),
          snippet: textOf(row?.description ?? row?.snippet ?? row?.markdown, 800),
          score: typeof row?.score === "number" ? row.score : null,
          published_at: typeof row?.publishedDate === "string" ? row.publishedDate : typeof row?.published_date === "string" ? row.published_date : null,
        })));
      },
    };
  }

  if (provider === "monid") {
    // Monid.ai free-tier web search (tinyfish /free/search): $0/call, no balance spent.
    const base = (search.baseUrl ?? "https://api.monid.ai").replace(/\/+$/, "");
    const headers = { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}`, "X-Monid-Client": "xeera-research" };
    return {
      name: "monid",
      async search(query, options) {
        const run = await request(`${base}/v1/run`, {
          method: "POST",
          headers,
          body: JSON.stringify({ provider: "tinyfish", endpoint: "/free/search", input: { queryParams: { query } } }),
        });
        let output = run?.output;
        if (!output && run?.runId) {
          for (let attempt = 0; attempt < 12; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, 600));
            const detail = await request(`${base}/v1/runs/${encodeURIComponent(run.runId)}`, {
              method: "GET",
              headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json", "X-Monid-Client": "xeera-research" },
            });
            if (detail?.status === "COMPLETED") {
              output = detail.output;
              break;
            }
            if (["FAILED", "BLOCKED", "STOPPED", "TIMED_OUT"].includes(detail?.status)) {
              throw new SearchProviderError("search_failed", `Monid run ${detail.status}`);
            }
          }
        }
        if (!output) throw new SearchProviderError("search_failed", "Monid search did not finish in time");
        const rows = Array.isArray(output?.results) ? output.results : [];
        return dedupeResults(rows.slice(0, Math.max(1, Math.min(10, options?.maxResults ?? defaultMax))).map((row: any) => ({
          title: textOf(row?.title, 300) || "Untitled result",
          url: String(row?.url ?? ""),
          snippet: textOf(row?.snippet ?? row?.description, 800),
          score: typeof row?.position === "number" ? -row.position : null,
          published_at: null,
        })));
      },
    };
  }

  // Unknown provider names fail closed (no search) rather than silently using
  // a different service than the operator configured.
  return null;
}

// ---------------------------------------------------------------------------
// Page fetching + readable-text extraction
// ---------------------------------------------------------------------------

const PRIVATE_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];

export function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (host === "localhost" || host === "::1" || host === "::" || host === "0.0.0.0") return true;
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) return true;
  if (host.includes(":")) {
    // IPv4-mapped IPv6, e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1.
    const mappedDotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
    if (mappedDotted) return isPrivateHost(mappedDotted[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mappedHex) {
      const hi = Number.parseInt(mappedHex[1], 16);
      const lo = Number.parseInt(mappedHex[2], 16);
      return isPrivateHost(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    // Unique-local (fc00::/7), link-local (fe80::/10) and multicast (ff00::/8).
    return /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith("ff");
  }
  const octets = host.split(".").map((part) => Number(part));
  if (octets.length === 4 && octets.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
    const [a, b] = octets;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking range
  }
  return false;
}

function decodeEntities(input: string): string {
  const named: Record<string, string> = {
    amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…",
    rsquo: "’", lsquo: "‘", ldquo: "“", rdquo: "”", copy: "©", reg: "®", trade: "™", pound: "£", euro: "€",
  };
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-z]+);/gi, (match, name) => named[String(name).toLowerCase()] ?? match);
}

/** Turn HTML (or plain text) into readable text. No claims are extracted here. */
export function extractReadableText(raw: string, contentType = "text/html"): { title: string | null; text: string } {
  const isHtml = /html|xml/i.test(contentType) || /<html|<body|<title|<p[\s>]/i.test(raw.slice(0, 2000));
  if (!isHtml) {
    const text = raw.replace(/\r\n?/g, "\n").split("\n").map((line) => line.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
    return { title: null, text };
  }
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const title = titleMatch ? decodeEntities(titleMatch[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim().slice(0, 300) || null : null;
  let html = raw;
  html = html.replace(/<!--[\s\S]*?-->/g, " ");
  html = html.replace(/<(script|style|noscript|svg|template|iframe|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  html = html.replace(/<\/(p|div|section|article|header|footer|main|aside|li|ul|ol|tr|table|h[1-6]|blockquote|pre|br)\s*>/gi, "\n");
  html = html.replace(/<br\s*\/?>/gi, "\n");
  html = html.replace(/<li\b[^>]*>/gi, "\n• ");
  html = html.replace(/<[^>]+>/g, " ");
  const text = decodeEntities(html)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter((line) => line.length > 0 && line !== "•")
    .join("\n");
  return { title, text };
}

export interface PageFetchFallback {
  apiKey: string;
  baseUrl: string;
  timeoutMs: number;
}

export interface FetchPageOptions {
  allowPrivateHosts: boolean;
  timeoutMs: number;
  maxChars: number;
  fetchImpl?: typeof fetch;
  /** Optional Firecrawl scrape fallback when the direct fetch fails or returns too little text. */
  firecrawl?: PageFetchFallback | null;
  /** Optional Monid.ai free-tier fetch fallback (tinyfish /free/fetch). */
  monid?: PageFetchFallback | null;
}

async function directFetchPage(initial: string, options: FetchPageOptions, fetchImpl: typeof fetch): Promise<FetchedPage> {
  let current = initial;
  let response: Response | null = null;
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);
  for (let hop = 0; hop <= 5; hop += 1) {
    const currentUrl = new URL(current);
    if (!options.allowPrivateHosts && isPrivateHost(currentUrl.hostname)) {
      throw new SearchProviderError("blocked_host", "Refusing to fetch a private or local network address.");
    }
    try {
      response = await fetchImpl(current, {
        method: "GET",
        // Validate every redirect hop ourselves instead of letting fetch follow
        // a public URL straight into an internal address.
        redirect: "manual",
        headers: {
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8",
          "User-Agent": "XeeraResearch/0.1 (+https://vaultio.tech)",
        },
        signal: AbortSignal.timeout(options.timeoutMs),
      });
    } catch (error) {
      throw new SearchProviderError(
        "fetch_unreachable",
        error instanceof Error ? `Page fetch failed: ${error.message}` : "Page fetch failed",
      );
    }
    if (!redirectStatuses.has(response.status)) break;
    const location = response.headers.get("location");
    if (!location) break;
    const next = cleanHttpUrl(new URL(location, current).toString());
    if (!next) throw new SearchProviderError("invalid_url", "Page redirected to an unsupported URL.");
    if (!options.allowPrivateHosts && isPrivateHost(new URL(next).hostname)) {
      throw new SearchProviderError("blocked_host", "Refusing to read a page that redirected to a private network address.");
    }
    current = next;
    response = null;
  }
  if (!response) throw new SearchProviderError("too_many_redirects", "Page redirected too many times.");
  const finalUrl = cleanHttpUrl(response.url || current) ?? current;
  if (!options.allowPrivateHosts && isPrivateHost(new URL(finalUrl).hostname)) {
    throw new SearchProviderError("blocked_host", "Refusing to read a page that redirected to a private network address.");
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!response.ok) {
    throw new SearchProviderError(`http_${response.status}`, `Page returned HTTP ${response.status}`, response.status);
  }
  if (contentType && !/text\/|html|xml|json/i.test(contentType)) {
    throw new SearchProviderError("unsupported_content", `Unsupported content type: ${contentType.split(";")[0]}`);
  }
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    throw new SearchProviderError("fetch_unreadable", error instanceof Error ? error.message : "Could not read page body");
  }
  const { title, text } = extractReadableText(raw, contentType);
  return {
    url: initial,
    final_url: finalUrl,
    title,
    text: text.slice(0, options.maxChars),
    fetched_at: new Date().toISOString(),
    http_status: response.status,
    provider: "xeera_fetch",
  };
}

async function firecrawlScrapePage(url: string, fallback: PageFetchFallback, maxChars: number, fetchImpl: typeof fetch): Promise<FetchedPage> {
  let response: Response;
  try {
    response = await fetchImpl(`${fallback.baseUrl.replace(/\/+$/, "")}/v2/scrape`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${fallback.apiKey}` },
      body: JSON.stringify({ url, formats: ["markdown"], onlyMainContent: true }),
      signal: AbortSignal.timeout(fallback.timeoutMs),
    });
  } catch (error) {
    throw new SearchProviderError("firecrawl_unreachable", error instanceof Error ? `Firecrawl request failed: ${error.message}` : "Firecrawl request failed");
  }
  const text = await response.text();
  let parsed: any = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok || parsed?.success === false) {
    const detail = typeof parsed?.error === "string" ? parsed.error : typeof parsed?.code === "string" ? parsed.code : null;
    const code = response.ok ? "firecrawl_failed" : `firecrawl_http_${response.status}`;
    throw new SearchProviderError(code, detail ? `Firecrawl: ${detail}` : `Firecrawl returned HTTP ${response.status}`, response.status);
  }
  const data = parsed?.data ?? parsed;
  const markdown = typeof data?.markdown === "string" ? data.markdown : typeof data?.content === "string" ? data.content : "";
  const cleaned = markdown.replace(/\r\n?/g, "\n").trim();
  if (cleaned.length < 40) throw new SearchProviderError("firecrawl_empty", "Firecrawl returned no usable page text");
  const meta = data?.metadata ?? {};
  const finalUrl = cleanHttpUrl(meta?.sourceURL ?? meta?.url ?? data?.url) ?? url;
  const title = typeof meta?.title === "string" && meta.title.trim() ? meta.title.trim().slice(0, 300) : null;
  return {
    url,
    final_url: finalUrl,
    title,
    text: cleaned.slice(0, maxChars),
    fetched_at: new Date().toISOString(),
    http_status: typeof meta?.statusCode === "number" ? meta.statusCode : 200,
    provider: "firecrawl",
  };
}

async function monidFetchPage(url: string, fallback: PageFetchFallback, maxChars: number, fetchImpl: typeof fetch): Promise<FetchedPage> {
  const base = fallback.baseUrl.replace(/\/+$/, "");
  const headers = { "Content-Type": "application/json", Authorization: `Bearer ${fallback.apiKey}`, "X-Monid-Client": "xeera-research" };
  let run: any;
  try {
    const response = await fetchImpl(`${base}/v1/run`, {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "tinyfish", endpoint: "/free/fetch", input: { body: { urls: [url], format: "markdown" } } }),
      signal: AbortSignal.timeout(fallback.timeoutMs),
    });
    if (!response.ok) throw new SearchProviderError(`monid_http_${response.status}`, `Monid returned HTTP ${response.status}`, response.status);
    run = await response.json().catch(() => null);
  } catch (error) {
    if (error instanceof SearchProviderError) throw error;
    throw new SearchProviderError("monid_unreachable", error instanceof Error ? `Monid request failed: ${error.message}` : "Monid request failed");
  }
  let output = run?.output;
  if (!output && run?.runId) {
    for (let attempt = 0; attempt < 12 && !output; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      try {
        const detailResponse = await fetchImpl(`${base}/v1/runs/${encodeURIComponent(run.runId)}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${fallback.apiKey}`, Accept: "application/json", "X-Monid-Client": "xeera-research" },
          signal: AbortSignal.timeout(fallback.timeoutMs),
        });
        const detail = await detailResponse.json().catch(() => null);
        if (detail?.status === "COMPLETED") output = detail.output;
        else if (["FAILED", "BLOCKED", "STOPPED", "TIMED_OUT"].includes(detail?.status)) break;
      } catch {
        // keep polling briefly
      }
    }
  }
  const result = Array.isArray(output?.results) ? output.results[0] : null;
  const text = typeof result?.text === "string" ? result.text.trim() : "";
  if (!text) throw new SearchProviderError("monid_empty", "Monid returned no usable page text");
  const finalUrl = cleanHttpUrl(result?.final_url ?? result?.url) ?? url;
  const title = typeof result?.title === "string" && result.title.trim() ? result.title.trim().slice(0, 300) : null;
  return {
    url,
    final_url: finalUrl,
    title,
    text: text.slice(0, maxChars),
    fetched_at: new Date().toISOString(),
    http_status: 200,
    provider: "monid",
  };
}

export async function fetchPage(rawUrl: string, options: FetchPageOptions): Promise<FetchedPage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const initial = cleanHttpUrl(rawUrl);
  if (!initial) throw new SearchProviderError("invalid_url", "Only http(s) URLs can be fetched.");
  const parsed = new URL(initial);
  if (!options.allowPrivateHosts && isPrivateHost(parsed.hostname)) {
    throw new SearchProviderError("blocked_host", "Refusing to fetch a private or local network address.");
  }
  let direct: FetchedPage | null = null;
  let directError: unknown = null;
  try {
    direct = await directFetchPage(initial, options, fetchImpl);
  } catch (error) {
    directError = error;
  }
  if (direct && direct.text.replace(/\s+/g, " ").trim().length >= 160) return direct;
  // Never ask a scrape fallback to fetch a host we blocked, or to resurrect a
  // 404/410 page as if it were live.
  const noFallbackCodes = new Set(["blocked_host", "http_404", "http_410", "invalid_url", "too_many_redirects"]);
  if (directError instanceof SearchProviderError && noFallbackCodes.has(directError.code)) {
    throw directError;
  }
  const fallbackErrors: string[] = [];
  if (options.firecrawl?.apiKey) {
    try {
      return await firecrawlScrapePage(initial, options.firecrawl, options.maxChars, fetchImpl);
    } catch (error) {
      fallbackErrors.push(`firecrawl: ${error instanceof Error ? error.message : "failed"}`);
    }
  }
  if (options.monid?.apiKey) {
    try {
      return await monidFetchPage(initial, options.monid, options.maxChars, fetchImpl);
    } catch (error) {
      fallbackErrors.push(`monid: ${error instanceof Error ? error.message : "failed"}`);
    }
  }
  if (direct) return direct;
  if (directError instanceof SearchProviderError && fallbackErrors.length) {
    throw new SearchProviderError(directError.code, `${directError.message} (fallbacks failed: ${fallbackErrors.join("; ")})`, directError.status);
  }
  throw directError instanceof Error ? directError : new SearchProviderError("fetch_failed", "Page could not be fetched.");
}
