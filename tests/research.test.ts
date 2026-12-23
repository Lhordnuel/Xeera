import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { SearchResult, SourcedJob } from "../src/shared/domain";
import { createSearchProvider, extractReadableText, fetchPage, isPrivateHost, type SearchProvider } from "../src/server/research/provider";
import {
  buildCandidateQuestions,
  buildCompanyResearch,
  extractCustomerPainQuotes,
  isPageNoise,
  pickQuotes,
} from "../src/server/talent/research";
import { buildTalentVerificationReport } from "../src/server/talent/report";
import { emptyIntake } from "../src/server/talent/intake";
import {
  TALENT_API_KEY,
  TALENT_PROFILE_ID,
  TALENT_SCOPES,
  buildTalentEvidence,
  buildTalentProfile,
} from "./helpers/fakeVaultio";
import { connectTalentVaultio, createTestEnv, type TestEnv } from "./helpers/testEnv";

let env: TestEnv | null = null;
let server: Server | null = null;

afterEach(async () => {
  if (env) await env.cleanup();
  env = null;
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

const ABOUT_HTML = `<!doctype html>
<html><head><title>About BrightSmile Software</title>
<style>.hero { color: red; }</style>
<script>window.tracking = "should not appear";</script></head>
<body>
<nav>Home Pricing Sign in</nav>
<main>
<h1>About BrightSmile Software</h1>
<p>BrightSmile Software builds practice-management tools for dental clinics across the United Kingdom.</p>
<p>BrightSmile Software was founded in 2018 and is headquartered in London.</p>
<p>Our team of 40 people supports more than 900 dental practices &amp; clinics.</p>
</main>
<footer>© 2026 BrightSmile Software. All rights reserved.</footer>
</body></html>`;

const CAREERS_HTML = `<!doctype html>
<html><head><title>Careers at BrightSmile Software</title></head>
<body>
<main>
<p>BrightSmile Software is hiring Sales Closers to run demos and close inbound deals with dental practices.</p>
<p>Sales Closers at BrightSmile Software use CRM and B2B Sales skills every day.</p>
</main>
</body></html>`;

interface WebFixture {
  origin: string;
  searchRequests: Array<{ query: string; authorization: string | undefined; body: any }>;
  pageRequests: string[];
  /** Board listing URLs that should start returning 404 (simulates a listing going stale). */
  failingPages: Set<string>;
  fetchImpl: typeof fetch;
}

const BOARD_RESULTS: Record<string, Array<{ title: string; url: string; content: string; score: number }>> = {
  "site:wellfound.com": [
    { title: "Senior Account Executive at BrightSmile Software | Wellfound", url: "https://wellfound.com/jobs/1001", content: "Senior Account Executive at BrightSmile Software. Remote. B2B Sales and CRM.", score: 0.9 },
    { title: "Account Executive at BrightSmile Software | Wellfound", url: "https://wellfound.com/jobs/1002", content: "Account Executive. Remote. B2B Sales.", score: 0.8 },
    { title: "Senior Account Executive at BrightSmile Software", url: "https://wellfound.com/jobs/1003", content: "Third listing at the same company.", score: 0.7 },
  ],
  "site:workatastartup.com": [
    { title: "Senior Account Executive at Nova Robotics | Work at a Startup", url: "https://www.workatastartup.com/jobs/2001", content: "Senior Account Executive at Nova Robotics. Remote. B2B Sales and CRM.", score: 0.85 },
    { title: "Not a board listing", url: "https://example.com/job/999", content: "Should be rejected because it is not a job-board host.", score: 0.5 },
  ],
  "site:jobberman.com": [
    { title: "Senior Account Executive at Lagos Health Tech", url: "https://www.jobberman.com/listings/senior-account-executive-lagos-health-tech-3001", content: "Senior Account Executive. Lagos, Nigeria. B2B Sales.", score: 0.8 },
  ],
  "site:greenhouse.io": [
    { title: "Senior Account Executive at Acme Dental", url: "https://boards.greenhouse.io/acmedental/jobs/4001", content: "Senior Account Executive. Remote. B2B Sales and CRM.", score: 0.8 },
    { title: "Account Executive at Brite Labs", url: "https://boards.greenhouse.io/britelabs/jobs/4002", content: "Account Executive. Remote. CRM.", score: 0.75 },
    // Junk Firecrawl returns for job-board queries: a careers index and a closed role.
    { title: "Open roles — Waymo careers", url: "https://boards.greenhouse.io/waymo", content: "## Open Roles ### City - San Francisco", score: 0.7 },
    { title: "Job Application for Staff Software Engineer, Solo — Gusto", url: "https://boards.greenhouse.io/gusto/jobs/9001", content: "The job you are looking for is no longer open. [[Gusto, Inc. Logo]](https://cdn.example/logo.png)", score: 0.7 },
    // A real live Greenhouse listing with messy markdown: kept, cleaned.
    { title: "Job Application for Senior Account Executive — Gusto", url: "https://boards.greenhouse.io/gusto/jobs/9002", content: "## Job Application for Senior Account Executive [Apply for this job](https://boards.greenhouse.io/gusto/jobs/9002) ### About Us Gusto is hiring a Senior Account Executive to own the full sales cycle for clinic software. B2B Sales and CRM.", score: 0.72 },
  ],
  "site:lever.co": [
    { title: "Senior Account Executive at Coppice Care", url: "https://jobs.lever.co/coppicecare/5001", content: "Senior Account Executive. Remote. B2B Sales.", score: 0.8 },
  ],
  "site:ashbyhq.com": [
    { title: "Account Executive at Pulse Health", url: "https://jobs.ashbyhq.com/pulsehealth/6001", content: "Account Executive. Remote. B2B Sales.", score: 0.75 },
  ],
};

/** Fetched listing pages for the board results above (what Firecrawl/direct fetch would return). */
const BOARD_PAGES: Record<string, { title: string; paragraphs: string[] }> = {
  "https://wellfound.com/jobs/1001": {
    title: "Senior Account Executive at BrightSmile Software | Wellfound",
    paragraphs: [
      "Senior Account Executive at BrightSmile Software.",
      "Remote. BrightSmile Software is hiring a Senior Account Executive to own the full sales cycle for dental clinics across the United Kingdom.",
      "Requirements: 5+ years of experience with B2B Sales and CRM, and a track record of closing inbound and outbound deals.",
    ],
  },
  "https://wellfound.com/jobs/1002": {
    title: "Account Executive at BrightSmile Software | Wellfound",
    paragraphs: [
      "Account Executive at BrightSmile Software.",
      "Remote. Own inbound demos and CRM follow-up for dental practices.",
      "Requirements: experience with B2B Sales and pipeline management.",
    ],
  },
  "https://wellfound.com/jobs/1003": {
    title: "Senior Account Executive at BrightSmile Software",
    paragraphs: [
      "Senior Account Executive at BrightSmile Software.",
      "Remote. Sell the practice-management platform to multi-clinic dental groups.",
      "Requirements: proven experience with B2B Sales, CRM and enterprise negotiations.",
    ],
  },
  "https://www.workatastartup.com/jobs/2001": {
    title: "Senior Account Executive at Nova Robotics | Work at a Startup",
    paragraphs: [
      "Senior Account Executive at Nova Robotics.",
      "Remote. Sell warehouse robotics to logistics operators across North America.",
      "Requirements: experience with B2B Sales and CRM in a quota-carrying role.",
    ],
  },
  "https://www.jobberman.com/listings/senior-account-executive-lagos-health-tech-3001": {
    title: "Senior Account Executive at Lagos Health Tech",
    paragraphs: [
      "Senior Account Executive at Lagos Health Tech. Lagos, Nigeria.",
      "Sell clinic software to hospital groups across West Africa.",
      "Requirements: experience with B2B Sales and CRM.",
    ],
  },
  "https://boards.greenhouse.io/acmedental/jobs/4001": {
    title: "Senior Account Executive at Acme Dental",
    paragraphs: [
      "Senior Account Executive at Acme Dental. Remote.",
      "Acme Dental is hiring a Senior Account Executive to grow its dental clinic customer base.",
      "Requirements: 5+ years of experience with B2B Sales and CRM.",
    ],
  },
  "https://boards.greenhouse.io/britelabs/jobs/4002": {
    title: "Account Executive at Brite Labs",
    paragraphs: [
      "Account Executive at Brite Labs. Remote.",
      "Own outbound pipeline for research laboratory software.",
      "Requirements: experience with CRM and B2B Sales.",
    ],
  },
  "https://boards.greenhouse.io/gusto/jobs/9002": {
    title: "Senior Account Executive — Gusto",
    paragraphs: [
      "Senior Account Executive at Gusto. Remote.",
      "Gusto is hiring a Senior Account Executive to own the full sales cycle for clinic software.",
      "Requirements: 5+ years of experience with B2B Sales and CRM.",
    ],
  },
  "https://jobs.lever.co/coppicecare/5001": {
    title: "Senior Account Executive at Coppice Care",
    paragraphs: [
      "Senior Account Executive at Coppice Care. Remote.",
      "Sell care-management software to dental groups.",
      "Requirements: experience with B2B Sales and CRM.",
    ],
  },
  "https://jobs.ashbyhq.com/pulsehealth/6001": {
    title: "Account Executive at Pulse Health",
    paragraphs: [
      "Account Executive at Pulse Health. Remote.",
      "Own the full sales cycle for remote patient monitoring software.",
      "Requirements: experience with B2B Sales and CRM.",
    ],
  },
};

const CUSTOMER_REVIEW_URL = "https://www.trustpilot.com/review/brightsmile.co.uk";
const CUSTOMER_REVIEW_TEXT = "I wish the reporting dashboard were faster; pulling monthly clinic reports is slow and manual.";
const COMMUNITY_URL = "https://www.reddit.com/r/dentistry/comments/abc/brightsmile/";
const COMMUNITY_TEXT = "The billing integration is frustrating because it doesn't sync payments with our practice software and we have to re-enter claims manually.";
const CUSTOMER_PAGES: Record<string, { title: string; paragraphs: string[] }> = {
  [CUSTOMER_REVIEW_URL]: {
    title: "BrightSmile Software Reviews | Trustpilot",
    paragraphs: [
      "Customers rate BrightSmile Software 4.6 out of 5 on Trustpilot and recommend the practice-management tools to other dental clinics.",
      CUSTOMER_REVIEW_TEXT,
    ],
  },
  [COMMUNITY_URL]: {
    title: "BrightSmile Software on Reddit",
    paragraphs: [
      "Our clinic switched to BrightSmile Software last year and the onboarding was smooth.",
      COMMUNITY_TEXT,
    ],
  },
};

async function startWebFixture(options: { results?: "ok" | "broken" | "search_error"; includeMissing?: boolean; board?: boolean; boardPagesFail?: boolean; customer?: boolean } = {}): Promise<WebFixture> {
  const searchRequests: WebFixture["searchRequests"] = [];
  const pageRequests: string[] = [];
  const failingPages = new Set<string>();
  const mode = options.results ?? "ok";
  server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const origin = `http://${req.headers.host}`;
    const send = (status: number, type: string, body: string) => {
      res.writeHead(status, { "content-type": type });
      res.end(body);
    };
    if (req.method === "POST" && url.pathname === "/search") {
      let raw = "";
      for await (const chunk of req) raw += String(chunk);
      let body: any = null;
      try { body = JSON.parse(raw); } catch { body = null; }
      searchRequests.push({ query: String(body?.query ?? ""), authorization: req.headers.authorization, body });
      if (mode === "search_error") {
        send(500, "application/json", JSON.stringify({ error: "search down" }));
        return;
      }
      if (options.board && /^site:/.test(String(body?.query ?? ""))) {
        const host = String(body?.query ?? "").split(/\s+/)[0];
        send(200, "application/json", JSON.stringify({ results: BOARD_RESULTS[host] ?? [] }));
        return;
      }
      const results = [
        { title: "About BrightSmile Software", url: `${origin}/about`, content: "BrightSmile Software builds practice-management tools for dental clinics.", score: 0.91, published_date: "2026-11-01" },
        { title: "Careers at BrightSmile Software", url: `${origin}/careers`, content: "BrightSmile Software is hiring Sales Closers.", score: 0.82 },
      ];
      if (options.includeMissing) {
        results.push({ title: "Broken page", url: `${origin}/missing`, content: "This page does not exist.", score: 0.4 });
      }
      if (mode === "broken") {
        results.splice(0, results.length, { title: "Broken page", url: `${origin}/missing`, content: "This page does not exist.", score: 0.4 });
      }
      if (options.customer && mode === "ok") {
        results.push(
          { title: "BrightSmile Software Reviews | Trustpilot", url: CUSTOMER_REVIEW_URL, content: "BrightSmile Software customer reviews.", score: 0.88 },
          { title: "BrightSmile Software on Reddit", url: COMMUNITY_URL, content: "BrightSmile Software discussion.", score: 0.82 },
        );
      }
      send(200, "application/json", JSON.stringify({ results }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/about") {
      pageRequests.push(url.pathname);
      send(200, "text/html; charset=utf-8", ABOUT_HTML);
      return;
    }
    if (req.method === "GET" && url.pathname === "/careers") {
      pageRequests.push(url.pathname);
      send(200, "text/html; charset=utf-8", CAREERS_HTML);
      return;
    }
    if (req.method === "GET" && url.pathname === "/missing") {
      pageRequests.push(url.pathname);
      send(404, "text/html; charset=utf-8", "<html><body>Not found</body></html>");
      return;
    }
    send(404, "text/plain", "not found");
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${address.port}`;
  const realFetch = globalThis.fetch;
  // Listing pages live on real board hosts; serve them from BOARD_PAGES (or
  // return a 404 for stale pages) while passing local fixture traffic through.
  const fetchImpl = (async (input: any, init?: any) => {
    const target = String(input);
    const customerPage = CUSTOMER_PAGES[target];
    if (customerPage) {
      const html = `<!doctype html><html><head><title>${customerPage.title}</title></head><body><main>${customerPage.paragraphs.map((text) => `<p>${text}</p>`).join("")}</main></body></html>`;
      return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    const page = BOARD_PAGES[target];
    if (page) {
      if (options.boardPagesFail || failingPages.has(target)) {
        return new Response("<html><head><title>Page not found</title></head><body><p>Page not found</p></body></html>", {
          status: 404,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      const html = `<!doctype html><html><head><title>${page.title}</title></head><body><main>${page.paragraphs.map((text) => `<p>${text}</p>`).join("")}</main></body></html>`;
      return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return realFetch(input, init);
  }) as typeof fetch;
  return { origin, searchRequests, pageRequests, failingPages, fetchImpl };
}

function registerTalentKey(target: TestEnv): void {
  target.fake.state.acceptedKeys.set(TALENT_API_KEY, { accountType: "talent", scopes: [...TALENT_SCOPES] });
}

async function completeIntake(target: TestEnv, cookie: string): Promise<string> {
  const conversation = await target.json("/api/conversations", { method: "POST", cookie, body: {} });
  const id = conversation.body.data.id;
  for (const answer of [
    "Senior Account Executive at a SaaS company",
    "Remote in the UK",
    "Senior, 6 years of experience",
    "B2B Sales, CRM and Negotiation",
    "Remote-first company with a real product",
    "£80k, available in a month",
  ]) {
    const response = await target.json(`/api/conversations/${id}/messages`, { method: "POST", cookie, body: { content: answer } });
    expect(response.status).toBe(200);
  }
  return id;
}

describe("search provider + page fetching", () => {
  it("extracts readable text and blocks private hosts unless explicitly allowed", async () => {
    const extracted = extractReadableText(ABOUT_HTML, "text/html; charset=utf-8");
    expect(extracted.title).toBe("About BrightSmile Software");
    expect(extracted.text).toContain("BrightSmile Software builds practice-management tools for dental clinics across the United Kingdom.");
    expect(extracted.text).toContain("900 dental practices & clinics.");
    expect(extracted.text).not.toContain("window.tracking");
    expect(extracted.text).not.toContain("color: red");
    expect(extracted.text).not.toContain("<p>");

    expect(isPrivateHost("localhost")).toBe(true);
    expect(isPrivateHost("127.0.0.1")).toBe(true);
    expect(isPrivateHost("10.1.2.3")).toBe(true);
    expect(isPrivateHost("172.20.1.1")).toBe(true);
    expect(isPrivateHost("192.168.1.10")).toBe(true);
    expect(isPrivateHost("169.254.169.254")).toBe(true);
    expect(isPrivateHost("100.64.0.1")).toBe(true);
    expect(isPrivateHost("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateHost("::ffff:7f00:1")).toBe(true);
    expect(isPrivateHost("fd12:3456::1")).toBe(true);
    expect(isPrivateHost("fe80::1")).toBe(true);
    expect(isPrivateHost("service.internal")).toBe(true);
    expect(isPrivateHost("example.com")).toBe(false);
    expect(isPrivateHost("fda.gov")).toBe(false);
    expect(isPrivateHost("fcbarcelona.com")).toBe(false);
    expect(isPrivateHost("172.32.0.1")).toBe(false);

    let called = false;
    const fakeFetch = (async () => { called = true; return new Response("nope"); }) as typeof fetch;
    await expect(fetchPage("http://127.0.0.1:9/secret", { allowPrivateHosts: false, timeoutMs: 500, maxChars: 1000, fetchImpl: fakeFetch }))
      .rejects.toMatchObject({ code: "blocked_host" });
    await expect(fetchPage("file:///etc/passwd", { allowPrivateHosts: false, timeoutMs: 500, maxChars: 1000, fetchImpl: fakeFetch }))
      .rejects.toMatchObject({ code: "invalid_url" });
    expect(called).toBe(false);
  });

  it("validates redirect hops and never falls back after blocked hosts or 404/410", async () => {
    const calls: string[] = [];
    const redirectFetch = (async (url: any, init: any) => {
      calls.push(String(url));
      expect(init.redirect).toBe("manual");
      return new Response(null, { status: 302, headers: { location: "http://127.0.0.1/admin" } });
    }) as typeof fetch;
    await expect(fetchPage("https://public.example/start", {
      allowPrivateHosts: false, timeoutMs: 1000, maxChars: 1000, fetchImpl: redirectFetch,
    })).rejects.toMatchObject({ code: "blocked_host" });
    expect(calls).toEqual(["https://public.example/start"]);

    const urls: string[] = [];
    const missingFetch = (async (url: any) => {
      urls.push(String(url));
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    await expect(fetchPage("https://public.example/missing", {
      allowPrivateHosts: false,
      timeoutMs: 1000,
      maxChars: 1000,
      fetchImpl: missingFetch,
      firecrawl: { apiKey: "k", baseUrl: "https://firecrawl.test", timeoutMs: 1000 },
    })).rejects.toMatchObject({ code: "http_404" });
    expect(urls.some((url) => url.includes("firecrawl"))).toBe(false);
  });

  it("returns null when no provider/key is configured or the provider name is unknown", () => {
    const base = { apiKey: null, baseUrl: null, timeoutMs: 1000, maxResults: 5, allowPrivateHosts: false, maxPageChars: 5000 };
    expect(createSearchProvider({ ...base, provider: "none" })).toBeNull();
    expect(createSearchProvider({ ...base, provider: "tavily" })).toBeNull();
    expect(createSearchProvider({ ...base, provider: "mystery", apiKey: "k", baseUrl: "https://example.test" })).toBeNull();
    expect(createSearchProvider({ ...base, provider: "tavily", apiKey: "k" })?.name).toBe("tavily");
  });

  it("normalises Tavily, Brave and Serper responses into cited-ready search results", async () => {
    const base = { apiKey: "secret-key", baseUrl: "https://search.test", timeoutMs: 1000, maxResults: 3, allowPrivateHosts: false, maxPageChars: 5000 };

    const tavilyCalls: Array<{ url: string; init: RequestInit }> = [];
    const tavilyFetch = (async (url: any, init: any) => {
      tavilyCalls.push({ url: String(url), init });
      return new Response(JSON.stringify({
        results: [
          { title: "Result A", url: "https://example.com/a", content: "Snippet A", score: 0.9, published_date: "2026-12-01" },
          { title: "Duplicate", url: "https://example.com/a", content: "dup" },
          { title: "Bad", url: "javascript:alert(1)", content: "x" },
          { title: "Result B", url: "https://example.com/b", content: "Snippet B" },
        ],
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const tavily = createSearchProvider({ ...base, provider: "tavily" }, tavilyFetch)!;
    const tavilyResults = await tavily.search("acme corp research");
    expect(tavilyCalls[0].url).toBe("https://search.test/search");
    expect(tavilyCalls[0].init.method).toBe("POST");
    expect((tavilyCalls[0].init.headers as Record<string, string>).Authorization).toBe("Bearer secret-key");
    expect(JSON.parse(String(tavilyCalls[0].init.body))).toMatchObject({ query: "acme corp research", max_results: 3, search_depth: "basic" });
    expect(tavilyResults).toEqual([
      { title: "Result A", url: "https://example.com/a", snippet: "Snippet A", score: 0.9, published_at: "2026-12-01" },
      { title: "Result B", url: "https://example.com/b", snippet: "Snippet B", score: null, published_at: null },
    ]);

    const braveCalls: Array<{ url: string; init: RequestInit }> = [];
    const braveFetch = (async (url: any, init: any) => {
      braveCalls.push({ url: String(url), init });
      return new Response(JSON.stringify({ web: { results: [{ title: "Brave A", url: "https://brave.example/a", description: "Brave snippet" }] } }), { status: 200 });
    }) as typeof fetch;
    const brave = createSearchProvider({ ...base, provider: "brave", baseUrl: "https://brave.test" }, braveFetch)!;
    const braveResults = await brave.search("query");
    expect(braveCalls[0].url).toContain("https://brave.test/res/v1/web/search?");
    expect(braveCalls[0].url).toContain("q=query");
    expect((braveCalls[0].init.headers as Record<string, string>)["X-Subscription-Token"]).toBe("secret-key");
    expect(braveResults[0]).toMatchObject({ title: "Brave A", url: "https://brave.example/a", snippet: "Brave snippet" });

    const serperCalls: Array<{ url: string; init: RequestInit }> = [];
    const serperFetch = (async (url: any, init: any) => {
      serperCalls.push({ url: String(url), init });
      return new Response(JSON.stringify({ organic: [{ title: "Serper A", link: "https://serper.example/a", snippet: "Serper snippet", date: "2026-11-11" }] }), { status: 200 });
    }) as typeof fetch;
    const serper = createSearchProvider({ ...base, provider: "serper", baseUrl: "https://serper.test" }, serperFetch)!;
    const serperResults = await serper.search("query");
    expect(serperCalls[0].url).toBe("https://serper.test/search");
    expect((serperCalls[0].init.headers as Record<string, string>)["X-API-KEY"]).toBe("secret-key");
    expect(serperResults[0]).toMatchObject({ url: "https://serper.example/a", snippet: "Serper snippet", published_at: "2026-11-11" });

    // Provider errors surface as typed SearchProviderError.
    const failing = createSearchProvider({ ...base, provider: "tavily" }, (async () => new Response("{}", { status: 500 })) as typeof fetch)!;
    await expect(failing.search("x")).rejects.toMatchObject({ code: "search_http_500", status: 500 });
  });
});

describe("cited company research with a configured web provider", () => {
  it("sources jobs from the web as unverified leads and cites fetched pages in research and pitch", async () => {
    const web = await startWebFixture({ board: true });
    env = await createTestEnv({
      config: {
        search: {
          provider: "tavily",
          apiKey: "test-search-key",
          baseUrl: web.origin,
          timeoutMs: 4000,
          maxResults: 6,
          allowPrivateHosts: true,
          maxPageChars: 12000,
          fetchImpl: web.fetchImpl,
        },
      },
    });
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);

    // Jobs: choosing "across the net" scans only job boards/web, as unverified leads.
    const jobsResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs", action: "source_jobs", job_scope: "web" },
    });
    const jobsCard = jobsResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    expect(jobsCard.run).toMatchObject({ scope: "web", searched_web: true, web_status: "ok", vaultio_match_count: 0, vaultio_external_count: 0, web_count: 10 });
    expect(jobsCard.run.provider).toBe("tavily");
    expect(jobsCard.run.jobs).toHaveLength(3);
    const webJobs = jobsCard.run.jobs.filter((job: any) => job.source === "web_search");
    expect(webJobs).toHaveLength(3);
    for (const job of webJobs) {
      expect(job).toMatchObject({ source: "web_search", confidence: "web_result_unverified", listing_kind: "web_page" });
      expect(job.board).toBeTruthy();
      expect(job.source_label).toContain(job.board);
      expect(job.company).toBeTruthy();
      expect(job.description).toMatch(/Requirements: .*experience with/i);
      expect(job.caveat).toMatch(/listing page was fetched and checked open/i);
    }
    // One targeted site: query per primary board; all 10 candidates passed the
    // fetched-listing check, so no wider fallback query was needed.
    expect(web.searchRequests).toHaveLength(6);
    for (const request of web.searchRequests) expect(request.authorization).toBe("Bearer test-search-key");
    expect(web.searchRequests.every((request) => /^site:/.test(request.query))).toBe(true);
    expect(web.searchRequests[0].query).toMatch(/^site:wellfound\.com/);
    expect(web.searchRequests.some((request) => /^site:workatastartup\.com/.test(request.query))).toBe(true);
    expect(web.searchRequests.every((request) => /Senior Account Executive/.test(request.query))).toBe(true);

    // Choosing "Vaultio jobs" reads the Vaultio matches + cached external listings only.
    const vaultioJobsResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs", action: "source_jobs", job_scope: "vaultio" },
    });
    const vaultioJobsCard = vaultioJobsResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    expect(vaultioJobsCard.run).toMatchObject({ scope: "vaultio", searched_web: false, vaultio_match_count: 1, vaultio_external_count: 1, web_count: 0 });
    expect(env.fake.requests.filter((request) => request.route === "GET /talent/jobs/matches")).toHaveLength(1);

    // Research the cached external BrightSmile job → two web pages fetched and quoted.
    const externalJob = vaultioJobsCard.run.jobs.find((job: any) => job.source === "vaultio_external_cache");
    const researchResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Research BrightSmile Software", job_id: externalJob.id },
    });
    const research = researchResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "company_research").report;
    expect(research.web_research_status).toBe("completed");
    expect(research.search_provider).toBe("tavily");
    expect(research.job.company).toBe("BrightSmile Software");
    // The first 7 research queries; any later search-only lead-fallback queries use site:linkedin.com/in.
    const researchRequests = web.searchRequests.slice(6).filter((request) => !/site:linkedin\.com\/in/.test(request.query));
    expect(researchRequests).toHaveLength(7); // overview, role, two review queries, two social queries, news
    expect(researchRequests.every((request) => /BrightSmile Software/.test(request.query))).toBe(true);
    expect(researchRequests.some((request) => /site:glassdoor\.com OR site:indeed\.com/.test(request.query))).toBe(true);
    expect(researchRequests.some((request) => /site:trustpilot\.com OR site:g2\.com/.test(request.query))).toBe(true);
    expect(researchRequests.some((request) => /site:linkedin\.com/.test(request.query))).toBe(true);
    expect(researchRequests.some((request) => /site:x\.com OR site:twitter\.com OR site:reddit\.com/.test(request.query))).toBe(true);
    expect(web.pageRequests.sort()).toEqual(["/about", "/careers"]);

    const webCitations = research.citations.filter((citation: any) => citation.source_kind === "web_page");
    expect(webCitations.length).toBeGreaterThanOrEqual(2);
    for (const citation of webCitations) {
      expect(citation.url).toMatch(/\/(about|careers)$/);
      expect(citation.title).toMatch(/BrightSmile Software/);
      expect(citation.quote.length).toBeGreaterThan(30);
      expect(Number.isNaN(Date.parse(citation.fetched_at))).toBe(false);
      const pageText = extractReadableText(citation.url.endsWith("/about") ? ABOUT_HTML : CAREERS_HTML).text;
      expect(pageText).toContain(citation.quote); // verbatim, not paraphrased
    }
    expect(webCitations.map((citation: any) => citation.quote).join(" ")).toMatch(/founded in 2018|practice-management tools|hiring Sales Closers/);

    const sourcesByUrl = new Map(research.sources.map((source: any) => [source.url, source]));
    const aboutSource: any = [...sourcesByUrl.values()].find((source: any) => String(source.url).endsWith("/about"));
    const careersSource: any = [...sourcesByUrl.values()].find((source: any) => String(source.url).endsWith("/careers"));
    expect(aboutSource).toMatchObject({ status: "fetched", http_status: 200, provider: "tavily" });
    expect(aboutSource.char_count).toBeGreaterThan(100);
    expect(aboutSource.query).toMatch(/BrightSmile Software/);
    expect(careersSource).toMatchObject({ status: "fetched", http_status: 200 });

    // Every claim in every section carries citation ids that resolve to real citations.
    const citationIds = new Set(research.citations.map((citation: any) => citation.id));
    const webSection = research.sections.find((section: any) => /fetched public pages/i.test(section.heading));
    expect(webSection).toBeTruthy();
    for (const section of research.sections) {
      for (const claim of section.claims) {
        expect(claim.text).toBeTruthy();
        expect(claim.quote).toBeTruthy();
        expect(claim.citation_ids.length).toBeGreaterThan(0);
        for (const id of claim.citation_ids) expect(citationIds.has(id)).toBe(true);
      }
    }
    for (const claim of webSection.claims) {
      const citation = research.citations.find((item: any) => item.id === claim.citation_ids[0]);
      expect(claim.text).toBe(citation.quote);
      expect(claim.quote).toBe(citation.quote);
      expect(citation.source_kind).toBe("web_page");
    }
    // Search-only enrichment may add an honest "no public decision-maker" notice,
    // but there must be no provider/fetch failure notices here.
    expect(research.notices.filter((notice: string) => /failed|could not/i.test(notice))).toEqual([]);
    expect(research.disclosure).toMatch(/does not invent employer facts/i);
    expect(research.solution_angle.cautions.join(" ")).toMatch(/verbatim quote\(s\) from 2 fetched page\(s\)/);
    expect(research.solution_angle.summary).toMatch(/Vaultio-verified B2B Sales/);
    expect(research.solution_angle.job_needs.length).toBeGreaterThan(0);

    // Pitch uses the cited research and still is never sent by Xeera.
    const pitchResponse = await env.json(`/api/conversations/${conversationId}/messages`, { method: "POST", cookie: maya, body: { content: "draft pitch" } });
    const pitch = pitchResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "pitch").pitch;
    expect(pitch.sent_by_xeera).toBe(false);
    expect(pitch.delivery).toBe("draft_ready_not_sent");
    expect(pitch.citations_used.some((citation: any) => /\/about$/.test(citation.url) && citation.quote && citation.fetched_at)).toBe(true);
    expect(pitch.citations_used.some((citation: any) => citation.url === webCitations[0].url)).toBe(true);
    // The only URL in the email is the attached Vaultio Verified profile link.
    expect(pitch.body.replace(/\n\nVaultio Verified profile:[\s\S]*$/, "")).not.toMatch(/https?:\/\//);
    expect(pitch.body).toContain("Vaultio Verified profile: https://vaultio.tech/v/maya-chen");
    expect(pitch.body).not.toMatch(/not sent by Xeera/i);
    expect(pitch.delivery_note).toMatch(/not sent by Xeera/i);
    const approved = await env.json(`/api/talent/pitches/${pitch.id}/approve`, { method: "POST", cookie: maya });
    expect(approved.body.data.status).toBe("approved");
    const exported = await env.json(`/api/talent/pitches/${pitch.id}/export?format=json`, { cookie: maya });
    const parsed = JSON.parse(exported.body.data.content);
    expect(parsed.citations_used.some((citation: any) => citation.url.endsWith("/careers") && ABOUT_HTML !== undefined && citation.quote)).toBe(true);
    expect(parsed.sent_by_xeera).toBe(false);
    expect(JSON.stringify(exported.body)).not.toContain("test-search-key");

    // Researching a web-sourced lead fetches its listing page and cites real listing text.
    const webJob = webJobs[0];
    const webJobPage = BOARD_PAGES[webJob.url!];
    expect(webJobPage).toBeTruthy();
    const webResearchResponse = await env.json("/api/talent/research", { method: "POST", cookie: maya, body: { sourced_job_id: webJob.id } });
    expect(webResearchResponse.status).toBe(201);
    const webResearch = webResearchResponse.body.data;
    expect(webResearch.job.source).toBe("web_search");
    expect(webResearch.job.job_description).toContain(webJobPage.paragraphs[2]);
    const fetchedListing = webResearch.citations.find((citation: any) => citation.url === webJob.url && citation.source_kind === "web_page");
    expect(fetchedListing).toBeTruthy();
    expect(fetchedListing.title).toMatch(/fetched listing page/);
    expect(fetchedListing.fetched_at).not.toBe(webJob.retrieved_at);
    expect(webResearch.sections[0].heading).toBe("What the listing asks for");
    expect(webResearch.sections[0].claims.length).toBeGreaterThan(0);
    for (const claim of webResearch.sections[0].claims) {
      for (const id of claim.citation_ids) {
        const citation = webResearch.citations.find((item: any) => item.id === id);
        expect(citation.url).toBeTruthy();
        expect(citation.quote).toBeTruthy();
        expect(citation.fetched_at).toBeTruthy();
      }
    }
    // The refreshed listing text is persisted on the sourced job record.
    const refreshedJob = await env.json(`/api/talent/jobs/${webJob.id}`, { cookie: maya });
    expect(refreshedJob.body.data.listing_kind).toBe("web_page");
    expect(refreshedJob.body.data.description).toContain(webJobPage.paragraphs[0]);
    // Ledger never contains the search provider key.
    const ledger = await env.json("/api/ledger", { cookie: maya });
    expect(JSON.stringify(ledger.body)).not.toContain("test-search-key");
  });

  it("scans job boards first, rejects non-board hosts, and curates a short list instead of dumping every hit", async () => {
    const web = await startWebFixture({ board: true });
    env = await createTestEnv({
      config: {
        search: {
          provider: "tavily",
          apiKey: "test-search-key",
          baseUrl: web.origin,
          timeoutMs: 4000,
          maxResults: 6,
          allowPrivateHosts: true,
          maxPageChars: 12000,
          fetchImpl: web.fetchImpl,
        },
      },
    });
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);
    const jobsResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs", action: "source_jobs", job_scope: "web" },
    });
    const jobsCard = jobsResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    const run = jobsCard.run;

    // One targeted query per primary board; no generic fallback because boards returned listings.
    expect(web.searchRequests).toHaveLength(6);
    expect(web.searchRequests.every((request) => /^site:/.test(request.query))).toBe(true);
    expect(web.searchRequests.map((request) => request.query.split(/\s+/)[0])).toEqual([
      "site:wellfound.com",
      "site:workatastartup.com",
      "site:jobberman.com",
      "site:greenhouse.io",
      "site:lever.co",
      "site:ashbyhq.com",
    ]);
    expect(web.pageRequests).toHaveLength(0);

    expect(run.scope).toBe("web");
    expect(run.web_status).toBe("ok");
    // 13 board results: minus the non-board example.com URL, minus the careers
    // index and the closed Gusto role → 10 live single-vacancy leads.
    expect(run.web_count).toBe(10);
    expect(run.web_message).toMatch(/Checked 6 job boards via tavily/i);
    expect(run.web_message).toMatch(/Wellfound/i);
    expect(run.web_message).toMatch(/Checked 10 candidate page\(s\)/i);
    expect(run.web_message).toMatch(/filtered 1 unavailable\/index page\(s\), 1 closed\/missing listing\(s\)/i);
    expect(run.jobs).toHaveLength(3); // across the net surfaces the top 3 fits
    expect(run.notes.join(" ")).toMatch(/Shortlisted the top 3 of 10 candidate listing\(s\)/);
    expect(run.jobs.some((job: any) => /^Open roles/i.test(job.title))).toBe(false);
    expect(run.jobs.some((job: any) => /no longer open/i.test(job.snippet ?? ""))).toBe(false);
    for (const job of run.jobs) {
      expect(String(job.title)).not.toMatch(/^Job Application for/i);
      expect(String(job.snippet ?? "")).not.toMatch(/##|\[.*\]\(|https?:\/\//);
    }
    expect(run.jobs.every((job: any) => typeof job.fit_score === "number")).toBe(true);
    expect(run.jobs.map((job: any) => job.fit_score)).toEqual([...run.jobs.map((job: any) => job.fit_score)].sort((a, b) => b - a));

    const boardJobs = run.jobs.filter((job: any) => job.source === "web_search");
    expect(boardJobs.length).toBeGreaterThan(0);
    for (const job of boardJobs) {
      expect(job.board).toBeTruthy();
      expect(job.source_label).toContain(job.board);
      expect(job.confidence).toBe("web_result_unverified");
      expect(job.caveat).toContain(job.board);
      expect(job.match_reasons.some((reason: string) => reason.includes(job.board))).toBe(true);
      expect(String(job.url)).not.toContain("example.com");
    }
    expect(boardJobs.some((job: any) => job.board === "Wellfound")).toBe(true);
    expect(run.jobs.every((job: any) => job.source === "web_search")).toBe(true);

    const companyCounts = new Map<string, number>();
    for (const job of run.jobs) {
      if (!job.company) continue;
      companyCounts.set(job.company, (companyCounts.get(job.company) ?? 0) + 1);
    }
    expect([...companyCounts.values()].every((count) => count <= 2)).toBe(true);

    const jobsMessage = jobsResponse.body.data.messages.at(-1).content;
    expect(jobsMessage).toMatch(/\*\*top 3\*\* fits/i);
    expect(jobsMessage).toMatch(/all job boards and the wider web/i);
    expect(jobsMessage).toMatch(/Job boards & web \(unverified leads\): 10/);
  });

  it("separates quoted review and social evidence and balances fetches across categories", async () => {
    const GLASSDOOR = "https://www.glassdoor.co.uk/Reviews/BrightSmile-Software-Reviews-E1.htm";
    const TRUSTPILOT = "https://www.trustpilot.com/review/brightsmile.co.uk";
    const LINKEDIN = "https://www.linkedin.com/company/brightsmile-software/posts/";
    const REDDIT = "https://www.reddit.com/r/sales/comments/abc/brightsmile/";
    const REVIEW_TEXT = "BrightSmile Software has a 4.1 out of 5 rating on Glassdoor and employees praise the team culture and manager support.";
    const CUSTOMER_TEXT = "Customers rate BrightSmile Software 4.6 out of 5 on Trustpilot and recommend the practice-management tools to other dental clinics.";
    const LINKEDIN_TEXT = "BrightSmile Software posted on LinkedIn that the team is hiring Sales Closers in London to support dental customers.";
    const REDDIT_TEXT = "A sales rep posted on Reddit that BrightSmile Software customers like the onboarding but want more CRM integrations.";
    const pages: Record<string, { title: string; text: string }> = {
      [GLASSDOOR]: { title: "BrightSmile Software Reviews | Glassdoor", text: REVIEW_TEXT },
      [TRUSTPILOT]: { title: "BrightSmile Software Reviews | Trustpilot", text: CUSTOMER_TEXT },
      [LINKEDIN]: { title: "BrightSmile Software on LinkedIn", text: LINKEDIN_TEXT },
      [REDDIT]: { title: "BrightSmile Software on Reddit", text: REDDIT_TEXT },
    };
    const overview = Array.from({ length: 6 }, (_, index) => ({
      title: `BrightSmile Software overview ${index}`,
      url: `https://brightsmile.co.uk/page-${index}`,
      snippet: "BrightSmile Software builds practice-management tools for dental clinics.",
      score: 0.5,
      published_at: null,
    }));
    const result = (title: string, url: string): SearchResult => ({ title, url, snippet: "BrightSmile Software research result.", score: 0.9, published_at: null });
    const provider: SearchProvider = {
      name: "fake_search",
      async search(query: string): Promise<SearchResult[]> {
        if (/employee reviews/.test(query)) return [result("BrightSmile Software Reviews", GLASSDOOR)];
        if (/customer reviews/.test(query)) return [result("BrightSmile Software Trustpilot", TRUSTPILOT)];
        if (/site:linkedin\.com/.test(query)) return [result("BrightSmile Software LinkedIn", LINKEDIN)];
        if (/site:x\.com/.test(query)) return [result("BrightSmile Software Reddit", REDDIT)];
        if (/company overview/.test(query)) return overview;
        return [];
      },
    };
    const fetched: string[] = [];
    const fakeFetch = (async (input: any) => {
      const url = String(input);
      fetched.push(url);
      const page = pages[url];
      if (!page) {
        return new Response(`<html><head><title>Overview</title></head><body><main><p>BrightSmile Software builds practice-management tools for dental clinics.</p></main></body></html>`, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      }
      return new Response(`<html><head><title>${page.title}</title></head><body><main><p>${page.text}</p></main></body></html>`, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }) as typeof fetch;
    const job: SourcedJob = {
      id: "job-1",
      organization_id: "org-1",
      source: "vaultio_match",
      source_label: "Vaultio",
      vaultio_job_id: "v1",
      title: "Senior Account Executive",
      company: "BrightSmile Software",
      location: "London, UK",
      url: "https://brightsmile.co.uk/careers/senior-account-executive",
      description: "BrightSmile Software is hiring a Senior Account Executive to sell practice-management software to dental clinics.",
      snippet: null,
      salary: null,
      job_type: "Full-time",
      required_skills: ["B2B Sales", "CRM"],
      match_score: 80,
      match_reasons: [],
      confidence: "vaultio_recommended",
      caveat: "Listed in Vaultio.",
      posted_at: null,
      retrieved_at: "2026-12-17T00:00:00.000Z",
    };
    const search = {
      provider: "fake",
      apiKey: "k",
      baseUrl: null,
      timeoutMs: 1000,
      maxResults: 6,
      allowPrivateHosts: false,
      maxPageChars: 5000,
    };
    const report = await buildCompanyResearch({
      organizationId: "org-1",
      job,
      talentReport: null,
      provider,
      search,
      fetchImpl: fakeFetch,
    });

    // Review and social pages are fetched even though the overview query returned six pages.
    expect([...fetched].sort()).toEqual([GLASSDOOR, TRUSTPILOT, LINKEDIN, REDDIT, "https://brightsmile.co.uk/page-0", "https://brightsmile.co.uk/page-1"].sort());
    expect(report.web_research_status).toBe("completed");

    const reviewSection = report.sections.find((section) => /customers and employees say/i.test(section.heading));
    const socialSection = report.sections.find((section) => /people say publicly/i.test(section.heading));
    expect(reviewSection).toBeTruthy();
    expect(socialSection).toBeTruthy();
    expect(reviewSection!.claims.map((claim) => claim.quote)).toEqual(expect.arrayContaining([REVIEW_TEXT, CUSTOMER_TEXT]));
    expect(socialSection!.claims.map((claim) => claim.quote)).toEqual(expect.arrayContaining([LINKEDIN_TEXT, REDDIT_TEXT]));
    expect(reviewSection!.heading).toMatch(/fetched review pages/i);
    for (const claim of [...reviewSection!.claims, ...socialSection!.claims]) {
      const citation = report.citations.find((item) => item.id === claim.citation_ids[0]);
      expect(citation).toBeTruthy();
      expect(citation!.source_kind).toBe("web_page");
      expect(citation!.quote).toBe(claim.quote);
      expect(claim.text).toBe(claim.quote);
      expect(citation!.fetched_at).toBeTruthy();
    }
    expect(report.unknowns.join(" ")).not.toMatch(/No fetched customer or employee review/i);
    expect(report.unknowns.join(" ")).not.toMatch(/No fetched public social/i);
    expect(report.solution_angle.cautions.join(" ")).toMatch(/2 fetched review page\(s\)/);
    expect(report.solution_angle.cautions.join(" ")).toMatch(/2 fetched page\(s\)/);

    // Without any fetched review/social page, the report says so instead of inventing a rating.
    const plainProvider: SearchProvider = {
      name: "fake_search",
      async search(): Promise<SearchResult[]> {
        return [result("BrightSmile Software overview", "https://brightsmile.co.uk/page-0")];
      },
    };
    const plain = await buildCompanyResearch({
      organizationId: "org-1",
      job,
      talentReport: null,
      provider: plainProvider,
      search,
      fetchImpl: fakeFetch,
    });
    expect(plain.sections.some((section) => /customers and employees say|people say publicly/i.test(section.heading))).toBe(false);
    expect(plain.unknowns.join(" ")).toMatch(/No fetched customer or employee review page/i);
    expect(plain.unknowns.join(" ")).toMatch(/No fetched public social or community post/i);
    expect(plain.solution_angle.cautions.join(" ")).toMatch(/No fetched review page was available, so no ratings are claimed/i);
    expect(plain.solution_angle.cautions.join(" ")).toMatch(/No fetched social\/community page was available/i);
  });

  it("ignores scraped job-board chrome so the solution angle stays readable", async () => {
    const JUNK = "Job Title, Company or Keyword Fully RemoteHybridOn Site No Results Found No Results Found Python (3250)AWS (1554)Excel (1535)AI (1270)Kubernetes (1076)Salesforce (1028)APIs (922)Go (911)C/Cd (894)GCP (894)TypeScript (858)C++ (854)Azure (852)MS Office (794)Java (778)Machine Learning (719)React (666)Artificial Intelligence (633)SaaS (596)";
    expect(isPageNoise(JUNK)).toBe(true);
    expect(isPageNoise("BrightSmile Software builds practice-management tools for dental clinics.")).toBe(false);
    expect(pickQuotes(`${JUNK}\nBrightSmile Software builds practice-management tools for dental clinics across the United Kingdom.`, {
      company: "BrightSmile Software",
      roleTitle: "Senior Account Executive",
      skills: ["B2B Sales"],
    })).not.toContain(JUNK);

    const search = {
      provider: "none",
      apiKey: null,
      baseUrl: null,
      timeoutMs: 1000,
      maxResults: 6,
      allowPrivateHosts: false,
      maxPageChars: 5000,
    };
    const job: SourcedJob = {
      id: "job-junk",
      organization_id: "org-1",
      source: "web_search",
      source_label: "firecrawl web search",
      vaultio_job_id: null,
      title: "Top Hybrid Software Engineer Jobs in San Francisco, CA",
      company: null,
      location: null,
      url: "https://www.ziprecruiter.com/Jobs/Hybrid-Software-Engineer",
      description: `${JUNK}\nBrightSmile Software builds practice-management tools for dental clinics across the United Kingdom.`,
      snippet: JUNK,
      salary: null,
      job_type: null,
      required_skills: [],
      match_score: null,
      match_reasons: [],
      confidence: "web_result_unverified",
      caveat: "Unverified.",
      posted_at: null,
      retrieved_at: "2026-12-18T00:00:00.000Z",
    };
    const report = await buildCompanyResearch({
      organizationId: "org-1",
      job,
      talentReport: null,
      provider: null,
      search,
    });
    expect(report.solution_angle.summary).not.toMatch(/No Results Found|Fully RemoteHybridOn Site|Job Title, Company or Keyword/i);
    expect(report.solution_angle.summary).toContain("BrightSmile Software builds practice-management tools");
    expect(report.solution_angle.job_needs).toHaveLength(1);
    expect(report.solution_angle.job_needs[0].text).toBe("BrightSmile Software builds practice-management tools for dental clinics across the United Kingdom.");
    expect(JSON.stringify(report.citations)).not.toContain("No Results Found");
  });

  it("degrades honestly when a fetched page fails or search errors", async () => {
    const broken = await startWebFixture({ results: "broken", board: true });
    env = await createTestEnv({
      config: {
        search: {
          provider: "tavily",
          apiKey: "test-search-key",
          baseUrl: broken.origin,
          timeoutMs: 4000,
          maxResults: 6,
          allowPrivateHosts: true,
          maxPageChars: 12000,
          fetchImpl: broken.fetchImpl,
        },
      },
    });
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);
    const vaultioJobs = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs", action: "source_jobs", job_scope: "vaultio" },
    });
    const vaultioJobsCard = vaultioJobs.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    const externalJob = vaultioJobsCard.run.jobs.find((job: any) => job.source === "vaultio_external_cache");
    const webJobsResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs", action: "source_jobs", job_scope: "web" },
    });
    const jobsCard = webJobsResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    const researchResponse = await env.json("/api/talent/research", { method: "POST", cookie: maya, body: { sourced_job_id: externalJob.id } });
    expect(researchResponse.status).toBe(201);
    const research = researchResponse.body.data;
    expect(research.web_research_status).toBe("partial");
    expect(research.citations.filter((citation: any) => citation.source_kind === "web_page")).toHaveLength(0);
    expect(research.sources.some((source: any) => source.status === "failed" && /http_404/.test(source.error))).toBe(true);
    expect(research.notices.join(" ")).toMatch(/none could be fetched/i);
    expect(research.notices.join(" ")).toMatch(/not treated as cited evidence/i);
    expect(research.sections.every((section: any) => /listing/i.test(section.heading))).toBe(true);
    expect(research.solution_angle.cautions.join(" ")).toMatch(/No public pages were fetched/i);

    // Board leads were fetched and validated at sourcing time; if the listing
    // page goes stale before research, it falls back to its snippet, honestly labelled.
    const brokenWebJob = jobsCard.run.jobs.find((job: any) => job.source === "web_search");
    expect(brokenWebJob).toBeTruthy();
    broken.failingPages.add(brokenWebJob.url);
    const brokenWebResearch = await env.json("/api/talent/research", { method: "POST", cookie: maya, body: { sourced_job_id: brokenWebJob.id } });
    expect(brokenWebResearch.status).toBe(201);
    const snippetListing = brokenWebResearch.body.data.citations.find((citation: any) => citation.url === brokenWebJob.url);
    expect(snippetListing).toBeTruthy();
    expect(snippetListing.source_kind).toBe("search_result");
    expect(snippetListing.quote.length).toBeGreaterThan(10);
    expect(brokenWebResearch.body.data.notices.join(" ")).toMatch(/Could not fetch the listing page/i);
    expect(brokenWebResearch.body.data.notices.join(" ")).toMatch(/search-result snippet/i);

    await env.cleanup();
    env = null;
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;

    const failing = await startWebFixture({ results: "search_error" });
    env = await createTestEnv({
      config: {
        search: {
          provider: "tavily",
          apiKey: "test-search-key",
          baseUrl: failing.origin,
          timeoutMs: 4000,
          maxResults: 6,
          allowPrivateHosts: true,
          maxPageChars: 12000,
        },
      },
    });
    registerTalentKey(env);
    const maya2 = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId2 = await completeIntake(env, maya2);
    const vaultioJobs2 = await env.json(`/api/conversations/${conversationId2}/messages`, {
      method: "POST",
      cookie: maya2,
      body: { content: "find jobs", action: "source_jobs", job_scope: "vaultio" },
    });
    const externalJob2 = vaultioJobs2.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs").run.jobs.find((job: any) => job.source === "vaultio_external_cache");
    const jobs2 = await env.json(`/api/conversations/${conversationId2}/messages`, {
      method: "POST",
      cookie: maya2,
      body: { content: "find jobs", action: "source_jobs", job_scope: "web" },
    });
    const jobsCard2 = jobs2.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    expect(jobsCard2.run).toMatchObject({ scope: "web", searched_web: true, web_status: "error", web_count: 0, vaultio_match_count: 0, vaultio_external_count: 0 });
    expect(jobsCard2.run.web_message).toMatch(/Web search failed/i);
    const jobs2Message = jobs2.body.data.messages.at(-1).content;
    expect(jobs2Message).toMatch(/Job boards & web \(unverified leads\): 0/);

    const research2 = await env.json("/api/talent/research", { method: "POST", cookie: maya2, body: { sourced_job_id: externalJob2.id } });
    expect(research2.status).toBe(201);
    expect(research2.body.data.web_research_status).toBe("no_results");
    expect(research2.body.data.sources).toHaveLength(0);
    expect(research2.body.data.notices.join(" ")).toMatch(/Web search failed/i);
    expect(research2.body.data.solution_angle.cautions.join(" ")).toMatch(/No public pages were fetched/i);
  });
});

