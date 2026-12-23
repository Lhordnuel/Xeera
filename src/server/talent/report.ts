import type {
  EvidenceStatus,
  TalentIntake,
  TalentVerificationReport,
  VaultioEvidenceItem,
  VaultioTalentEvidence,
  VaultioTalentProfile,
} from "../../shared/domain";
import { EVIDENCE_STATUSES } from "../../shared/domain";
import { splitSkillList } from "./intake";

const STATUS_RANK: Record<EvidenceStatus, number> = { proven: 3, partial: 1, not_shown: 0, not_assessed: 0 };

function normalizeStatus(value: unknown): EvidenceStatus {
  return (EVIDENCE_STATUSES as readonly string[]).includes(String(value)) ? (value as EvidenceStatus) : "not_assessed";
}

function skillKey(skill: string): string {
  return skill.trim().toLowerCase();
}

function asText(value: unknown, max = 500): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

/**
 * Build the talent's own verification report from Vaultio's talent endpoints.
 * Every label is copied from Vaultio's evidence graph (proven / partial /
 * not_assessed) or marked not_shown when no evidence exists. Missing evidence
 * is never presented as inability, and no label is upgraded locally.
 */
export function buildTalentVerificationReport(input: {
  organizationId: string;
  reportId: string;
  generatedAt: string;
  vaultioAppBaseUrl: string;
  profile: VaultioTalentProfile;
  evidence: VaultioTalentEvidence;
  intake?: TalentIntake | null;
  nowMs?: number;
}): TalentVerificationReport {
  const { profile, evidence, intake } = input;
  const app = input.vaultioAppBaseUrl.replace(/\/+$/, "");
  const nowMs = input.nowMs ?? Date.now();

  // --- expired assessments: Vaultio's evidence items can still say "proven"
  // after the underlying assessment expired. Never present expired evidence as
  // currently proven/verified.
  const expiredSkillKeys = new Set<string>();
  for (const assessment of evidence.verified_skill_assessments) {
    const expired = Boolean(
      (assessment.expires_at && Date.parse(assessment.expires_at) <= nowMs)
      || /expired/i.test(String(assessment.status ?? "")),
    );
    if (!expired) continue;
    const names = assessment.skill_names?.length ? assessment.skill_names : assessment.skill_name ? [assessment.skill_name] : [];
    for (const name of names) expiredSkillKeys.add(skillKey(name));
    if (assessment.skill_name) expiredSkillKeys.add(skillKey(assessment.skill_name));
  }

  // --- verified skills: strongest label per skill from Vaultio evidence items
  const bySkill = new Map<string, { skill: string; status: EvidenceStatus; item: VaultioEvidenceItem; expired?: boolean }>();
  for (const item of evidence.evidence_items) {
    const skill = item.skill?.trim();
    if (!skill) continue;
    const key = skillKey(skill);
    let status = normalizeStatus(item.status);
    const expired = status === "proven" && expiredSkillKeys.has(key);
    if (expired) status = "partial";
    const existing = bySkill.get(key);
    if (!existing || STATUS_RANK[status] > STATUS_RANK[existing.status]) {
      bySkill.set(key, { skill, status, item, expired });
    }
  }
  const verified_skills = [...bySkill.values()]
    .sort((a, b) => STATUS_RANK[b.status] - STATUS_RANK[a.status] || a.skill.localeCompare(b.skill))
    .map(({ skill, status, item, expired }) => ({
      skill,
      status,
      summary: expired
        ? "Vaultio assessment expired — retake to refresh this evidence; not currently proven."
        : asText(item.evidence_summary) || (status === "proven" ? "Vaultio Verified assessment evidence." : "Evidence recorded in Vaultio."),
      source: asText(item.source) || "Vaultio evidence",
      assessed_at: item.assessed_at ?? null,
    }));

  // --- assessment checks: raw Vaultio Verified assessment records
  const assessment_checks = evidence.verified_skill_assessments.map((assessment) => {
    const expired = Boolean(
      (assessment.expires_at && Date.parse(assessment.expires_at) <= nowMs)
      || /expired/i.test(String(assessment.status ?? "")),
    );
    const status = assessment.status || "unknown";
    const skillNames = assessment.skill_names.length ? assessment.skill_names : assessment.skill_name ? [assessment.skill_name] : [];
    let summary: string;
    if (assessment.overall_score !== null && assessment.overall_score !== undefined) {
      summary = `Score ${assessment.overall_score}${assessment.grade ? ` · grade ${assessment.grade}` : ""}${expired ? " · expired" : ""}.`;
    } else if (/pending|progress|started|incomplete|invited/i.test(status)) {
      summary = `Not completed yet (${status}). No verified result yet.`;
    } else if (expired) {
      summary = "Expired — retake to refresh this evidence.";
    } else {
      summary = `Status: ${status}.`;
    }
    return {
      id: assessment.id,
      skill_names: skillNames,
      role_title: assessment.role_title,
      status,
      overall_score: assessment.overall_score ?? null,
      grade: assessment.grade ?? null,
      completed_at: assessment.completed_at ?? null,
      expires_at: assessment.expires_at ?? null,
      expired,
      summary,
    };
  });

  // --- online presence (GitHub / LinkedIn analysis status from Vaultio)
  const presence = evidence.online_presence;
  const online_presence = presence
    ? {
        github_connected: Boolean(presence.github_connected),
        github_username: presence.github_username ?? null,
        github_score: presence.github_score ?? null,
        linkedin_connected: Boolean(presence.linkedin_connected),
        linkedin_score: presence.linkedin_score ?? null,
        analysis_status: presence.analysis_status ?? null,
        analysis_error: presence.analysis_error ?? null,
        overall_score: presence.overall_score ?? null,
        last_analyzed_at: presence.last_analyzed_at ?? null,
      }
    : null;

  // --- strengths
  const strengths = verified_skills
    .filter((item) => item.status === "proven")
    .slice(0, 12)
    .map((item) => `${item.skill} — proven by Vaultio Verified evidence: ${item.summary}`);

  // --- gaps: partial / not_assessed items, profile skills with no evidence,
  // and intake skills the talent wants to lead with but has not verified yet.
  const gaps: TalentVerificationReport["gaps"] = [];
  const gapKeys = new Set<string>();
  for (const item of verified_skills) {
    if (item.status === "proven") continue;
    gapKeys.add(skillKey(item.skill));
    gaps.push({
      skill: item.skill,
      status: item.status,
      note: item.status === "partial"
        ? `${item.summary} Partial evidence — not fully verified.`
        : `${item.summary} Claimed or expected, not assessed yet.`,
    });
  }
  for (const skill of profile.skills) {
    const key = skillKey(skill);
    if (bySkill.has(key) || gapKeys.has(key)) continue;
    gapKeys.add(key);
    gaps.push({
      skill,
      status: "not_shown",
      note: "Listed on your Vaultio profile with no assessment evidence yet. Not shown is not proof of inability.",
    });
  }
  for (const skill of splitSkillList(intake?.skills)) {
    const key = skillKey(skill);
    if (bySkill.has(key) || gapKeys.has(key)) continue;
    gapKeys.add(key);
    gaps.push({
      skill,
      status: "not_shown",
      note: "You mentioned this skill in intake; Vaultio has no evidence for it yet.",
    });
  }

  // --- verification steps (deep links into Vaultio, never duplicated actions)
  const verification_steps: TalentVerificationReport["verification_steps"] = [];
  const hasUnproven = gaps.length > 0 || verified_skills.length === 0;
  if (hasUnproven || assessment_checks.some((check) => check.expired)) {
    verification_steps.push({
      title: "Verify your skills with Vaultio Verified assessments",
      why: "Vaultio Verified assessments are what turn a claimed skill into proven evidence. Anything not assessed stays labelled not assessed.",
      action_label: "Open Vaultio Verified",
      url: `${app}/vaultio-verified`,
      kind: "skill_assessment",
    });
  }
  if (!presence?.github_connected) {
    verification_steps.push({
      title: "Connect GitHub in Vaultio",
      why: "A connected GitHub lets Vaultio analyse real code work and adds online-presence evidence alongside your assessments.",
      action_label: "Connect GitHub",
      url: `${app}/profile`,
      kind: "github",
    });
  } else if (presence.analysis_status && /pending|running|queued|failed|error/i.test(presence.analysis_status)) {
    verification_steps.push({
      title: "Check your GitHub analysis in Vaultio",
      why: presence.analysis_error
        ? `Vaultio reported: ${presence.analysis_error}`
        : "Vaultio is still analysing your connected GitHub, or the analysis needs attention.",
      action_label: "Open Vaultio profile",
      url: `${app}/profile`,
      kind: "online_presence",
    });
  }
  if (!profile.profession || profile.skills.length === 0 || !profile.bio) {
    verification_steps.push({
      title: "Complete your Vaultio profile",
      why: "A clear headline, bio and skills list help Vaultio match you to the right roles and give recruiters context.",
      action_label: "Edit Vaultio profile",
      url: `${app}/profile`,
      kind: "profile",
    });
  }
  const verifiedProfile = profile.verified_profile;
  const verifiedSlug = verifiedProfile?.slug?.trim() || null;
  const verifiedProfileShareable = Boolean(
    verifiedSlug && verifiedProfile?.is_public === true && verifiedProfile?.share_with_recruiters === true,
  );
  const verifiedProfileUrl = verifiedProfileShareable && verifiedSlug ? `${app}/v/${encodeURIComponent(verifiedSlug)}` : null;
  if (!verifiedProfileShareable) {
    verification_steps.push({
      title: "Publish your verified profile",
      why: "Make your verified profile public and allow sharing with recruiters so Xeera can attach your Vaultio Verified profile link to every pitch.",
      action_label: "Review verified profile settings",
      url: `${app}/profile`,
      kind: "profile",
    });
  }
  verification_steps.push({
    title: "Review matched jobs",
    why: "When your evidence is as strong as it can be, Xeera can source jobs from Vaultio and the web and research the companies for you.",
    action_label: "Browse Vaultio jobs",
    url: `${app}/jobs`,
    kind: "jobs",
  });

  // --- notices
  const notices: string[] = [
    "Labels: proven = Vaultio Verified assessment evidence; partial = some evidence that does not fully verify the skill; not assessed / not shown = no verified evidence yet. Missing evidence is never proof of inability.",
  ];
  if (!profile.is_verified) {
    notices.push("Your Vaultio profile is not marked as verified yet. Completing the checks above can change that.");
  }
  const expiredCount = assessment_checks.filter((check) => check.expired).length;
  if (expiredCount > 0) {
    notices.push(`${expiredCount} assessment result${expiredCount === 1 ? " has" : "s have"} expired — retaking refreshes that evidence.`);
  }
  if (evidence.pending_assessments.length > 0) {
    notices.push(`${evidence.pending_assessments.length} assessment${evidence.pending_assessments.length === 1 ? " is" : "s are"} still pending and not counted as evidence.`);
  }
  if (verified_skills.length === 0) {
    notices.push("No verified evidence items were found yet, so nothing is labelled proven.");
  } else if (!verified_skills.some((item) => item.status === "proven")) {
    notices.push("No skills are labelled proven yet — partial evidence is not counted as proven.");
  }

  const sources_consulted = [...new Set([
    ...evidence.sources_consulted.filter((source) => typeof source === "string" && source.trim()),
    ...verified_skills.map((item) => item.source).filter(Boolean),
  ])];

  return {
    id: input.reportId,
    organization_id: input.organizationId,
    generated_at: input.generatedAt,
    talent: {
      id: profile.id,
      full_name: profile.full_name,
      profession: profile.profession,
      bio: profile.bio,
      years_of_experience: profile.years_of_experience,
      country: profile.country,
      github_url: profile.github_url,
      linkedin_url: profile.linkedin_url,
      website: profile.website,
      is_verified: Boolean(profile.is_verified),
      verified_profile_public: profile.verified_profile?.is_public ?? null,
      verified_profile_url: verifiedProfileUrl,
      verified_profile_slug: verifiedSlug,
      share_with_recruiters: profile.verified_profile?.share_with_recruiters ?? null,
      target_roles: [...new Set([
        ...(profile.verified_profile?.target_roles ?? []),
        ...(profile.verified_profile?.recommended_target_roles ?? []),
      ])],
      profile_skills: profile.skills,
    },
    verified_skills,
    assessment_checks,
    online_presence,
    strengths,
    gaps,
    verification_steps,
    notices,
    sources_consulted,
    evidence_schema: "vaultio.talent_evidence.v1",
  };
}
