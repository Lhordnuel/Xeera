import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { SearchResult, SourcedJob } from "../src/shared/domain";
import { createSearchProvider, extractReadableText, fetchPage, isPrivateHost, type SearchProvider } from "../src/server/research/provider";
import { buildCompanyResearch, isPageNoise, pickQuotes } from "../src/server/talent/research";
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
}

const BOARD_RESULTS: Record<string, Array<{ title: string; url: string; content: string; score: number }>> = {
  "site:wellfound.com": [
    { title: "Senior Account Executive at BrightSmile Software | Wellfound", url: "https://wellfound.com/jobs/1001", content: "Senior Account Executive at BrightSmile Software. Remote. B2B Sales and CRM.", score: 0.9 },
    { title: "Account Executive - BrightSmile Software", url: "https://wellfound.com/jobs/1002", content: "Account Executive. Remote. B2B Sales.", score: 0.8 },
    { title: "Senior Account Executive at BrightSmile Software", url: "https://wellfound.com/jobs/1003", content: "Third listing at the same company.", score: 0.7 },
  ],
  "site:workatastartup.com": [
    { title: "Senior Account Executive at Nova Robotics | Work at a Startup", url: "https://www.workatastartup.com/jobs/2001", content: "Senior Account Executive at Nova Robotics. Remote. B2B Sales and CRM.", score: 0.85 },
    { title: "Not a board listing", url: "https://example.com/job/999", content: "Should be rejected because it is not a job-board host.", score: 0.5 },
  ],
  "site:jobberman.com": [
    { title: "Senior Account Executive at Lagos Health Tech", url: "https://www.jobberman.com/jobs/3001", content: "Senior Account Executive. Lagos, Nigeria. B2B Sales.", score: 0.8 },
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

async function startWebFixture(options: { results?: "ok" | "broken" | "search_error"; includeMissing?: boolean; board?: boolean } = {}): Promise<WebFixture> {
  const searchRequests: WebFixture["searchRequests"] = [];
  const pageRequests: string[] = [];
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
  return { origin: `http://127.0.0.1:${address.port}`, searchRequests, pageRequests };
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
    expect(isPrivateHost("service.internal")).toBe(true);
    expect(isPrivateHost("example.com")).toBe(false);
    expect(isPrivateHost("172.32.0.1")).toBe(false);

    let called = false;
    const fakeFetch = (async () => { called = true; return new Response("nope"); }) as typeof fetch;
    await expect(fetchPage("http://127.0.0.1:9/secret", { allowPrivateHosts: false, timeoutMs: 500, maxChars: 1000, fetchImpl: fakeFetch }))
      .rejects.toMatchObject({ code: "blocked_host" });
    await expect(fetchPage("file:///etc/passwd", { allowPrivateHosts: false, timeoutMs: 500, maxChars: 1000, fetchImpl: fakeFetch }))
      .rejects.toMatchObject({ code: "invalid_url" });
    expect(called).toBe(false);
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
    const web = await startWebFixture();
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
    expect(jobsCard.run).toMatchObject({ scope: "web", searched_web: true, web_status: "ok", vaultio_match_count: 0, vaultio_external_count: 0, web_count: 2 });
    expect(jobsCard.run.provider).toBe("tavily");
    const webJobs = jobsCard.run.jobs.filter((job: any) => job.source === "web_search");
    expect(webJobs).toHaveLength(2);
    for (const job of webJobs) {
      expect(job).toMatchObject({ source: "web_search", confidence: "web_result_unverified", company: null, source_label: "tavily web search" });
      expect(job.caveat).toMatch(/not fetched or verified/i);
    }
    // Search requests: board-specific site: queries first, then a generic fallback
    // because the fixture's URLs are not board hosts.
    expect(web.searchRequests).toHaveLength(7);
    for (const request of web.searchRequests) expect(request.authorization).toBe("Bearer test-search-key");
    const boardRequests = web.searchRequests.slice(0, 6);
    expect(boardRequests.every((request) => /^site:/.test(request.query))).toBe(true);
    expect(boardRequests[0].query).toMatch(/^site:wellfound\.com/);
    expect(boardRequests.some((request) => /^site:workatastartup\.com/.test(request.query))).toBe(true);
    expect(boardRequests.every((request) => /Senior Account Executive/.test(request.query))).toBe(true);
    const fallbackRequest = web.searchRequests[6];
    expect(fallbackRequest.query).toMatch(/Senior Account Executive/);
    expect(fallbackRequest.query).toMatch(/job hiring/i);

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
    const researchRequests = web.searchRequests.slice(7);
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
    expect(research.notices).toEqual([]);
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
    const webJob = webJobs.find((job: any) => job.url.endsWith("/about"));
    expect(webJob).toBeTruthy();
    const webResearchResponse = await env.json("/api/talent/research", { method: "POST", cookie: maya, body: { sourced_job_id: webJob.id } });
    expect(webResearchResponse.status).toBe(201);
    const webResearch = webResearchResponse.body.data;
    expect(webResearch.job.source).toBe("web_search");
    expect(webResearch.job.job_description).toMatch(/BrightSmile Software builds practice-management tools for dental clinics across the United Kingdom/);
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
    expect(refreshedJob.body.data.description).toContain("BrightSmile Software");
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
    expect(run.web_message).toMatch(/Filtered out 2 page\(s\) that were careers indexes or closed roles/i);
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
    const broken = await startWebFixture({ results: "broken" });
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

    // A web lead whose listing page cannot be fetched falls back to its search snippet, honestly labelled.
    const brokenWebJob = jobsCard.run.jobs.find((job: any) => job.source === "web_search");
    expect(brokenWebJob).toBeTruthy();
    const brokenWebResearch = await env.json("/api/talent/research", { method: "POST", cookie: maya, body: { sourced_job_id: brokenWebJob.id } });
    expect(brokenWebResearch.status).toBe(201);
    const snippetListing = brokenWebResearch.body.data.citations.find((citation: any) => citation.url === brokenWebJob.url);
    expect(snippetListing).toBeTruthy();
    expect(snippetListing.source_kind).toBe("search_result");
    expect(snippetListing.quote).toContain("This page does not exist");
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
});
