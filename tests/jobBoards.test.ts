import { describe, expect, it } from "vitest";
import {
  JOB_BOARDS,
  PRIMARY_JOB_BOARDS,
  boardForUrl,
  buildBoardQuery,
  buildFallbackBoardQueries,
  cleanBoardSnippet,
  cleanListingTitle,
  isBoardIndexFinalUrl,
  isBoardListingUrl,
  isClosedListing,
  isLikelyJobSearchPage,
  isMissingListing,
  levelFitsCandidate,
  listingKey,
  listingLevel,
  listingTitleFromPage,
  normalizeListingUrl,
  parseBoardListing,
  parseFetchedBoardListing,
  titleMatchesRole,
  usableListingTitle,
} from "../src/server/talent/jobBoards";

describe("job board sourcing helpers", () => {
  it("checks the primary boards first and keeps the wider list for fallback", () => {
    expect(PRIMARY_JOB_BOARDS.map((board) => board.label)).toEqual([
      "Wellfound",
      "YC Work at a Startup",
      "Jobberman",
      "Greenhouse",
      "Lever",
      "Ashby",
    ]);
    expect(JOB_BOARDS.length).toBeGreaterThanOrEqual(PRIMARY_JOB_BOARDS.length);
    expect(new Set(JOB_BOARDS.map((board) => board.id)).size).toBe(JOB_BOARDS.length);
  });

  it("builds board-specific and generic fallback queries", () => {
    const wellfound = JOB_BOARDS.find((board) => board.id === "wellfound")!;
    const query = buildBoardQuery(wellfound, "Senior Account Executive", "London", false);
    expect(query).toMatch(/^site:wellfound\.com/);
    expect(query).toContain("Senior Account Executive");
    expect(query).toContain("London");
    expect(query).not.toContain("remote");

    const remoteQuery = buildBoardQuery(wellfound, "Senior Account Executive", "Remote", true);
    expect(remoteQuery).toMatch(/\bremote\b/);
    expect(remoteQuery.length).toBeLessThanOrEqual(300);

    const fallback = buildFallbackBoardQueries("Senior Account Executive", "London", true);
    expect(fallback.length).toBeGreaterThanOrEqual(2);
    expect(fallback.join(" ")).toContain("Senior Account Executive");
    expect(fallback.join(" ")).toContain("site:");
    expect(fallback.every((entry) => entry.length <= 300)).toBe(true);
  });

  it("recognises board hosts and ignores lookalikes", () => {
    expect(boardForUrl("https://wellfound.com/jobs/1001")?.label).toBe("Wellfound");
    expect(boardForUrl("https://www.wellfound.com/jobs/1001")?.label).toBe("Wellfound");
    expect(boardForUrl("https://boards.greenhouse.io/acme/jobs/1")?.label).toBe("Greenhouse");
    expect(boardForUrl("https://jobs.lever.co/acme/123")?.label).toBe("Lever");
    expect(boardForUrl("https://jobs.ashbyhq.com/acme/123")?.label).toBe("Ashby");
    expect(boardForUrl("https://www.jobberman.com/jobs/1")?.label).toBe("Jobberman");
    expect(boardForUrl("https://www.workatastartup.com/jobs/1")?.label).toBe("YC Work at a Startup");
    expect(boardForUrl("https://example.com/wellfound.com/jobs/1")).toBeNull();
    expect(boardForUrl("https://notwellfound.com/jobs/1")).toBeNull();
    expect(boardForUrl("not a url")).toBeNull();
    expect(boardForUrl(null)).toBeNull();
  });

  it("normalises listing URLs by dropping tracking params, fragments and trailing slashes", () => {
    expect(normalizeListingUrl("https://wellfound.com/jobs/1001/?utm_source=x&ref=abc#apply")).toBe("https://wellfound.com/jobs/1001");
    expect(normalizeListingUrl("https://jobs.lever.co/acme/123?lever-source=web")).toBe("https://jobs.lever.co/acme/123");
    expect(normalizeListingUrl("https://boards.greenhouse.io/acme/jobs/1?gh_src=test&team=sales")).toBe("https://boards.greenhouse.io/acme/jobs/1?team=sales");
    expect(normalizeListingUrl("ftp://wellfound.com/jobs/1")).toBeNull();
    expect(normalizeListingUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeListingUrl(null)).toBeNull();
  });

  it("rejects job-board search and aggregator pages that are not single vacancies", () => {
    expect(isLikelyJobSearchPage({
      title: "Top Hybrid Software Engineer Jobs in San Francisco, CA",
      url: "https://www.ziprecruiter.com/Jobs/Hybrid-Software-Engineer",
      snippet: "Job Title, Company or Keyword Fully RemoteHybridOn Site No Results Found",
    })).toBe(true);
    expect(isLikelyJobSearchPage({
      title: "Senior Software Engineer Jobs in London",
      url: "https://www.linkedin.com/jobs/search?keywords=software%20engineer",
      snippet: "Find the latest openings.",
    })).toBe(true);
    expect(isLikelyJobSearchPage({
      title: "Search results",
      url: "https://example.com/jobs?q=engineer",
      snippet: "Browse jobs near you.",
    })).toBe(true);
    expect(isLikelyJobSearchPage({
      title: "Remote Full Time Engineering & Technology Jobs",
      url: "https://www.jobberman.com/jobs/engineering-technology/remote/full-time",
      snippet: "Find full time engineering jobs in Nigeria.",
    })).toBe(true);

    // Real single listings and company careers pages still pass.
    expect(isLikelyJobSearchPage({
      title: "Senior Account Executive at BrightSmile Software | Wellfound",
      url: "https://wellfound.com/jobs/1001",
      snippet: "Senior Account Executive at BrightSmile Software. Remote. B2B Sales and CRM.",
    })).toBe(false);
    expect(isLikelyJobSearchPage({
      title: "Careers at BrightSmile Software",
      url: "https://brightsmile.example.test/careers",
      snippet: "BrightSmile Software is hiring Sales Closers.",
    })).toBe(false);
    expect(isLikelyJobSearchPage({
      title: "Full-Stack Software Engineer at SabiRecruit | Jobberman",
      url: "https://www.jobberman.com/listings/full-stack-software-engineer-testing-evaluation-n9ww2e",
      snippet: "SabiRecruit is hiring a Full-Stack Software Engineer.",
    })).toBe(false);
  });

  it("parses listings without inventing fields that are not present", () => {
    const wellfound = JOB_BOARDS.find((board) => board.id === "wellfound")!;
    const parsed = parseBoardListing(
      {
        title: "Senior Account Executive at BrightSmile Software | Wellfound",
        url: "https://wellfound.com/jobs/1001",
        snippet: "Senior Account Executive at BrightSmile Software. Remote. B2B Sales and CRM.",
        score: 0.9,
        published_at: null,
      },
      wellfound,
      "London",
    );
    expect(parsed).toMatchObject({
      title: "Senior Account Executive",
      company: "BrightSmile Software",
      location: "Remote",
      board: wellfound,
    });
    expect(parsed.snippet).toContain("B2B Sales and CRM");

    const dashed = parseBoardListing(
      {
        title: "Account Executive - BrightSmile Software",
        url: "https://wellfound.com/jobs/1002",
        snippet: "London. Account Executive.",
        score: 0.8,
        published_at: null,
      },
      wellfound,
      "London",
    );
    expect(dashed.title).toBe("Account Executive");
    expect(dashed.company).toBe("BrightSmile Software");
    expect(dashed.location).toBe("London");

    const fromSnippet = parseBoardListing(
      {
        title: "Careers at BrightSmile Software",
        url: "https://wellfound.com/jobs/1003",
        snippet: "BrightSmile Software is hiring a Senior Account Executive in London.",
        score: 0.7,
        published_at: "2026-12-01T00:00:00.000Z",
      },
      wellfound,
      "London",
    );
    expect(fromSnippet.company).toBe("BrightSmile Software");
    expect(fromSnippet.location).toBe("London");

    const empty = parseBoardListing(
      { title: "", url: "https://wellfound.com/jobs/1004", snippet: "", score: 0.1, published_at: null },
      wellfound,
      null,
    );
    expect(empty).toMatchObject({ title: "Untitled listing", company: null, location: null, snippet: "" });
  });

  it("cleans Firecrawl markdown/HTML junk out of titles and snippets", () => {
    const greenhouse = JOB_BOARDS.find((board) => board.id === "greenhouse")!;
    const raw = "## Senior Software Engineer (Full-Stack) [Apply for this job](https://boards.greenhouse.io/valdera/jobs/1) ### Role Description Build product features with TypeScript and React. [[Valdera Logo]](https://cdn.example/logo.png) Equal Opportunity Employer Statement";
    const cleaned = cleanBoardSnippet(raw);
    expect(cleaned).not.toMatch(/##|\[|\]\(|https?:\/\/|Apply for this job|Equal Opportunity/i);
    expect(cleaned).toContain("Senior Software Engineer (Full-Stack)");
    expect(cleaned).toContain("Build product features with TypeScript and React.");
    expect(cleanBoardSnippet("The job you are looking for is no longer open. [[Gusto, Inc. Logo]](https://cdn.example/logo.png)")).toBe("The job you are looking for is no longer open. Gusto, Inc. Logo");

    expect(cleanListingTitle("Job Application for Staff Software Engineer, Solo — Gusto")).toBe("Staff Software Engineer, Solo — Gusto");
    expect(cleanListingTitle("Senior Account Executive at BrightSmile Software | Wellfound")).toBe("Senior Account Executive at BrightSmile Software");
    expect(cleanListingTitle("Open roles — Waymo careers")).toBe("Open roles");

    const parsed = parseBoardListing(
      {
        title: "Job Application for Staff Software Engineer, Solo — Gusto",
        url: "https://boards.greenhouse.io/gusto/jobs/9002",
        snippet: "## Job Application for Staff Software Engineer, Solo [Apply for this job](https://boards.greenhouse.io/gusto/jobs/9002) Gusto is hiring a full-stack engineer to build payroll products with TypeScript.",
        score: 0.7,
        published_at: null,
      },
      greenhouse,
      null,
    );
    expect(parsed.title).toBe("Staff Software Engineer, Solo");
    expect(parsed.company).toBe("Gusto");
    expect(parsed.snippet).not.toMatch(/##|\[|\]\(|https?:\/\//);
    expect(parsed.snippet).toContain("Gusto is hiring a full-stack engineer");
  });

  it("rejects board index pages and closed roles before they reach the shortlist", () => {
    const greenhouse = JOB_BOARDS.find((board) => board.id === "greenhouse")!;
    const lever = JOB_BOARDS.find((board) => board.id === "lever")!;
    expect(isBoardListingUrl(greenhouse, "https://boards.greenhouse.io/acme/jobs/1")).toBe(true);
    expect(isBoardListingUrl(greenhouse, "https://job-boards.greenhouse.io/acme/jobs/1234567")).toBe(true);
    expect(isBoardListingUrl(greenhouse, "https://boards.greenhouse.io/waymo")).toBe(false);
    expect(isBoardListingUrl(greenhouse, "https://job-boards.greenhouse.io/embed/job_board?for=waymo")).toBe(false);
    expect(isBoardListingUrl(lever, "https://jobs.lever.co/valdera/9a2e6d63-6fff-4126-8114-21fb6e50ccd0")).toBe(true);
    expect(isBoardListingUrl(lever, "https://jobs.lever.co/valdera")).toBe(false);
    const jobberman = JOB_BOARDS.find((board) => board.id === "jobberman")!;
    expect(isBoardListingUrl(jobberman, "https://www.jobberman.com/listings/full-stack-software-engineer-testing-evaluation-n9ww2e")).toBe(true);
    expect(isBoardListingUrl(jobberman, "https://www.jobberman.com/jobs/engineering-technology/remote/full-time")).toBe(false);
    expect(isBoardListingUrl(jobberman, "https://www.jobberman.com/jobs/1")).toBe(false);

    expect(isLikelyJobSearchPage({
      title: "Open roles — Waymo careers",
      url: "https://boards.greenhouse.io/waymo",
      snippet: "## Open Roles ### City - San Francisco",
    })).toBe(true);
    expect(isLikelyJobSearchPage({
      title: "Open roles",
      url: "https://boards.greenhouse.io/waymo/jobs/12345",
      snippet: "Open roles at Waymo.",
    })).toBe(true);
    expect(isLikelyJobSearchPage({
      title: "Senior Software Engineer (Full-Stack)",
      url: "https://jobs.lever.co/valdera/9a2e6d63-6fff-4126-8114-21fb6e50ccd0",
      snippet: "Build product features with TypeScript and React.",
    })).toBe(false);

    expect(isClosedListing({ title: "Staff Software Engineer, Solo", snippet: "The job you are looking for is no longer open." })).toBe(true);
    expect(isClosedListing({ title: "Senior Software Engineer", snippet: "This position has been filled." })).toBe(true);
    expect(isClosedListing({ title: "Senior Software Engineer", snippet: "Build product features with TypeScript and React." })).toBe(false);
  });

  it("detects removed listing pages and redirects back to a board index", () => {
    expect(isMissingListing({
      title: "Page not found | Work at a Startup",
      text: "The page you requested could not be found.",
    })).toBe(true);
    expect(isMissingListing({
      title: "410: Page no longer available",
      text: "This job may have been removed.",
    })).toBe(true);
    expect(isMissingListing({
      title: "Senior Software Engineer",
      text: "Job posting not found.",
    })).toBe(true);
    expect(isMissingListing({
      title: "Senior Software Engineer at Gusto",
      text: "Requirements: 5+ years building payroll products with TypeScript.",
    })).toBe(false);

    const aired = "https://boards.greenhouse.io/airtable/jobs/12345";
    expect(isBoardIndexFinalUrl(aired, "https://boards.greenhouse.io/airtable?error=true")).toBe(true);
    expect(isBoardIndexFinalUrl(aired, "https://boards.greenhouse.io/airtable")).toBe(true);
    expect(isBoardIndexFinalUrl(aired, "https://example.com/jobs/12345")).toBe(true);
    expect(isBoardIndexFinalUrl(aired, "https://boards.greenhouse.io/airtable/jobs/12345")).toBe(false);
    expect(isBoardIndexFinalUrl("https://example.com/job", "https://example.com/other")).toBe(false);
  });

  it("collapses apply/application URL variants into one vacancy key", () => {
    expect(listingKey("https://jobs.lever.co/acme/123/apply")).toBe("https://jobs.lever.co/acme/123");
    expect(listingKey("https://jobs.lever.co/acme/123")).toBe("https://jobs.lever.co/acme/123");
    expect(listingKey("https://jobs.ashbyhq.com/acme/abc/application")).toBe("https://jobs.ashbyhq.com/acme/abc");
    expect(listingKey("https://jobs.ashbyhq.com/acme/abc")).toBe("https://jobs.ashbyhq.com/acme/abc");
    expect(listingKey("https://wellfound.com/jobs/1001/?utm_source=newsletter")).toBe("https://wellfound.com/jobs/1001");
    expect(listingKey("https://jobs.lever.co/acme/abc")).not.toBe(listingKey("https://jobs.lever.co/acme/def"));
    expect(listingKey("javascript:alert(1)")).toBeNull();
  });

  it("checks listing level and role fit against the candidate brief", () => {
    expect(listingLevel("Senior Software Engineer")).toBe("senior");
    expect(listingLevel("Staff Software Engineer, Solo")).toBe("lead");
    expect(listingLevel("Junior Software Engineer")).toBe("junior");
    expect(listingLevel("Software Engineering Intern")).toBe("intern");
    expect(listingLevel("Software Engineer")).toBeNull();

    expect(levelFitsCandidate("senior", "senior")).toBe(true);
    expect(levelFitsCandidate("lead", "senior")).toBe(true);
    expect(levelFitsCandidate("junior", "senior")).toBe(false);
    expect(levelFitsCandidate("intern", "mid")).toBe(false);
    expect(levelFitsCandidate("mid", "mid")).toBe(true);
    expect(levelFitsCandidate(null, "mid")).toBe(true);
    expect(levelFitsCandidate("senior", null)).toBe(true);

    expect(titleMatchesRole("Senior Software Engineer", "Software Engineer")).toBe(true);
    expect(titleMatchesRole("Staff Software Engineer, Solo", "Software Engineer")).toBe(true);
    expect(titleMatchesRole("Senior Account Executive", "Software Engineer")).toBe(false);
    expect(titleMatchesRole("Account Executive", "Senior Account Executive")).toBe(true);
    expect(titleMatchesRole("Sales Engineer", "Software Engineer")).toBe(false);
    expect(titleMatchesRole("Marketing Manager", "Product Manager")).toBe(false);
    expect(titleMatchesRole("Full Stack Designer", "Full Stack Developer")).toBe(false);
    expect(titleMatchesRole("Full-Stack Software Engineer (Remote)", "Full Stack Software Engineer")).toBe(true);
    expect(titleMatchesRole("Untitled listing", "Software Engineer")).toBe(false);
  });

  it("recovers a real listing title and cleaned snippet from a fetched board page", () => {
    expect(usableListingTitle("Jobs at Affirm")).toBeNull();
    expect(usableListingTitle("Senior Software Engineer")).toBe("Senior Software Engineer");
    expect(listingTitleFromPage("Jobs at Affirm", "\nApply\nSenior Software Engineer\nAbout us\n", "Jobs at Affirm"))
      .toBe("Senior Software Engineer");

    const greenhouse = JOB_BOARDS.find((board) => board.id === "greenhouse")!;
    const parsed = parseFetchedBoardListing(
      {
        title: "Jobs at Gusto",
        url: "https://boards.greenhouse.io/gusto/jobs/9002",
        snippet: "Jobs at Gusto",
        score: 0.8,
        published_at: null,
      },
      greenhouse,
      {
        title: "Senior Account Executive — Gusto",
        text: "Senior Account Executive at Gusto. Remote.\nRequirements: 5+ years of experience with B2B Sales and CRM.\nApply for this job",
      },
    );
    expect(parsed.title).toBe("Senior Account Executive");
    expect(parsed.company).toBe("Gusto");
    expect(parsed.snippet).toContain("Requirements: 5+ years of experience with B2B Sales and CRM.");
    expect(parsed.snippet).not.toMatch(/Apply for this job|https?:\/\//);
  });
});
