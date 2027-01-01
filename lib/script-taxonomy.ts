import { z } from "zod";

export const winnerTiers = ["super", "high", "promising", "testing"] as const;
export const hookTypes = ["question", "problem", "bold_claim", "demonstration", "testimonial", "offer", "story", "other"] as const;
export const scriptFormats = ["ugc", "demonstration", "testimonial", "voiceover", "founder", "story", "other"] as const;
export const scriptAngles = ["pain_point", "benefit", "social_proof", "comparison", "offer", "curiosity", "other"] as const;

const section = z.string().trim().min(1).max(350).nullish();
export const scriptClassification = z.object({
  summary: z.string().trim().min(1).max(500),
  hookType: z.enum(hookTypes).nullish(),
  format: z.enum(scriptFormats).nullish(),
  angle: z.enum(scriptAngles).nullish(),
  breakdown: z.object({
    hook: section,
    problem: section,
    solution: section,
    proof: section,
    offer: section,
    callToAction: section,
  }).nullish(),
});

export type ScriptBreakdown = NonNullable<z.infer<typeof scriptClassification>["breakdown"]>;

export const scriptCuration = z.object({
  saved: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).transform((tags) => [...new Set(tags)]).optional(),
  notes: z.string().max(3000).optional(),
}).strict().refine((value) => Object.keys(value).length > 0);
