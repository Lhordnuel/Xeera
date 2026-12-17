import {
  TALENT_INTAKE_FIELDS,
  TALENT_INTAKE_QUESTIONS,
  type TalentIntake,
  type TalentIntakeField,
  type TalentStep,
} from "../../shared/domain";

export function emptyIntake(): TalentIntake {
  return {
    desired_role: null,
    locations: null,
    seniority: null,
    skills: null,
    preferences: null,
    compensation: null,
    pitch_style: null,
    selected_job_id: null,
    selected_research_id: null,
    selected_pitch_id: null,
  };
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 2000) : null;
}

export function normalizeIntake(raw: unknown): TalentIntake {
  const base = emptyIntake();
  if (!raw || typeof raw !== "object") return base;
  const record = raw as Record<string, unknown>;
  for (const field of TALENT_INTAKE_FIELDS) base[field] = textOrNull(record[field]);
  base.pitch_style = textOrNull(record.pitch_style);
  base.selected_job_id = textOrNull(record.selected_job_id);
  base.selected_research_id = textOrNull(record.selected_research_id);
  base.selected_pitch_id = textOrNull(record.selected_pitch_id);
  return base;
}

export function nextIntakeField(intake: TalentIntake): TalentIntakeField | null {
  for (const field of TALENT_INTAKE_FIELDS) {
    if (!intake[field]) return field;
  }
  return null;
}

export function answeredIntakeCount(intake: TalentIntake): number {
  return TALENT_INTAKE_FIELDS.filter((field) => Boolean(intake[field])).length;
}

export function applyIntakeAnswer(intake: TalentIntake, field: TalentIntakeField, value: string): TalentIntake {
  return { ...intake, [field]: value.trim().slice(0, 2000) };
}

/** Ask for a missing intake field, in a fixed order. */
export function intakeQuestion(field: TalentIntakeField): string {
  return TALENT_INTAKE_QUESTIONS[field];
}

/** Split a free-text skills/intake answer into short skill-like phrases. */
export function splitSkillList(value: string | null | undefined): string[] {
  if (!value) return [];
  return [...new Set(
    value
      .split(/[,;\n•|]+|\s+\/\s+|\s+\band\b\s+/i)
      .map((part) => part.replace(/^[\s\-–—*]+|[\s.]+$/g, "").trim())
      .filter((part) => part.length >= 2 && part.length <= 60),
  )].slice(0, 20);
}

/**
 * The talent flow's step is derived from what actually exists, never from a
 * requested flag. The stored step mirrors this for cheap reads.
 */
export function deriveTalentStep(input: {
  intake: TalentIntake;
  connected: boolean;
  reportCount: number;
  jobRunCount: number;
  researchCount: number;
  pitchCount: number;
  latestPitchApproved: boolean;
}): TalentStep {
  if (nextIntakeField(input.intake)) return "intake";
  if (!input.connected) return "connect";
  if (input.reportCount === 0) return "verify";
  if (input.jobRunCount === 0) return "jobs";
  if (input.researchCount === 0) return "research";
  if (input.pitchCount === 0) return "pitch";
  return input.latestPitchApproved ? "ready" : "pitch";
}
