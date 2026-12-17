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
  if (host === "localhost" || host === "::1" || host === "0.0.0.0" || host === "::") return true;
  if (PRIVATE_HOST_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix))) return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  const m172 = /^172\.(\d{1,3})\./.exec(host);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) return true;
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

export interface FetchPageOptions {
  allowPrivateHosts: boolean;
  timeoutMs: number;
  maxChars: number;
  fetchImpl?: typeof fetch;
}

export async function fetchPage(rawUrl: string, options: FetchPageOptions): Promise<FetchedPage> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const initial = cleanHttpUrl(rawUrl);
  if (!initial) throw new SearchProviderError("invalid_url", "Only http(s) URLs can be fetched.");
  const parsed = new URL(initial);
  if (!options.allowPrivateHosts && isPrivateHost(parsed.hostname)) {
    throw new SearchProviderError("blocked_host", "Refusing to fetch a private or local network address.");
  }
  let response: Response;
  try {
    response = await fetchImpl(initial, {
      method: "GET",
      redirect: "follow",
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
  const finalUrl = cleanHttpUrl(response.url || initial) ?? initial;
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
