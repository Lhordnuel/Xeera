import { z } from "zod";
import type { AnyScope } from "../../shared/domain";
import type { ToolContext, ToolPolicyShape, ToolRisk } from "./policy";

/**
 * Typed tool registry. Only these tools exist for the agent; there is no
 * generic "call any Vaultio endpoint" escape hatch. Every definition declares
 * its scopes, risk class and input schema, and the executor validates all three
 * again before running.
 */
export interface ToolDefinition<I = unknown, O = unknown> extends ToolPolicyShape {
  name: string;
  description: string;
  scopes: AnyScope[];
  risk: ToolRisk;
  inputSchema: z.ZodType<I>;
  outputSchema: z.ZodType<O>;
  execute: (input: I, context: ToolContext) => Promise<O>;
}

function defineTool<I, O>(definition: ToolDefinition<I, O>): ToolDefinition<I, O> {
  return definition;
}

const roleId = z.string().uuid();
const candidateId = z.string().uuid();
const paginationInput = {
  limit: z.number().int().min(1).max(50).optional(),
  cursor: z.string().max(500).nullable().optional(),
};

// Role write inputs mirror the Vaultio roles:write contract exactly. The same
// schemas are reused when preparing an approval so the payload hash that the
// policy layer compares is computed over the identical normalised mutation.
export const ROLE_DOMAINS = [
  "engineering", "design", "marketing", "sales", "product",
  "data", "operations", "finance", "hr", "customer_success", "general",
] as const;
export const ROLE_STATUSES = ["open", "in_progress", "completed", "cancelled"] as const;
export const ROLE_JOB_TYPES = ["full_time", "part_time", "contract", "freelance"] as const;
export const ROLE_EXPERIENCE_LEVELS = ["entry", "junior", "mid", "senior", "any"] as const;

const roleTitle = z.string().trim().min(3).max(200);
const roleDescription = z.string().trim().min(20).max(5000);
const roleStringList = (maxItems: number, maxLength: number) =>
  z
    .array(z.string().trim().min(1).max(maxLength))
    .max(maxItems)
    .transform((items) => {
      // Vaultio trims and de-duplicates (case-insensitively) list items, so the
      // approved payload normalises the same way before its hash is computed.
      const seen = new Set<string>();
      const out: string[] = [];
      for (const item of items) {
        const key = item.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
      return out;
    });
const roleDeadline = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "deadline must be a YYYY-MM-DD date")
  .nullable();
const roleBudget = z
  .number()
  .min(0)
  .max(1_000_000)
  .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, "budget must have at most 2 decimal places");

const roleCreateFields = {
  title: roleTitle,
  description: roleDescription,
  required_skills: roleStringList(30, 80).optional(),
  location: z.string().trim().max(120).nullable().optional(),
  is_remote: z.boolean().optional(),
  job_type: z.enum(ROLE_JOB_TYPES).nullable().optional(),
  experience_level: z.enum(ROLE_EXPERIENCE_LEVELS).nullable().optional(),
  role_domain: z.enum(ROLE_DOMAINS).nullable().optional(),
  budget: roleBudget.optional(),
  deadline: roleDeadline.optional(),
  benefits: roleStringList(20, 160).nullable().optional(),
  application_instructions: z.string().trim().max(3000).nullable().optional(),
};

export const roleCreateInputSchema = z.object(roleCreateFields).strict();
export type RoleCreateInput = z.infer<typeof roleCreateInputSchema>;

export const roleUpdateInputSchema = z
  .object({
    role_id: roleId,
    title: roleTitle.optional(),
    description: roleDescription.optional(),
    required_skills: roleStringList(30, 80).optional(),
    location: z.string().trim().max(120).nullable().optional(),
    is_remote: z.boolean().optional(),
    job_type: z.enum(ROLE_JOB_TYPES).nullable().optional(),
    experience_level: z.enum(ROLE_EXPERIENCE_LEVELS).nullable().optional(),
    role_domain: z.enum(ROLE_DOMAINS).nullable().optional(),
    budget: roleBudget.optional(),
    deadline: roleDeadline.optional(),
    benefits: roleStringList(20, 160).nullable().optional(),
    application_instructions: z.string().trim().max(3000).nullable().optional(),
    status: z.enum(ROLE_STATUSES).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).some((key) => key !== "role_id"), {
    message: "Provide at least one role field to update.",
  });
export type RoleUpdateInput = z.infer<typeof roleUpdateInputSchema>;

