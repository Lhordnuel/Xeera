import { describe, expect, it } from "vitest";
import {
  JOB_BOARDS,
  PRIMARY_JOB_BOARDS,
  boardForUrl,
  buildBoardQuery,
  buildFallbackJobQuery,
  isLikelyJobSearchPage,
  normalizeListingUrl,
  parseBoardListing,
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

    const fallback = buildFallbackJobQuery("Senior Account Executive", "London", true);
    expect(fallback).toBe("Senior Account Executive London remote job hiring");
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
});