describe("customer pain points and candidate questions", () => {
  const painJob = (): SourcedJob => ({
    id: "job-brightsmile",
    organization_id: "org-1",
    source: "vaultio_match",
    source_label: "Vaultio",
    vaultio_job_id: "v1",
    title: "Senior Account Executive",
    company: "BrightSmile Software",
    location: "London, UK",
    url: "https://brightsmile.co.uk/careers/senior-account-executive",
    description: "BrightSmile Software is hiring a Senior Account Executive to own the full sales cycle for dental clinics. Requirements: 5+ years of experience with B2B Sales and CRM.",
    snippet: null,
    salary: null,
    job_type: "Full-time",
    required_skills: ["B2B Sales", "CRM"],
    match_score: 80,
    match_reasons: [],
    confidence: "vaultio_recommended",
    caveat: "Listed in Vaultio.",
    posted_at: null,
    retrieved_at: "2026-12-17T00:00:00.000Z",
  });

  it("extracts only verbatim complaint sentences from review and community hosts", () => {
    const positive = "BrightSmile Software has a 4.1 out of 5 rating and customers love the onboarding.";
    const complaint = "I wish the reporting dashboard were faster; pulling monthly clinic reports is slow and manual.";
    const supportComplaint = "Support is slow to respond when our clinic has a billing question.";
    const trustpilot = extractCustomerPainQuotes(`${positive}\n${complaint}\n${supportComplaint}`, {
      company: "BrightSmile Software",
      roleTitle: "Senior Account Executive",
      skills: ["B2B Sales", "CRM"],
      url: "https://www.trustpilot.com/review/brightsmile.co.uk",
    }, 2);
    expect(trustpilot.length).toBeGreaterThan(0);
    expect(trustpilot.every((item) => item.source === "customer_review")).toBe(true);
    expect(trustpilot.map((item) => item.quote)).toContain(complaint);
    expect(trustpilot.map((item) => item.quote)).not.toContain(positive);
    for (const item of trustpilot) expect(`${positive}\n${complaint}\n${supportComplaint}`).toContain(item.quote);

    const redditComplaint = "The billing integration is frustrating because it doesn't sync payments with our practice software and we have to re-enter claims manually.";
    const community = extractCustomerPainQuotes(redditComplaint, {
      company: "BrightSmile Software",
      roleTitle: "Senior Account Executive",
      skills: ["B2B Sales", "CRM"],
      url: "https://www.reddit.com/r/dentistry/comments/abc/brightsmile/",
    });
    expect(community).toEqual([{ quote: redditComplaint, source: "community" }]);

    // A review page about another company must not yield pain points for this company.
    expect(extractCustomerPainQuotes("Acme Corp customers wish the dashboard were faster and manual.", {
      company: "BrightSmile Software",
      roleTitle: "Senior Account Executive",
      skills: ["B2B Sales", "CRM"],
      url: "https://www.trustpilot.com/review/acme.example",
    })).toEqual([]);
    // Vendor marketing copy is not a customer complaint.
    expect(extractCustomerPainQuotes("BrightSmile Software customers want better reporting; our new release improves it for every clinic.", {
      company: "BrightSmile Software",
      roleTitle: "Senior Account Executive",
      skills: ["B2B Sales", "CRM"],
      url: "https://www.trustpilot.com/review/brightsmile.co.uk",
    })).toEqual([]);

    // Employee reviews without a customer/product context are not customer pain points.
    const employeeGripe = "Management is disorganized and the bonus structure is frustratingly unclear.";
    expect(extractCustomerPainQuotes(employeeGripe, {
      company: "BrightSmile Software",
      roleTitle: "Senior Account Executive",
      skills: ["B2B Sales", "CRM"],
      url: "https://www.glassdoor.co.uk/Reviews/BrightSmile-Software-Reviews-E1.htm",
    })).toEqual([]);

    // Pages that are not review/community sources never yield pain points.
    expect(extractCustomerPainQuotes(complaint, {
      company: "BrightSmile Software",
      roleTitle: "Senior Account Executive",
      skills: ["B2B Sales", "CRM"],
      url: "https://brightsmile.co.uk/blog/product-update",
    })).toEqual([]);
  });

  it("builds 2-3 deterministic solution questions from cited pain points then listing needs", () => {
    const painPoints = [
      {
        id: "p1",
        text: "Reporting is slow and manual.",
        quote: "I wish the reporting dashboard were faster; pulling monthly clinic reports is slow and manual.",
        citation_id: "c1",
        source: "customer_review" as const,
      },
      {
        id: "p2",
        text: "Billing integration does not sync payments.",
        quote: "The billing integration is frustrating because it doesn't sync payments with our practice software and we have to re-enter claims manually.",
        citation_id: "c2",
        source: "community" as const,
      },
    ];
    const jobNeeds = [
      { text: "B2B Sales", quote: "Requirements: 5+ years of experience with B2B Sales and CRM.", citation_id: "c3" },
      { text: "CRM", quote: "Requirements: 5+ years of experience with B2B Sales and CRM.", citation_id: "c3" },
      { text: "Negotiation", quote: "Strong negotiation skills.", citation_id: "c3" },
    ];
    const questions = buildCandidateQuestions({
      job: { title: "Senior Account Executive", company: "BrightSmile Software" },
      painPoints,
      jobNeeds,
    });
    expect(questions).toHaveLength(3);
    expect(questions.map((question) => question.id)).toEqual(["pain-1", "pain-2", "need-3"]);
    expect(questions.map((question) => question.basis)).toEqual(["customer_pain", "customer_pain", "listing_requirement"]);
    expect(questions.map((question) => question.citation_id)).toEqual(["c1", "c2", "c3"]);
    expect(questions.every((question) => question.answer === null)).toBe(true);
    expect(questions[0].question).toContain("I wish the reporting dashboard were faster");
    expect(questions[0].question).toMatch(/customer review/i);
    expect(questions[0].question).toMatch(/Senior Account Executive at BrightSmile Software/);
    expect(questions[1].question).toMatch(/community post/i);
    expect(questions[2].question).toContain("B2B Sales");

    const onePain = buildCandidateQuestions({
      job: { title: "Senior Account Executive", company: null },
      painPoints: [painPoints[0]],
      jobNeeds,
    });
    expect(onePain).toHaveLength(3);
    expect(onePain.map((question) => question.basis)).toEqual(["customer_pain", "listing_requirement", "listing_requirement"]);

    const generic = buildCandidateQuestions({
      job: { title: "Senior Account Executive", company: "BrightSmile Software" },
      painPoints: [],
      jobNeeds: [],
    });
    expect(generic).toHaveLength(1);
    expect(generic[0]).toMatchObject({ id: "need-1", basis: "listing_requirement", citation_id: null, answer: null });
    expect(generic[0].question).toMatch(/first 90 days/i);
  });

  it("cites extracted pain points in research, writes the pain section, and asks the candidate how they would solve them", async () => {
    const TRUSTPILOT = "https://www.trustpilot.com/review/brightsmile.co.uk";
    const REDDIT = "https://www.reddit.com/r/dentistry/comments/abc/brightsmile/";
    const GLASSDOOR = "https://www.glassdoor.co.uk/Reviews/BrightSmile-Software-Reviews-E1.htm";
    const OVERVIEW = "https://brightsmile.co.uk/about";
    const TRUSTPILOT_TEXT = "Customers rate BrightSmile Software 4.6 out of 5 on Trustpilot and recommend the practice-management tools to other dental clinics.\nI wish the reporting dashboard were faster; pulling monthly clinic reports is slow and manual.";
    const REDDIT_TEXT = "Our clinic switched to BrightSmile Software last year and the onboarding was smooth.\nThe billing integration is frustrating because it doesn't sync payments with our practice software and we have to re-enter claims manually.";
    const GLASSDOOR_TEXT = "Management is disorganized and the bonus structure is frustratingly unclear.";
    const pages: Record<string, { title: string; text: string }> = {
      [TRUSTPILOT]: { title: "BrightSmile Software Reviews | Trustpilot", text: TRUSTPILOT_TEXT },
      [REDDIT]: { title: "BrightSmile Software on Reddit", text: REDDIT_TEXT },
      [GLASSDOOR]: { title: "BrightSmile Software Reviews | Glassdoor", text: GLASSDOOR_TEXT },
      [OVERVIEW]: { title: "About BrightSmile Software", text: "BrightSmile Software builds practice-management tools for dental clinics across the United Kingdom." },
    };
    const result = (title: string, url: string): SearchResult => ({ title, url, snippet: "BrightSmile Software research result.", score: 0.9, published_at: null });
    const provider: SearchProvider = {
      name: "fake_search",
      async search(query: string): Promise<SearchResult[]> {
        if (/employee reviews/.test(query)) return [result("BrightSmile Software Reviews | Glassdoor", GLASSDOOR)];
        if (/customer reviews/.test(query)) return [result("BrightSmile Software Reviews | Trustpilot", TRUSTPILOT)];
        if (/site:x\.com/.test(query)) return [result("BrightSmile Software on Reddit", REDDIT)];
        if (/company overview|role|news funding/.test(query)) return [result("BrightSmile Software overview", OVERVIEW)];
        return [];
      },
    };
    const fakeFetch = (async (input: any) => {
      const url = String(input);
      const page = pages[url];
      if (!page) return new Response("<html><body><main><p>Unavailable.</p></main></body></html>", { status: 404 });
      return new Response(`<html><head><title>${page.title}</title></head><body><main>${page.text.split("\n").map((text) => `<p>${text}</p>`).join("")}</main></body></html>`, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as typeof fetch;
    const search = {
      provider: "fake",
      apiKey: "k",
      baseUrl: null,
      timeoutMs: 1000,
      maxResults: 6,
      allowPrivateHosts: false,
      maxPageChars: 5000,
    };
    const report = await buildCompanyResearch({
      organizationId: "org-1",
      job: painJob(),
      talentReport: null,
      provider,
      search,
      fetchImpl: fakeFetch,
    });

    const pains = report.solution_angle.customer_pain_points ?? [];
    expect(pains).toHaveLength(2);
    expect(pains.map((pain) => pain.source)).toEqual(["community", "customer_review"]);
    expect(pains[0].quote).toBe("The billing integration is frustrating because it doesn't sync payments with our practice software and we have to re-enter claims manually.");
    expect(pains[1].quote).toBe("I wish the reporting dashboard were faster; pulling monthly clinic reports is slow and manual.");
    expect(JSON.stringify(pains)).not.toContain("frustratingly unclear");
    for (const pain of pains) {
      const citation = report.citations.find((item) => item.id === pain.citation_id);
      expect(citation).toBeTruthy();
      expect(citation!.source_kind).toBe("web_page");
      expect(citation!.quote).toBe(pain.quote);
      expect(citation!.fetched_at).toBeTruthy();
      expect([TRUSTPILOT, REDDIT]).toContain(citation!.url);
    }

    const painSection = report.sections.find((section) => /customer pain points/i.test(section.heading));
    expect(painSection).toBeTruthy();
    expect(painSection!.claims.map((claim) => claim.quote)).toEqual(pains.map((pain) => pain.quote));
    for (const claim of painSection!.claims) {
      expect(pains.some((pain) => pain.citation_id === claim.citation_ids[0])).toBe(true);
    }
    expect(report.solution_angle.summary).toContain(pains[0].quote);
    expect(report.unknowns.join(" ")).toMatch(/individual complaints quoted from public pages/i);
    expect(report.solution_angle.cautions.join(" ")).toMatch(/2 cited review\/community quote\(s\)/i);
    expect(report.solution_angle.cautions.join(" ")).toMatch(/individual complaints are signals, not a survey/i);

    const questions = report.candidate_questions ?? [];
    expect(questions).toHaveLength(3);
    expect(questions.map((question) => question.basis)).toEqual(["customer_pain", "customer_pain", "listing_requirement"]);
    expect(questions[0]).toMatchObject({ id: "pain-1", citation_id: pains[0].citation_id, answer: null });
    expect(questions[0].question).toContain(pains[0].quote);
    expect(questions[0].question).toMatch(/community post/i);
    expect(questions[1]).toMatchObject({ id: "pain-2", citation_id: pains[1].citation_id, answer: null });
    expect(questions[1].question).toContain(pains[1].quote);
    expect(questions[1].question).toMatch(/customer review/i);
    expect(questions[2].basis).toBe("listing_requirement");
    expect(questions[2].citation_id).toBe(report.solution_angle.job_needs[0].citation_id);
    expect(report.candidate_questions_skipped).toBe(false);
  });

  it("asks the candidate before the pitch, saves or skips their answers, and uses answers in a grounded pitch", async () => {
    const web = await startWebFixture({ board: true, customer: true });
    env = await createTestEnv({
      config: {
        search: {
          provider: "tavily",
          apiKey: "test-search-key",
          baseUrl: web.origin,
          timeoutMs: 4000,
          maxResults: 6,
          allowPrivateHosts: true,
          maxPageChars: 12000,
          fetchImpl: web.fetchImpl,
        },
      },
    });
    registerTalentKey(env);
    const maya = await env.login("maya@talent.xeera.dev");
    await connectTalentVaultio(env);
    const conversationId = await completeIntake(env, maya);

    const jobsResponse = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "find jobs", action: "source_jobs", job_scope: "web" },
    });
    const jobsCard = jobsResponse.body.data.messages.at(-1).metadata.cards.find((card: any) => card.type === "jobs");
    const webJob = jobsCard.run.jobs.find((job: any) => job.source === "web_search");
    expect(webJob).toBeTruthy();

    const researchMessage = await env.json(`/api/conversations/${conversationId}/messages`, {
      method: "POST",
      cookie: maya,
      body: { content: "Research this company", job_id: webJob.id },
    });
    const cards = researchMessage.body.data.messages.at(-1).metadata.cards;
    const researchCard = cards.find((card: any) => card.type === "company_research");
    const questionsCard = cards.find((card: any) => card.type === "research_questions");
    expect(researchCard).toBeTruthy();
    expect(questionsCard).toBeTruthy();
    const research = researchCard.report;
    expect(questionsCard.research.id).toBe(research.id);
    expect(researchMessage.body.data.messages.at(-1).content).toMatch(/Before I draft your pitch/i);

    const pains = research.solution_angle.customer_pain_points ?? [];
    expect(pains.map((pain: any) => pain.quote)).toEqual(
      expect.arrayContaining([
        CUSTOMER_REVIEW_TEXT,
        COMMUNITY_TEXT,
      ]),
    );
    expect(pains.map((pain: any) => pain.source)).toEqual(expect.arrayContaining(["customer_review", "community"]));
    const questions = research.candidate_questions ?? [];
    expect(questions.length).toBeGreaterThanOrEqual(2);
    expect(questions[0].basis).toBe("customer_pain");
    expect(questions[0].answer).toBeNull();
    expect(questionsCard.research.candidate_questions[0].id).toBe(questions[0].id);

    // Unknown question ids and empty answers are rejected.
    const unknown = await env.json(`/api/talent/research/${research.id}/answers`, {
      method: "POST",
      cookie: maya,
      body: { answers: { "not-a-question": "Hello" } },
    });
    expect(unknown.status).toBe(400);
    const empty = await env.json(`/api/talent/research/${research.id}/answers`, {
      method: "POST",
      cookie: maya,
      body: { answers: { [questions[0].id]: "   " } },
    });
    expect(empty.status).toBe(400);

    const planOne = "In my first two weeks I would interview clinic managers, instrument the reporting flow, and ship a weekly automated report that removes the manual pull.";
    const planTwo = "I would map the billing sync failures with support and engineering, then automate payment reconciliation so claims are not re-entered.";
    const saved = await env.json(`/api/talent/research/${research.id}/answers`, {
      method: "POST",
      cookie: maya,
      body: { answers: { [questions[0].id]: planOne, [questions[1].id]: planTwo } },
    });
    expect(saved.status).toBe(200);
    const savedReport = saved.body.data;
    expect(savedReport.candidate_questions_skipped).toBe(false);
    expect(savedReport.candidate_questions[0].answer).toBe(planOne);
    expect(savedReport.candidate_questions[1].answer).toBe(planTwo);
    expect(savedReport.candidate_questions.slice(2).every((question: any) => question.answer === null)).toBe(true);
    const fetched = await env.json(`/api/talent/research/${research.id}`, { cookie: maya });
    expect(fetched.body.data.candidate_questions[0].answer).toBe(planOne);

    // Answers are the candidate's proposed approach, not new verified evidence.
    const draft = await env.json("/api/talent/pitches", {
      method: "POST",
      cookie: maya,
      body: { research_report_id: research.id },
    });
    expect(draft.status).toBe(201);
    const pitch = draft.body.data;
    expect(pitch.model.provider).toBe("deterministic");
    expect(pitch.solution_answers_used).toEqual([
      { question: questions[0].question, answer: planOne },
      { question: questions[1].question, answer: planTwo },
    ]);
    expect(pitch.approach).toContain(`My plan: ${planOne}`);
    expect(pitch.body).toContain(planOne);
    expect(pitch.body).toContain(planTwo);
    expect(pitch.problem).toContain(pains[0].quote);
    expect(pitch.citations_used.some((citation: any) => citation.id === pains[0].citation_id)).toBe(true);
    expect(pitch.caveats.join(" ")).toMatch(/your own proposed approach.*not Vaultio-verified evidence/i);
    expect(pitch.delivery).toBe("draft_ready_not_sent");
    expect(pitch.sent_by_xeera).toBe(false);
    expect(pitch.body).toContain("Vaultio Verified profile: https://vaultio.tech/v/maya-chen");

    // Skipping clears answers and drafts a pitch from the cited research alone.
    // Use a second sourced job (different company) because the weekly rule
    // hands back the existing draft for the first company.
    const secondJob = jobsCard.run.jobs.find((job: any) => job.source === "web_search" && job.company !== webJob.company);
    expect(secondJob).toBeTruthy();
    const secondResearch = await env.json("/api/talent/research", {
      method: "POST",
      cookie: maya,
      body: { sourced_job_id: secondJob.id },
    });
    expect(secondResearch.status).toBe(201);
    const secondReport = secondResearch.body.data;
    expect((secondReport.candidate_questions ?? []).length).toBeGreaterThan(0);
    const skipped = await env.json(`/api/talent/research/${secondReport.id}/answers`, {
      method: "POST",
      cookie: maya,
      body: { skipped: true },
    });
    expect(skipped.status).toBe(200);
    expect(skipped.body.data.candidate_questions_skipped).toBe(true);
    expect(skipped.body.data.candidate_questions.every((question: any) => question.answer === null)).toBe(true);

    const draftWithout = await env.json("/api/talent/pitches", {
      method: "POST",
      cookie: maya,
      body: { research_report_id: secondReport.id },
    });
    expect(draftWithout.status).toBe(201);
    const fallbackPitch = draftWithout.body.data;
    expect(fallbackPitch.research_report_id).toBe(secondReport.id);
    expect(fallbackPitch.solution_answers_used).toEqual([]);
    expect(fallbackPitch.approach).not.toContain("My plan:");
    expect(fallbackPitch.body).not.toContain(planOne);
    expect(fallbackPitch.sent_by_xeera).toBe(false);
  });
});