export const tools = {
  "vaultio.me": defineTool({
    name: "vaultio.me",
    description: "Inspect the connected Vaultio credential, organisation and scopes.",
    scopes: [],
    risk: "read",
    inputSchema: z.object({}),
    outputSchema: z.unknown(),
    execute: (_input, context) => context.client.me(),
  }),
  "vaultio.list_roles": defineTool({
    name: "vaultio.list_roles",
    description: "List roles visible to the connected Vaultio organisation.",
    scopes: ["roles:read"],
    risk: "read",
    inputSchema: z.object({
      status: z.string().regex(/^[a-z_]{1,32}$/).optional(),
      ...paginationInput,
    }),
    outputSchema: z.unknown(),
    execute: (input, context) => context.client.listRoles(input),
  }),
  "vaultio.get_role": defineTool({
    name: "vaultio.get_role",
    description: "Fetch one role, including its required skills.",
    scopes: ["roles:read"],
    risk: "read",
    inputSchema: z.object({ role_id: roleId }),
    outputSchema: z.unknown(),
    execute: (input, context) => context.client.getRole(input.role_id),
  }),
  "vaultio.list_applicants": defineTool({
    name: "vaultio.list_applicants",
    description: "Page through the applicants on one role.",
    scopes: ["applicants:read"],
    risk: "read",
    inputSchema: z.object({
      role_id: roleId,
      status: z.string().regex(/^[a-z_]{1,32}$/).optional(),
      stage: z.string().regex(/^[a-z0-9_]{1,40}$/).optional(),
      ...paginationInput,
    }),
    outputSchema: z.unknown(),
    execute: (input, context) => {
      const { role_id, ...params } = input;
      return context.client.listApplicants(role_id, params);
    },
  }),
  "vaultio.get_candidate": defineTool({
    name: "vaultio.get_candidate",
    description: "Fetch a candidate profile and their applications in this organisation.",
    scopes: ["candidates:read"],
    risk: "read",
    inputSchema: z.object({ candidate_id: candidateId }),
    outputSchema: z.unknown(),
    execute: (input, context) => context.client.getCandidate(input.candidate_id),
  }),
  "vaultio.get_evidence": defineTool({
    name: "vaultio.get_evidence",
    description: "Fetch the candidate's verified evidence graph and assessment results.",
    scopes: ["evidence:read"],
    risk: "read",
    inputSchema: z.object({ candidate_id: candidateId, role_id: roleId.optional() }),
    outputSchema: z.unknown(),
    execute: (input, context) => context.client.getEvidence(input.candidate_id, input.role_id ?? null),
  }),
  "vaultio.get_assessment_results": defineTool({
    name: "vaultio.get_assessment_results",
    description: "Fetch results for one role assessment.",
    scopes: ["evidence:read"],
    risk: "read",
    inputSchema: z.object({ assessment_id: z.string().uuid() }),
    outputSchema: z.unknown(),
    execute: (input, context) => context.client.getAssessmentResults(input.assessment_id),
  }),
  "vaultio.get_invitation": defineTool({
    name: "vaultio.get_invitation",
    description: "Verify the current state of an assessment invitation link.",
    scopes: ["roles:read"],
    risk: "read",
    inputSchema: z.object({ invitation_id: z.string().uuid() }),
    outputSchema: z.unknown(),
    execute: (input, context) => context.client.getInvitation(input.invitation_id),
  }),
  "vaultio.create_invitation": defineTool({
    name: "vaultio.create_invitation",
    description:
      "Create (or return) the role's assessment invitation link for an applicant. Requires human approval and recorded candidate consent.",
    scopes: ["assessment:invite"],
    risk: "write",
    inputSchema: z.object({
      role_id: roleId,
      candidate_id: candidateId,
      custom_message: z.string().max(2000).nullable().optional(),
      deadline_at: z.string().datetime({ offset: true }).nullable().optional(),
      candidate_cap: z.number().int().min(1).max(10_000).nullable().optional(),
      consent: z.object({ confirmed: z.literal(true), basis: z.string().min(3).max(500) }),
    }),
    outputSchema: z.unknown(),
    execute: (input, context) => {
      const key = context.approvalIdempotencyKey;
      if (!key) throw new Error("Missing approval idempotency key");
      return context.client.createInvitation(input, key);
    },
  }),
  "vaultio.send_invitation_email": defineTool({
    name: "vaultio.send_invitation_email",
    description:
      "Email an approved assessment invitation link to the candidate through Vaultio's email service. Requires human approval and recorded candidate consent.",
    scopes: ["assessment:invite"],
    risk: "write",
    inputSchema: z.object({
      invitation_id: z.string().uuid(),
      role_id: roleId,
      candidate_id: candidateId,
      custom_message: z.string().max(2000).nullable().optional(),
      consent: z.object({ confirmed: z.literal(true), basis: z.string().min(3).max(500) }),
    }),
    outputSchema: z.unknown(),
    execute: (input, context) => {
      const key = context.approvalIdempotencyKey;
      if (!key) throw new Error("Missing approval idempotency key");
      return context.client.sendInvitationEmail(
        input.invitation_id,
        { candidate_id: input.candidate_id, consent: input.consent, custom_message: input.custom_message ?? null },
        `${key}:email:${input.candidate_id}`,
      );
    },
  }),
  "vaultio.send_follow_up": defineTool({
    name: "vaultio.send_follow_up",
    description:
      "Email a gentle follow-up reminder to an invited candidate who has not completed the assessment yet. Requires human approval; the original invitation recorded candidate consent.",
    scopes: ["assessment:invite"],
    risk: "write",
    inputSchema: z.object({
      invitation_id: z.string().uuid(),
      role_id: roleId,
      candidate_id: candidateId,
      custom_message: z.string().max(2000).nullable().optional(),
    }),
    outputSchema: z.unknown(),
    execute: (input, context) => {
      const key = context.approvalIdempotencyKey;
      if (!key) throw new Error("Missing approval idempotency key");
      return context.client.sendFollowUpEmail(
        input.invitation_id,
        { candidate_id: input.candidate_id, custom_message: input.custom_message ?? null },
        `${key}:followup:${input.candidate_id}`,
      );
    },
  }),

  "vaultio.create_role": defineTool({
    name: "vaultio.create_role",
    description:
      "Create a new role (job posting) in the connected Vaultio organisation. Requires human approval of the exact role payload.",
    scopes: ["roles:write"],
    risk: "write",
    inputSchema: roleCreateInputSchema,
    outputSchema: z.unknown(),
    execute: (input, context) => {
      const key = context.approvalIdempotencyKey;
      if (!key) throw new Error("Missing approval idempotency key");
      return context.client.createRole(roleCreateInputSchema.parse(input), key);
    },
  }),
  "vaultio.update_role": defineTool({
    name: "vaultio.update_role",
    description:
      "Update, close, cancel or reopen an existing role in the connected Vaultio organisation. Requires human approval of the exact role payload.",
    scopes: ["roles:write"],
    risk: "write",
    inputSchema: roleUpdateInputSchema,
    outputSchema: z.unknown(),
    execute: (input, context) => {
      const key = context.approvalIdempotencyKey;
      if (!key) throw new Error("Missing approval idempotency key");
      const { role_id, ...patch } = roleUpdateInputSchema.parse(input);
      return context.client.updateRole(role_id, patch, key);
    },
  }),

  // -------------------------------------------------------------------------
  // Talent-account reads (the connected key is a personal Vaultio talent key).
  // -------------------------------------------------------------------------
  "vaultio.talent_profile": defineTool({
    name: "vaultio.talent_profile",
    description: "Read the connected talent's own Vaultio profile and verified-profile settings.",
    scopes: ["talent:profile:read"],
    risk: "read",
    inputSchema: z.object({}),
    outputSchema: z.unknown(),
    execute: (_input, context) => context.client.getTalentProfile(),
  }),
  "vaultio.talent_evidence": defineTool({
    name: "vaultio.talent_evidence",
    description: "Read the connected talent's own verified skill assessments, evidence items and online-presence status.",
    scopes: ["talent:evidence:read"],
    risk: "read",
    inputSchema: z.object({}),
    outputSchema: z.unknown(),
    execute: (_input, context) => context.client.getTalentEvidence(),
  }),
  "vaultio.talent_job_matches": defineTool({
    name: "vaultio.talent_job_matches",
    description: "Read Vaultio job recommendations and keyword-ranked cached external jobs for the connected talent.",
    scopes: ["talent:jobs:read"],
    risk: "read",
    inputSchema: z.object({ limit: z.number().int().min(1).max(50).optional() }),
    outputSchema: z.unknown(),
    execute: (input, context) => context.client.getTalentJobMatches(input),
  }),
} satisfies Record<string, ToolDefinition<any, any>>;

export type ToolName = keyof typeof tools;
export const toolNames = Object.keys(tools) as ToolName[];

export function getTool(name: string): ToolDefinition<any, any> | undefined {
  return (tools as Record<string, ToolDefinition<any, any>>)[name];
}
