/** Deterministic skill matching shared by the evaluator and tests. */

export function normalizeSkill(value: string): string {
  return String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function splitSkillNames(skillName: string): string[] {
  return String(skillName ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function stemToken(token: string): string {
  if (token.length > 5 && token.endsWith("ers")) return token.slice(0, -3);
  if (token.length > 5 && token.endsWith("ing")) return token.slice(0, -3);
  if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
  if (token.length > 3 && token.endsWith("s")) return token.slice(0, -1);
  return token;
}

/**
 * Word-boundary-aware matching. "Java" is not covered by "JavaScript";
 * simple inflections ("callers" / "calling") are treated as the same root.
 */
export function isSkillCovered(requirement: string, evidenceSkill: string): boolean {
  const req = normalizeSkill(requirement);
  if (!req) return false;
  const reqTokens = req.split(" ");
  return splitSkillNames(evidenceSkill).some((part) => {
    const candidate = normalizeSkill(part);
    if (!candidate) return false;
    if (candidate === req) return true;
    if (reqTokens.length === 1) {
      return candidate.split(" ").some((token) => token === req || stemToken(token) === stemToken(req));
    }
    if (` ${candidate} `.includes(` ${req} `)) return true;
    const candidateTokens = candidate.split(" ");
    return reqTokens.every((reqToken) =>
      candidateTokens.some((token) => token === reqToken || stemToken(token) === stemToken(reqToken))
    );
  });
}

export function matchesAnyRequirement(skill: string, requirements: string[]): string | null {
  for (const requirement of requirements) {
    if (isSkillCovered(requirement, skill)) return requirement;
  }
  return null;
}
