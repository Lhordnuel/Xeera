import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Citation, SearchResult, SourcedJob } from "../src/shared/domain";
import type { XeeraConfig } from "../src/server/config";
import { detectEnrichment } from "../src/server/config";
import { deriveCompanyDomain, enrichCompanyResearch, pageFetchFallbacks, parseLeadFromSearchResult } from "../src/server/research/enrichment";
import { createSearchProvider, fetchPage, type SearchProvider } from "../src/server/research/provider";
import { buildCompanyResearch } from "../src/server/talent/research";

type EnrichmentConfig = XeeraConfig["enrichment"];

let server: Server | null = null;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  }
});

function baseEnrichment(overrides: Partial<EnrichmentConfig> = {}): EnrichmentConfig {
  return {
    timeoutMs: 3000,
    maxContacts: 5,
    firecrawl: { apiKey: null, baseUrl: "https://api.firecrawl.dev" },
    hunter: { apiKey: null, baseUrl: "https://api.hunter.io/v2" },
    monid: { apiKey: null, baseUrl: "https://api.monid.ai" },
    sprouts: { apiKey: null, baseUrl: "https://api.sproutsdata.ai" },
    ...overrides,
  };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<any> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse, body: any) => void | Promise<void>): Promise<string> {
  server = createServer(async (req, res) => {
    const body = req.method === "POST" ? await readBody(req) : null;
    await handler(req, res, body);
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

function makeJob(overrides: Partial<SourcedJob> = {}): SourcedJob {
  return {
    id: "job-1",
    organization_id: "org-1",
    source: "vaultio_match",
    source_label: "Vaultio",
    vaultio_job_id: "vj-1",
    title: "Senior Account Executive",
    company: "BrightSmile Software",
    location: "London, UK",
    url: "https://brightsmile.co.uk/careers/account-executive",
    description: "BrightSmile Software is hiring a Senior Account Executive to sell practice-management software to dental clinics in the United Kingdom.",
    snippet: null,
    salary: null,
    job_type: "Full-time",
    required_skills: ["B2B Sales", "CRM"],
    match_score: 80,
    match_reasons: [],
    confidence: "vaultio_recommended",
    caveat: "Listed in Vaultio.",
    posted_at: "2026-12-01T00:00:00.000Z",
    retrieved_at: "2026-12-17T00:00:00.000Z",
    listing_kind: "vaultio_job_listing",
    ...overrides,
  };
}

describe("enrichment configuration", () => {
  it("detects configured providers from env and keeps every key optional", () => {
    const none = detectEnrichment({});
    expect(none.firecrawl.apiKey).toBeNull();
    expect(none.hunter.apiKey).toBeNull();
    expect(none.monid.apiKey).toBeNull();
    expect(none.sprouts.apiKey).toBeNull();

    const all = detectEnrichment({
      FIRECRAWL_API_KEY: "fc-key",
      HUNTER_API_KEY: "hunter-key",
      MONID_API_KEY: "monid-key",
      SPROUTS_API_KEY: "sprout-key",
    });
    expect(all.firecrawl.apiKey).toBe("fc-key");
    expect(all.hunter.apiKey).toBe("hunter-key");
    expect(all.monid.apiKey).toBe("monid-key");
    expect(all.sprouts.apiKey).toBe("sprout-key");
    expect(all.firecrawl.baseUrl).toBe("https://api.firecrawl.dev");
    expect(all.sprouts.baseUrl).toBe("https://api.sproutsdata.ai");
  });

  it("selects firecrawl or monid as the web search provider when configured", () => {
    const base = { apiKey: "k", baseUrl: null, timeoutMs: 1000, maxResults: 5, allowPrivateHosts: false, maxPageChars: 5000 };
    expect(createSearchProvider({ ...base, provider: "firecrawl" })?.name).toBe("firecrawl");
    expect(createSearchProvider({ ...base, provider: "monid" })?.name).toBe("monid");
    expect(createSearchProvider({ ...base, provider: "firecrawl", apiKey: null })).toBeNull();
  });

  it("derives a company domain from the job URL or cited pages, skipping job boards", () => {
    expect(deriveCompanyDomain({
      company: "BrightSmile Software",
      jobUrl: "https://jobs.lever.co/brightsmile/123",
      citations: [{ id: "c1", url: "https://www.brightsmile.co.uk/about", title: "About", quote: "q", fetched_at: "2026-12-17T00:00:00.000Z", source_kind: "web_page" }],
    })).toBe("brightsmile.co.uk");
    expect(deriveCompanyDomain({
      company: "BrightSmile Software",
      jobUrl: "https://www.linkedin.com/jobs/view/123",
      citations: [],
    })).toBeNull();
    expect(deriveCompanyDomain({
      company: "Tailor",
      jobUrl: "https://www.workatastartup.com/jobs/99383",
      citations: [{ id: "c1", url: "https://growjo.com/company/Tailor", title: "Tailor", quote: "q", fetched_at: "2026-12-17T00:00:00.000Z", source_kind: "web_page" }],
      jobDescription: "![Tailor logo](https://bookface-images.s3.amazonaws.com/logo.png)\n[Tailor](https://www.workatastartup.com/companies/tailor)\n[Careers](https://careers.tailor.tech/)\nhttp://node.js/",
    })).toBe("tailor.tech");
    // A text link that doesn't match the company name is never used as the domain.
    expect(deriveCompanyDomain({
      company: "Tailor",
      jobUrl: "https://www.linkedin.com/jobs/view/123",
      citations: [],
      jobDescription: "Built with https://example.com/tools and http://node.js/",
    })).toBeNull();
    // Review sites are third-party: never the employer domain.
    expect(deriveCompanyDomain({
      company: "BrightSmile Software",
      jobUrl: "https://wellfound.com/jobs/1001",
      citations: [{ id: "c1", url: "https://www.trustpilot.com/review/brightsmile.co.uk", title: "BrightSmile Software Reviews", quote: "q", fetched_at: "2026-12-17T00:00:00.000Z", source_kind: "web_page" }],
    })).toBeNull();
  });
});

describe("Firecrawl + Monid search and page fetch adapters", () => {
  it("normalises Firecrawl search results and sends the bearer key", async () => {
    const calls: Array<{ url: string; init: any }> = [];
    const fakeFetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({
        success: true,
        data: {
          web: [
            { title: "BrightSmile About", url: "https://brightsmile.co.uk/about", description: "Practice-management software for dental clinics.", score: 0.9 },
            { title: "Duplicate", url: "https://brightsmile.co.uk/about", description: "dup" },
            { title: "Bad", url: "javascript:alert(1)", description: "x" },
          ],
        },
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const provider = createSearchProvider(
      { apiKey: "fc-key", baseUrl: "https://firecrawl.test", provider: "firecrawl", timeoutMs: 1000, maxResults: 3, allowPrivateHosts: false, maxPageChars: 5000 },
      fakeFetch,
    )!;
    const results = await provider.search("BrightSmile Software company");
    expect(calls[0].url).toBe("https://firecrawl.test/v2/search");
    expect(calls[0].init.headers.Authorization).toBe("Bearer fc-key");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ title: "BrightSmile About", url: "https://brightsmile.co.uk/about" });
  });

  it("polls Monid run results and maps the free tinyfish search output", async () => {
    const calls: string[] = [];
    const fakeFetch = (async (url: any, init: any) => {
      calls.push(`${init?.method ?? "GET"} ${String(url)}`);
      if (String(url).endsWith("/v1/run")) {
        expect(JSON.parse(init.body)).toMatchObject({ provider: "tinyfish", endpoint: "/free/search" });
        return new Response(JSON.stringify({ runId: "run-1", status: "RUNNING" }), { status: 200 });
      }
      return new Response(JSON.stringify({
        runId: "run-1",
        status: "COMPLETED",
        output: { results: [{ position: 1, title: "BrightSmile", url: "https://brightsmile.co.uk", snippet: "Dental practice software." }] },
      }), { status: 200 });
    }) as typeof fetch;
    const provider = createSearchProvider(
      { apiKey: "monid-key", baseUrl: "https://monid.test", provider: "monid", timeoutMs: 1000, maxResults: 3, allowPrivateHosts: false, maxPageChars: 5000 },
      fakeFetch,
    )!;
    const results = await provider.search("BrightSmile Software");
    expect(calls[0]).toBe("POST https://monid.test/v1/run");
    expect(calls[1]).toBe("GET https://monid.test/v1/runs/run-1");
    expect(results).toEqual([expect.objectContaining({ title: "BrightSmile", url: "https://brightsmile.co.uk/", snippet: "Dental practice software." })]);
  });

  it("falls back to Firecrawl scrape or Monid fetch when the direct page fetch fails", async () => {
    const fakeFetch = (async (url: any) => {
      const target = String(url);
      if (target === "https://brightsmile.co.uk/about") return new Response("blocked", { status: 403 });
      if (target.endsWith("/v2/scrape")) {
        return new Response(JSON.stringify({
          success: true,
          data: {
            markdown: "# About BrightSmile\n\nBrightSmile Software builds practice-management tools for dental clinics across the United Kingdom.",
            metadata: { title: "About BrightSmile", sourceURL: "https://brightsmile.co.uk/about", statusCode: 200 },
          },
        }), { status: 200 });
      }
      if (target.endsWith("/v1/run")) {
        return new Response(JSON.stringify({
          runId: "fetch-1",
          status: "COMPLETED",
          output: { results: [{ url: "https://brightsmile.co.uk/about", final_url: "https://brightsmile.co.uk/about", title: "About BrightSmile", text: "BrightSmile Software builds practice-management tools for dental clinics across the United Kingdom and Ireland." }] },
        }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const viaFirecrawl = await fetchPage("https://brightsmile.co.uk/about", {
      allowPrivateHosts: false,
      timeoutMs: 1000,
      maxChars: 5000,
      fetchImpl: fakeFetch,
      firecrawl: { apiKey: "fc-key", baseUrl: "https://firecrawl.test", timeoutMs: 1000 },
      monid: { apiKey: "monid-key", baseUrl: "https://monid.test", timeoutMs: 1000 },
    });
    expect(viaFirecrawl.provider).toBe("firecrawl");
    expect(viaFirecrawl.title).toBe("About BrightSmile");
    expect(viaFirecrawl.text).toContain("practice-management tools");

    const viaMonid = await fetchPage("https://brightsmile.co.uk/about", {
      allowPrivateHosts: false,
      timeoutMs: 1000,
      maxChars: 5000,
      fetchImpl: fakeFetch,
      firecrawl: null,
      monid: { apiKey: "monid-key", baseUrl: "https://monid.test", timeoutMs: 1000 },
    });
    expect(viaMonid.provider).toBe("monid");
    expect(viaMonid.text).toContain("and Ireland");
  });

  it("builds fetch fallbacks only for configured providers", () => {
    expect(pageFetchFallbacks(baseEnrichment())).toEqual({ firecrawl: null, monid: null });
    const configured = pageFetchFallbacks(baseEnrichment({
      firecrawl: { apiKey: "fc", baseUrl: "https://firecrawl.test" },
      monid: { apiKey: "m", baseUrl: "https://monid.test" },
    }));
    expect(configured.firecrawl?.apiKey).toBe("fc");
    expect(configured.monid?.baseUrl).toBe("https://monid.test");
  });
});

describe("company + outreach enrichment", () => {
  it("returns null when no enrichment provider is configured", async () => {
    const result = (await enrichCompanyResearch({
      config: baseEnrichment(),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/1",
      citations: [],
    }));
    expect(result).toBeNull();
  });

  it("combines Sprout Data firmographics with Hunter suggested contacts and never invents data on provider failure", async () => {
    const seen: Array<{ path: string; headers: IncomingMessage["headers"]; body: any }> = [];
    let hunterFails = false;
    const origin = await listen((req, res, body) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seen.push({ path: url.pathname + url.search, headers: req.headers, body });
      if (url.pathname === "/v1/entities/companies") {
        expect(req.headers["x-api-key"]).toBe("sprout-key");
        expect(body).toEqual({ by: "domain", ids: ["brightsmile.co.uk"] });
        json(res, 200, {
          results: [{
            id: "brightsmile.co.uk",
            found: true,
            matches: [{
              account_name: "BrightSmile Software Ltd",
              domain: "brightsmile.co.uk",
              industry: "Dental software",
              employee_count: 40,
              founded_year: 2018,
              city: "London",
              country: "United Kingdom",
              short_description: "Practice-management software for dental clinics.",
              linkedin_url: "https://www.linkedin.com/company/brightsmile-software",
            }],
          }],
        });
        return;
      }
      if (url.pathname === "/v2/domain-search") {
        expect(url.searchParams.get("domain")).toBe("brightsmile.co.uk");
        expect(url.searchParams.get("api_key")).toBe("hunter-key");
        // Never request more than Hunter's default page size (Free plans 400 above 10).
        expect(Number(url.searchParams.get("limit") ?? "10")).toBeLessThanOrEqual(10);
        if (hunterFails) {
          json(res, 500, { errors: [{ details: "down" }] });
          return;
        }
        json(res, 200, {
          data: {
            organization: { name: "BrightSmile Software", domain: "brightsmile.co.uk", industry: "Dental software" },
            emails: [
              { value: "not-an-email", first_name: "Bad", last_name: "Row", position: "Talent", confidence: 99 },
              { value: "bob@brightsmile.co.uk", first_name: "Bob", last_name: "Jones", position: "Chief Executive Officer", confidence: 70 },
              { value: "jane@brightsmile.co.uk", first_name: "Jane", last_name: "Doe", position: "Head of Talent Acquisition", confidence: 92, linkedin: "https://www.linkedin.com/in/janedoe", sources: [{ uri: "https://brightsmile.co.uk/team" }] },
            ],
          },
        });
        return;
      }
      json(res, 404, { error: "not found" });
    });

    const config = baseEnrichment({
      sprouts: { apiKey: "sprout-key", baseUrl: origin },
      hunter: { apiKey: "hunter-key", baseUrl: `${origin}/v2` },
    });
    const result = (await enrichCompanyResearch({
      config,
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
    }))!;

    expect(result).not.toBeNull();
    expect(result!.providers_configured).toEqual(["sprouts", "hunter"]);
    expect(result!.providers_used).toEqual(["sprouts", "hunter"]);
    expect(result!.company).toMatchObject({
      name: "BrightSmile Software Ltd",
      domain: "brightsmile.co.uk",
      industry: "Dental software",
      employee_count: "40",
      founded_year: "2018",
      headquarters: "London, United Kingdom",
      linkedin_url: "https://www.linkedin.com/company/brightsmile-software",
    });
    expect(result!.company!.sources.map((source) => source.provider)).toEqual(["sprouts", "hunter"]);
    // Recruiting-relevant contacts are ranked first; invalid emails are dropped.
    expect(result!.contacts.map((contact) => contact.email)).toEqual(["jane@brightsmile.co.uk", "bob@brightsmile.co.uk"]);
    expect(result!.contacts[0]).toMatchObject({
      name: "Jane Doe",
      role: "Head of Talent Acquisition",
      email_status: "found",
      email_confidence: 92,
      source: "hunter",
      source_url: "https://brightsmile.co.uk/team",
    });
    expect(result!.contacts[0].caveat).toMatch(/never contacts anyone automatically/i);
    expect(result!.decision_makers?.map((contact) => contact.name)).toEqual(["Jane Doe", "Bob Jones"]);
    expect(result!.decision_makers?.[0]).toMatchObject({ email: "jane@brightsmile.co.uk", role: "Head of Talent Acquisition" });
    expect(result!.disclosure).toMatch(/not verified consent/i);

    // Hunter failure is reported as a notice, not a crash, and Sprout data survives.
    hunterFails = true;
    const degraded = await enrichCompanyResearch({
      config,
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
    });
    expect(degraded!.company?.name).toBe("BrightSmile Software Ltd");
    expect(degraded!.contacts).toEqual([]);
    expect(degraded!.providers_used).toEqual(["sprouts"]);
    expect(degraded!.notices.join(" ")).toMatch(/Hunter enrichment failed/i);
  });

  it("does not label unrelated public contacts as hiring decision-makers", async () => {
    const origin = await listen((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v2/domain-search") {
        json(res, 200, {
          data: {
            organization: { name: "BrightSmile Software" },
            emails: [
              { value: "dev@brightsmile.co.uk", first_name: "Dev", last_name: "One", position: "Software Engineer", confidence: 80 },
              { value: "data@brightsmile.co.uk", first_name: "Data", last_name: "Two", position: "Data Analyst", confidence: 70 },
            ],
          },
        });
        return;
      }
      json(res, 404, {});
    });
    const result = (await enrichCompanyResearch({
      config: baseEnrichment({ hunter: { apiKey: "hunter-key", baseUrl: `${origin}/v2` } }),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
    }));
    expect(result!.contacts).toHaveLength(2);
    expect(result!.decision_makers).toEqual([]);
    expect(result!.notices.join(" ")).toMatch(/No public hiring decision-maker was found/i);
  });

  it("uses Monid free-tier people search + people enrichment when Hunter is not configured", async () => {
    const runs: Array<{ provider: string; endpoint: string; input: any }> = [];
    const origin = await listen((req, res, body) => {
      if (req.url === "/v1/run" && req.method === "POST") {
        expect(req.headers.authorization).toBe("Bearer monid-key");
        runs.push({ provider: body.provider, endpoint: body.endpoint, input: body.input });
        if (body.endpoint === "/free/people/search-by-description") {
          json(res, 200, {
            status: "COMPLETED",
            output: {
              people: [
                { name: "Other Person", title: "Recruiter", company: "Unrelated Corp", linkedinUrl: "https://www.linkedin.com/in/other" },
                { name: "Sarah Blacklock", title: "Talent Lead", company: "BrightSmile Software", location: "London", linkedinUrl: "https://www.linkedin.com/in/sarah-blacklock" },
              ],
            },
          });
          return;
        }
        if (body.endpoint === "/free/people/enrich") {
          json(res, 200, {
            status: "COMPLETED",
            output: { email: "sarah@brightsmile.co.uk", verified: true, confidence: 88 },
          });
          return;
        }
        if (body.endpoint === "/free/linkedin/enrich") {
          json(res, 200, {
            status: "COMPLETED",
            output: { name: "Sarah Blacklock", title: "Talent Lead", headline: "Talent Lead at BrightSmile Software" },
          });
          return;
        }
      }
      json(res, 404, { error: "not found" });
    });

    const config = baseEnrichment({ monid: { apiKey: "monid-key", baseUrl: origin } });
    const result = (await enrichCompanyResearch({
      config,
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
    }));
    expect(result!.providers_configured).toEqual(["monid"]);
    expect(result!.providers_used).toEqual(["monid"]);
    expect(result!.contacts).toHaveLength(1);
    expect(result!.contacts[0]).toMatchObject({
      name: "Sarah Blacklock",
      role: "Talent Lead",
      company: "BrightSmile Software",
      email: "sarah@brightsmile.co.uk",
      email_status: "verified",
      email_confidence: 88,
      linkedin_url: "https://www.linkedin.com/in/sarah-blacklock",
      source: "monid",
    });
    expect(runs.map((run) => run.endpoint)).toEqual(["/free/people/search-by-description", "/free/people/enrich"]);
    expect(runs.every((run) => run.provider === "sft")).toBe(true);
    expect(runs[1].input.body).toEqual({ firstName: "Sarah", lastName: "Blacklock", companyDomain: "brightsmile.co.uk" });
  });

  it("falls back from Hunter to Monid automatically when Hunter fails", async () => {
    const runs: string[] = [];
    const origin = await listen((req, res, body) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v2/domain-search") {
        json(res, 503, { errors: [{ details: "Hunter unavailable" }] });
        return;
      }
      if (url.pathname === "/v1/run" && req.method === "POST") {
        runs.push(body.endpoint);
        if (body.endpoint === "/free/people/search-by-description") {
          json(res, 200, {
            status: "COMPLETED",
            output: {
              people: [
                { name: "Sarah Blacklock", title: "Talent Lead", company: "BrightSmile Software", linkedinUrl: "https://www.linkedin.com/in/sarah-blacklock" },
              ],
            },
          });
          return;
        }
        if (body.endpoint === "/free/people/enrich") {
          json(res, 200, { status: "COMPLETED", output: { email: "sarah@brightsmile.co.uk", verified: true, confidence: 88 } });
          return;
        }
      }
      json(res, 404, {});
    });

    const result = (await enrichCompanyResearch({
      config: baseEnrichment({
        hunter: { apiKey: "hunter-key", baseUrl: `${origin}/v2` },
        monid: { apiKey: "monid-key", baseUrl: origin },
      }),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
    }))!;

    expect(runs).toEqual(["/free/people/search-by-description", "/free/people/enrich"]);
    expect(result.providers_used).toEqual(["monid"]);
    expect(result.contacts).toHaveLength(1);
    expect(result.contacts[0]).toMatchObject({
      name: "Sarah Blacklock",
      role: "Talent Lead",
      email: "sarah@brightsmile.co.uk",
      source: "monid",
    });
    expect(result.decision_makers?.map((contact) => contact.name)).toEqual(["Sarah Blacklock"]);
    expect(result.notices.join(" ")).toMatch(/Hunter enrichment failed/i);
    expect(result.notices.join(" ")).not.toMatch(/No public hiring decision-maker/i);
  });

  it("falls back to Monid people search when Hunter only returns unrelated roles", async () => {
    const runs: string[] = [];
    const origin = await listen((req, res, body) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v2/domain-search") {
        json(res, 200, {
          data: {
            organization: { name: "BrightSmile Software", domain: "brightsmile.co.uk" },
            emails: [
              { value: "dev@brightsmile.co.uk", first_name: "Dev", last_name: "One", position: "Software Engineer", confidence: 80 },
            ],
          },
        });
        return;
      }
      if (url.pathname === "/v1/run" && req.method === "POST") {
        runs.push(body.endpoint);
        if (body.endpoint === "/free/people/search-by-description") {
          json(res, 200, {
            status: "COMPLETED",
            output: {
              people: [
                { name: "Sarah Blacklock", title: "Talent Lead", company: "BrightSmile Software", linkedinUrl: "https://www.linkedin.com/in/sarah-blacklock" },
              ],
            },
          });
          return;
        }
        if (body.endpoint === "/free/people/enrich") {
          json(res, 200, { status: "COMPLETED", output: { email: "sarah@brightsmile.co.uk", verified: true, confidence: 88 } });
          return;
        }
      }
      json(res, 404, {});
    });

    const result = (await enrichCompanyResearch({
      config: baseEnrichment({
        hunter: { apiKey: "hunter-key", baseUrl: `${origin}/v2` },
        monid: { apiKey: "monid-key", baseUrl: origin },
      }),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
    }))!;

    expect(runs[0]).toBe("/free/people/search-by-description");
    expect(result.providers_used).toEqual(["hunter", "monid"]);
    // The hiring lead from the fallback ranks ahead of the unrelated Hunter contact.
    expect(result.contacts.map((contact) => contact.name)).toEqual(["Sarah Blacklock", "Dev One"]);
    expect(result.decision_makers?.map((contact) => contact.name)).toEqual(["Sarah Blacklock"]);
  });

  it("falls back to the configured web search provider when Hunter and Monid both fail", async () => {
    const origin = await listen((req, res) => {
      json(res, 500, { error: "provider down" });
    });
    const queries: string[] = [];
    const searchProvider: SearchProvider = {
      name: "web_search",
      async search(query: string): Promise<SearchResult[]> {
        queries.push(query);
        return [
          { title: "About BrightSmile", url: "https://brightsmile.co.uk/about", snippet: "Dental practice software.", score: 0.9, published_at: null },
          { title: "Alex Other - Recruiter at Unrelated Corp | LinkedIn", url: "https://www.linkedin.com/in/alex-other", snippet: "Recruiter at Unrelated Corp", score: 0.8, published_at: null },
          { title: "Dev One - Software Engineer at BrightSmile Software | LinkedIn", url: "https://www.linkedin.com/in/dev-one", snippet: "Software Engineer at BrightSmile Software", score: 0.8, published_at: null },
          { title: "Sarah Blacklock - Talent Lead at BrightSmile Software | LinkedIn", url: "https://www.linkedin.com/in/sarah-blacklock", snippet: "BrightSmile Software · London", score: 0.95, published_at: null },
        ];
      },
    };

    const result = (await enrichCompanyResearch({
      config: baseEnrichment({
        hunter: { apiKey: "hunter-key", baseUrl: `${origin}/v2` },
        monid: { apiKey: "monid-key", baseUrl: origin },
      }),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
      searchProvider,
    }))!;

    expect(queries.length).toBeGreaterThan(0);
    expect(queries[0]).toContain("BrightSmile Software");
    expect(queries[0]).toContain("site:linkedin.com/in");
    expect(result.providers_used).toEqual(["web_search"]);
    expect(result.contacts).toHaveLength(1);
    expect(result.contacts[0]).toMatchObject({
      name: "Sarah Blacklock",
      role: "Talent Lead at BrightSmile Software",
      company: "BrightSmile Software",
      email: null,
      email_status: "not_found",
      linkedin_url: "https://www.linkedin.com/in/sarah-blacklock",
      source: "web_search",
    });
    expect(result.contacts[0].caveat).toMatch(/verify before sending/i);
    expect(result.decision_makers?.map((contact) => contact.name)).toEqual(["Sarah Blacklock"]);
    expect(result.notices.join(" ")).toMatch(/Hunter enrichment failed/i);
    expect(result.notices.join(" ")).toMatch(/Monid people search failed/i);
    expect(result.notices.join(" ")).not.toMatch(/No public hiring decision-maker/i);

    // A failing web search also degrades softly.
    const broken = (await enrichCompanyResearch({
      config: baseEnrichment({
        hunter: { apiKey: "hunter-key", baseUrl: `${origin}/v2` },
      }),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
      searchProvider: {
        name: "web_search",
        async search(): Promise<SearchResult[]> {
          throw new Error("search quota exceeded");
        },
      },
    }))!;
    expect(broken.contacts).toEqual([]);
    expect(broken.decision_makers).toEqual([]);
    expect(broken.notices.join(" ")).toMatch(/Web search lead fallback failed: search quota exceeded/i);
    expect(broken.notices.join(" ")).toMatch(/No public hiring decision-maker was found/i);
  });

  it("skips the web search fallback when Hunter already found a hiring lead", async () => {
    const origin = await listen((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v2/domain-search") {
        json(res, 200, {
          data: {
            organization: { name: "BrightSmile Software", domain: "brightsmile.co.uk" },
            emails: [
              { value: "jane@brightsmile.co.uk", first_name: "Jane", last_name: "Doe", position: "Head of Talent Acquisition", confidence: 92 },
            ],
          },
        });
        return;
      }
      json(res, 404, {});
    });
    let searched = 0;
    const result = (await enrichCompanyResearch({
      config: baseEnrichment({ hunter: { apiKey: "hunter-key", baseUrl: `${origin}/v2` } }),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
      searchProvider: {
        name: "web_search",
        async search(): Promise<SearchResult[]> {
          searched += 1;
          return [];
        },
      },
    }))!;
    expect(searched).toBe(0);
    expect(result.providers_used).toEqual(["hunter"]);
    expect(result.decision_makers?.map((contact) => contact.name)).toEqual(["Jane Doe"]);
  });

  it("parses only credible LinkedIn hiring leads from search results", () => {
    const result = (title: string, url: string, snippet = ""): SearchResult => ({ title, url, snippet, score: 0.9, published_at: null });
    expect(parseLeadFromSearchResult(
      result("Sarah Blacklock - Talent Lead at BrightSmile Software | LinkedIn", "https://www.linkedin.com/in/sarah-blacklock"),
      "BrightSmile Software",
    )).toEqual({ name: "Sarah Blacklock", role: "Talent Lead at BrightSmile Software" });
    expect(parseLeadFromSearchResult(
      result("Jane Doe Talent Lead at BrightSmile Software", "https://uk.linkedin.com/in/jane-doe"),
      "BrightSmile Software",
    )).toEqual({ name: "Jane Doe", role: "Talent Lead at BrightSmile Software" });
    expect(parseLeadFromSearchResult(
      result("Sam Lee | LinkedIn", "https://www.linkedin.com/in/sam-lee", "Recruiter at BrightSmile Software · London"),
      "BrightSmile Software",
    )).toEqual({ name: "Sam Lee", role: "Recruiter at BrightSmile Software" });

    // Wrong company, non-profile URL, missing role or missing company context are rejected.
    expect(parseLeadFromSearchResult(
      result("Sarah Blacklock - Talent Lead at Unrelated Corp | LinkedIn", "https://www.linkedin.com/in/sarah-blacklock"),
      "BrightSmile Software",
    )).toBeNull();
    expect(parseLeadFromSearchResult(
      result("Sarah Blacklock - Talent Lead at BrightSmile Software | LinkedIn", "https://brightsmile.co.uk/team"),
      "BrightSmile Software",
    )).toBeNull();
    expect(parseLeadFromSearchResult(
      result("Dev One - Software Engineer at BrightSmile Software | LinkedIn", "https://www.linkedin.com/in/dev-one"),
      "BrightSmile Software",
    )).toBeNull();
    expect(parseLeadFromSearchResult(
      result("Sarah Blacklock - Talent Lead | LinkedIn", "https://www.linkedin.com/in/sarah-blacklock"),
      "BrightSmile Software",
    )).toBeNull();
    expect(parseLeadFromSearchResult(
      result("Sign in | LinkedIn", "https://www.linkedin.com/in/sarah-blacklock"),
      "BrightSmile Software",
    )).toBeNull();
    // A person's surname matching the company name is not company evidence.
    expect(parseLeadFromSearchResult(
      result("MOHAMAD ALIM TAILOR - Senior Recruitment Specialist | LinkedIn", "https://www.linkedin.com/in/mohamad-alim-tailor", "Senior Recruitment Specialist"),
      "Tailor",
    )).toBeNull();
    expect(parseLeadFromSearchResult(
      result("MOHAMAD ALIM TAILOR - Senior Recruitment Specialist at Tailor | LinkedIn", "https://www.linkedin.com/in/mohamad-alim-tailor"),
      "Tailor",
    )).toEqual({ name: "MOHAMAD ALIM TAILOR", role: "Senior Recruitment Specialist at Tailor" });
  });

  it("normalises Sprout Data firmographics and ignores unrelated search hits", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    let searchRows: any[] = [];
    const origin = await listen((req, res, body) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      calls.push({ path: url.pathname, body });
      if (url.pathname === "/v1/entities/companies") {
        json(res, 200, { results: [{ id: "brightsmile.co.uk", found: false, matches: [] }] });
        return;
      }
      if (url.pathname === "/v1/search") {
        json(res, 200, { results: body?.category === "person" ? [] : searchRows });
        return;
      }
      json(res, 404, {});
    });
    const config = baseEnrichment({ sprouts: { apiKey: "sprout-key", baseUrl: origin } });

    searchRows = [
      { account_name: "Unrelated Corp", domain: "unrelated.example", employee_count: 5000 },
      {
        account_name: "BrightSmile Software",
        domain: "brightsmile.co.uk",
        industry: "Software & Technology",
        sub_industry: "Dental Practice Software",
        employee_count: 40,
        employee_range: { min: 11, max: 50 },
        founded_year: 2018,
        city: "London",
        state: "England",
        country: "United Kingdom",
        linkedin_url: "linkedin.com/company/brightsmile",
        website: "brightsmile.co.uk",
        short_description: "Dental practice software.",
      },
    ];
    const result = (await enrichCompanyResearch({
      config,
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/1",
      citations: [],
    }));
    const companySearches = calls.filter((call) => call.path === "/v1/search" && call.body?.category === "company");
    const peopleSearches = calls.filter((call) => call.path === "/v1/search" && call.body?.category === "person");
    expect(calls[0].path).toBe("/v1/entities/companies");
    expect(calls[0].body).toEqual({ by: "domain", ids: ["brightsmile.co.uk"] });
    expect(companySearches).toHaveLength(1);
    expect(companySearches[0].body).toMatchObject({ category: "company", query: "BrightSmile Software", mode: "fast" });
    expect(peopleSearches).toHaveLength(1);
    expect(peopleSearches[0].body).toMatchObject({ category: "person", mode: "fast", include_domains: ["brightsmile.co.uk"] });
    expect(result!.company).toMatchObject({
      name: "BrightSmile Software",
      domain: "brightsmile.co.uk",
      industry: "Software & Technology · Dental Practice Software",
      employee_count: "40 (11–50)",
      founded_year: "2018",
      headquarters: "London, England, United Kingdom",
      website: "https://brightsmile.co.uk",
      linkedin_url: "https://linkedin.com/company/brightsmile",
      description: "Dental practice software.",
    });

    // Only unrelated hits → no company is attached.
    searchRows = [{ account_name: "Unrelated Corp", domain: "unrelated.example", employee_count: 5000 }];
    const none = await enrichCompanyResearch({
      config,
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/1",
      citations: [],
    });
    expect(none!.company).toBeNull();
    expect(none!.providers_used).toEqual([]);
    expect(none!.notices.join(" ")).toMatch(/Sprout Data had no company record/i);
  });

  it("falls back to Sprout Data people search when Hunter and Monid find no hiring lead", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const origin = await listen((req, res, body) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/entities/companies") {
        json(res, 200, { results: [] });
        return;
      }
      if (url.pathname === "/v2/domain-search") {
        json(res, 503, { errors: [{ details: "Hunter unavailable" }] });
        return;
      }
      if (url.pathname === "/v1/run") {
        json(res, 500, { error: "Monid unavailable" });
        return;
      }
      if (url.pathname === "/v1/search") {
        expect(req.headers["x-api-key"]).toBe("sprout-key");
        if (body?.category === "company") {
          json(res, 200, { results: [] });
          return;
        }
        calls.push({ path: url.pathname, body });
        json(res, 200, {
          results: [
            { contact_name: "Dev One", title: "Software Engineer", account_name: "BrightSmile Software", linkedin_url: "https://www.linkedin.com/in/dev-one" },
            { contact_name: "Unrelated Person", title: "Recruiter", account_name: "Unrelated Corp", linkedin_url: "https://www.linkedin.com/in/unrelated" },
            { contact_name: "Sarah Blacklock", title: "Talent Lead", account_name: "BrightSmile Software", linkedin_url: "https://www.linkedin.com/in/sarah-blacklock", location: "London, United Kingdom" },
          ],
        });
        return;
      }
      json(res, 404, {});
    });

    const result = (await enrichCompanyResearch({
      config: baseEnrichment({
        sprouts: { apiKey: "sprout-key", baseUrl: origin },
        hunter: { apiKey: "hunter-key", baseUrl: `${origin}/v2` },
        monid: { apiKey: "monid-key", baseUrl: origin },
      }),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
    }))!;

    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({ category: "person", mode: "fast", include_domains: ["brightsmile.co.uk"] });
    expect(calls[0].body.fields).toEqual(expect.arrayContaining(["contact_name", "title", "linkedin_url", "account_name"]));
    expect(result.providers_used).toEqual(["sprouts"]);
    expect(result.contacts.map((contact) => contact.name)).toEqual(["Sarah Blacklock"]);
    expect(result.contacts[0]).toMatchObject({
      name: "Sarah Blacklock",
      role: "Talent Lead",
      company: "BrightSmile Software",
      email: null,
      email_status: "not_found",
      linkedin_url: "https://www.linkedin.com/in/sarah-blacklock",
      source: "sprouts",
    });
    expect(result.contacts[0].caveat).toMatch(/verify before sending/i);
    expect(result.decision_makers?.map((contact) => contact.name)).toEqual(["Sarah Blacklock"]);
    expect(result.notices.join(" ")).toMatch(/Hunter enrichment failed/i);
    expect(result.notices.join(" ")).toMatch(/Monid people search failed/i);
    expect(result.notices.join(" ")).not.toMatch(/No public hiring decision-maker/i);
  });

  it("falls through to web search when Sprout Data people search fails", async () => {
    const origin = await listen((req, res) => {
      json(res, 402, { code: "credits.insufficient", detail: "This workspace has $0.00 available" });
    });
    let searched = 0;
    const result = (await enrichCompanyResearch({
      config: baseEnrichment({ sprouts: { apiKey: "sprout-key", baseUrl: origin } }),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/account-executive",
      citations: [],
      searchProvider: {
        name: "web_search",
        async search(): Promise<SearchResult[]> {
          searched += 1;
          return [
            {
              title: "Sarah Blacklock - Talent Lead at BrightSmile Software | LinkedIn",
              url: "https://www.linkedin.com/in/sarah-blacklock",
              snippet: "BrightSmile Software · London",
              score: 0.9,
              published_at: null,
            },
          ];
        },
      },
    }))!;

    expect(searched).toBeGreaterThan(0);
    expect(result.providers_used).toEqual(["web_search"]);
    expect(result.decision_makers?.map((contact) => contact.name)).toEqual(["Sarah Blacklock"]);
    expect(result.notices.join(" ")).toMatch(/Sprout Data people search failed: Sprout Data HTTP 402/i);
  });

  it("does not attach a same-named company on a different domain", async () => {
    const origin = await listen((req, res, body) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/entities/companies") {
        json(res, 200, { results: [{ id: "tailor.tech", found: false, matches: [] }] });
        return;
      }
      if (url.pathname === "/v1/search") {
        json(res, 200, {
          results: body?.category === "person"
            ? []
            : [{ account_name: "Tailor", domain: "tailorexec.com.br", employee_count: 1833, industry: "Business Services · HR & Staffing" }],
        });
        return;
      }
      json(res, 404, {});
    });
    const result = (await enrichCompanyResearch({
      config: baseEnrichment({ sprouts: { apiKey: "sprout-key", baseUrl: origin } }),
      company: "Tailor",
      jobUrl: "https://jobs.ashbyhq.com/tailor/08796053",
      jobDescription: "[![Tailor](https://cdn.example/logo.png)](https://www.tailor.tech/)",
      citations: [],
    }))!;
    expect(result.company).toBeNull();
    expect(result.notices.join(" ")).toMatch(/Sprout Data had no company record/i);
  });

  it("caps suggested contacts at XEERA_ENRICHMENT_MAX_CONTACTS", async () => {
    const origin = await listen((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v2/domain-search") {
        json(res, 200, {
          data: {
            organization: { name: "BrightSmile Software", domain: "brightsmile.co.uk" },
            emails: Array.from({ length: 8 }, (_, index) => ({
              value: `person${index}@brightsmile.co.uk`,
              first_name: "Person",
              last_name: String(index),
              position: index === 5 ? "Talent Partner" : "Engineer",
              confidence: 50 + index,
            })),
          },
        });
        return;
      }
      json(res, 404, {});
    });
    const result = (await enrichCompanyResearch({
      config: baseEnrichment({ maxContacts: 3, hunter: { apiKey: "hunter-key", baseUrl: `${origin}/v2` } }),
      company: "BrightSmile Software",
      jobUrl: "https://brightsmile.co.uk/careers/1",
      citations: [],
    }));
    expect(result!.contacts).toHaveLength(3);
    expect(result!.contacts[0].role).toBe("Talent Partner");
  });
});