describe("talent verification report guidance", () => {
  it("never upgrades labels and deep-links verification steps for an incomplete profile", () => {
    const profile = buildTalentProfile();
    profile.bio = null;
    profile.profession = null;
    profile.skills = ["Negotiation", "Pipeline Management"];
    profile.is_verified = false;
    profile.verified_profile = null;
    const evidence = buildTalentEvidence();
    evidence.online_presence = null;
    evidence.verified_skill_assessments = [];
    evidence.evidence_items = [
      { ...evidence.evidence_items[1], skill: "Negotiation", status: "partial", evidence_summary: "Some negotiation work evidence." },
    ];
    evidence.pending_assessments = [];

    const report = buildTalentVerificationReport({
      organizationId: "org",
      reportId: "rep-1",
      generatedAt: "2026-12-17T10:00:00.000Z",
      vaultioAppBaseUrl: "https://vaultio.tech/",
      profile,
      evidence,
      intake: { ...emptyIntake(), skills: "B2B Sales, CRM" },
    });

    expect(report.verified_skills).toEqual([expect.objectContaining({ skill: "Negotiation", status: "partial" })]);
    expect(report.strengths).toEqual([]);
    expect(report.gaps).toEqual(expect.arrayContaining([
      expect.objectContaining({ skill: "Pipeline Management", status: "not_shown" }),
      expect.objectContaining({ skill: "B2B Sales", status: "not_shown" }),
      expect.objectContaining({ skill: "CRM", status: "not_shown" }),
    ]));
    expect(report.gaps.every((gap) => gap.status !== "proven")).toBe(true);
    const kinds = report.verification_steps.map((step) => step.kind);
    expect(kinds).toEqual(expect.arrayContaining(["skill_assessment", "github", "profile", "jobs"]));
    expect(report.verification_steps.filter((step) => step.url === "https://vaultio.tech/profile").length).toBeGreaterThanOrEqual(2);
    expect(report.verification_steps.every((step) => step.url.startsWith("https://vaultio.tech/"))).toBe(true);
    expect(report.notices.join(" ")).toMatch(/not marked as verified/i);
    expect(report.notices.join(" ")).toMatch(/No skills are labelled proven yet/i);
    expect(report.talent.id).toBe(TALENT_PROFILE_ID);
    expect(report.online_presence).toBeNull();
  });

  it("downgrades expired assessment evidence so it is never shown as proven", () => {
    const profile = buildTalentProfile();
    const evidence = buildTalentEvidence();
    const report = buildTalentVerificationReport({
      organizationId: "org",
      reportId: "rep-expired",
      generatedAt: "2027-12-06T10:00:00.000Z",
      vaultioAppBaseUrl: "https://vaultio.tech/",
      profile,
      evidence,
      nowMs: Date.parse("2027-12-06T10:00:00.000Z"),
    });
    const b2b = report.verified_skills.find((item) => item.skill === "B2B Sales");
    expect(b2b?.status).toBe("partial");
    expect(b2b?.summary).toMatch(/expired/i);
    expect(report.strengths.some((line) => /B2B Sales/.test(line))).toBe(false);
    const check = report.assessment_checks.find((item) => item.skill_names.includes("B2B Sales"));
    expect(check?.expired).toBe(true);
    expect(report.gaps.some((gap) => gap.skill === "B2B Sales" && gap.status === "partial")).toBe(true);
  });
});
