import { describe, expect, it } from "vitest";
import {
  deriveSearchBrief,
  deriveSeniority,
  findCityInText,
  normalizeRoleTitle,
  normalizeSkills,
  roleTokens,
} from "../src/server/talent/searchBrief";

describe("conversational search brief normalisation", () => {
  it("turns free-form role sentences into clean search role phrases", () => {
    expect(normalizeRoleTitle("i am looking for a software engineering role in san fransico")).toBe("Software Engineer");
    expect(normalizeRoleTitle("I'm searching for a senior software engineering role")).toBe("Senior Software Engineer");
    expect(normalizeRoleTitle("Senior Account Executive at a SaaS company")).toBe("Senior Account Executive");
    expect(normalizeRoleTitle("looking for a mid-level data analyst job in London")).toBe("Data Analyst");
    expect(normalizeRoleTitle("Software Engineer (Full-Stack)")).toBe("Software Engineer Full Stack");
    expect(normalizeRoleTitle("")).toBe("");
    expect(normalizeRoleTitle(null)).toBe("");
  });

  it("finds canonical city names, including common typos, without inventing one from 'Remote'", () => {
    expect(findCityInText("san fransico")).toBe("San Francisco");
    // Single-word aliases are not fuzzy-matched: ordinary words must not become cities.
    expect(findCityInText("settle for a role")).toBe("");
    expect(findCityInText("parish council role")).toBe("");
    expect(findCityInText("soul searching")).toBe("");
    expect(normalizeRoleTitle("software engineer based in London")).toBe("Software Engineer");
    expect(normalizeRoleTitle("software engineer for a fintech in London")).toBe("Software Engineer");
    expect(findCityInText("Remote in the UK")).toBe("");
    expect(findCityInText("London, UK")).toBe("London");
    expect(findCityInText("Lagos, Nigeria")).toBe("Lagos");
    expect(findCityInText("hybrid in sf bay area")).toBe("San Francisco");
    expect(findCityInText("Remote")).toBe("");
    expect(findCityInText("")).toBe("");
  });

  it("derives seniority from level words or years of experience", () => {
    expect(deriveSeniority("Senior, 6 years of experience", "Senior Account Executive at a SaaS company")).toEqual({
      seniority: "senior",
      years: 6,
    });
    expect(deriveSeniority("mid level 4years of experince", "")).toEqual({ seniority: "mid", years: 4 });
    expect(deriveSeniority("Entry-level, 1 year", "")).toEqual({ seniority: "junior", years: 1 });
    expect(deriveSeniority("", "Staff Software Engineer")).toEqual({ seniority: "lead", years: null });
    expect(deriveSeniority("5 years of experience", "")).toEqual({ seniority: "senior", years: 5 });
    expect(deriveSeniority("", "Software Engineer")).toEqual({ seniority: null, years: null });
  });

  it("normalises conversational skills into short terms", () => {
    expect(normalizeSkills("TypeScript, React and Node.js")).toEqual(["TypeScript", "React", "Node.js"]);
    expect(normalizeSkills(["B2B Sales", "CRM", "CRM"])).toEqual(["B2B Sales", "CRM"]);
    expect(normalizeSkills("I am looking for a role")).toEqual([]);
  });

  it("builds a deterministic brief from messy intake answers", () => {
    const brief = deriveSearchBrief({
      desiredRole: "i am looking for a software engineering role in san fransico",
      locations: "hybrid and open to relocate",
      seniority: "Senior, 7 years of experience",
      skills: "TypeScript, React and Node.js",
    });
    expect(brief).toMatchObject({
      role: "Software Engineer",
      location: "San Francisco",
      remote: false,
      hybrid: true,
      relocate: true,
      seniority: "senior",
      years: 7,
      skills: ["TypeScript", "React", "Node.js"],
    });

    const remoteBrief = deriveSearchBrief({
      desiredRole: "Senior Account Executive at a SaaS company",
      locations: "Remote in the UK",
      seniority: "Senior, 6 years of experience",
      skills: "B2B Sales, CRM and Negotiation",
    });
    expect(remoteBrief).toMatchObject({
      role: "Senior Account Executive",
      location: "",
      remote: true,
      hybrid: false,
      relocate: false,
      seniority: "senior",
      years: 6,
      skills: ["B2B Sales", "CRM", "Negotiation"],
    });

    const fallback = deriveSearchBrief({ desiredRole: "", locations: "", seniority: "", skills: "" });
    expect(fallback.role).toBe("Jobs");
    expect(fallback.location).toBe("");
  });

  it("extracts meaningful role tokens for relevance checks", () => {
    expect(roleTokens("Senior Software Engineer")).toEqual(["software", "engineer"]);
    expect(roleTokens("Senior Account Executive")).toEqual(["account", "executive"]);
    expect(roleTokens("Engineer")).toEqual(["engineer"]);
  });
});