describe("company research integration", () => {
  it("attaches enrichment to the report while keeping company claims citation-only", async () => {
    const origin = await listen((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/entities/companies") {
        json(res, 200, {
          results: [{ id: "brightsmile.co.uk", found: true, matches: [{ account_name: "BrightSmile Software", domain: "brightsmile.co.uk", employee_count: 40 }] }],
        });
        return;
      }
      json(res, 404, {});
    });

    const citation: Citation = {
      id: "c1",
      url: "https://brightsmile.co.uk/about",
      title: "About BrightSmile",
      quote: "BrightSmile Software builds practice-management tools for dental clinics across the United Kingdom.",
      fetched_at: "2026-12-17T00:00:00.000Z",
      source_kind: "web_page",
    };
    const provider: SearchProvider = {
      name: "fake_search",
      async search(): Promise<SearchResult[]> {
        return [{ title: "About BrightSmile", url: "https://brightsmile.co.uk/about", snippet: "Dental practice software.", score: 0.9, published_at: null }];
      },
    };
    const fakeFetch = (async () => new Response(
      `<html><head><title>About BrightSmile</title></head><body><main><p>BrightSmile Software builds practice-management tools for dental clinics across the United Kingdom.</p></main></body></html>`,
      { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
    )) as typeof fetch;

    const report = await buildCompanyResearch({
      organizationId: "org-1",
      job: makeJob(),
      talentReport: null,
      provider,
      search: { provider: "fake", apiKey: "k", baseUrl: null, timeoutMs: 1000, maxResults: 3, allowPrivateHosts: false, maxPageChars: 5000 },
      fetchImpl: fakeFetch,
      enrichment: baseEnrichment({ sprouts: { apiKey: "sprout-key", baseUrl: origin } }),
    });

    expect(report.web_research_status).toBe("completed");
    expect(report.citations).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...citation, id: expect.any(String), fetched_at: expect.any(String) }),
    ]));
    expect(report.enrichment).not.toBeNull();
    expect(report.enrichment!.company).toMatchObject({ name: "BrightSmile Software", domain: "brightsmile.co.uk", employee_count: "40" });
    expect(report.enrichment!.providers_used).toEqual(["sprouts"]);
    expect(report.notices.join(" ")).not.toMatch(/Sprout Data enrichment failed/i);

    const withoutEnrichment = await buildCompanyResearch({
      organizationId: "org-1",
      job: makeJob(),
      talentReport: null,
      provider,
      search: { provider: "fake", apiKey: "k", baseUrl: null, timeoutMs: 1000, maxResults: 3, allowPrivateHosts: false, maxPageChars: 5000 },
      fetchImpl: fakeFetch,
    });
    expect(withoutEnrichment.enrichment ?? null).toBeNull();
  });
});
