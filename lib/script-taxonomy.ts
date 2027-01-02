import { z } from "zod";

export const winnerTiers = ["super", "high", "promising", "testing"] as const;
// Historical rows may still contain this payload.
export type ScriptBreakdown = Partial<Record<"hook" | "problem" | "solution" | "proof" | "offer" | "callToAction", string | null>>;

export const scriptCuration = z.object({
  saved: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(12).transform((tags) => [...new Set(tags)]).optional(),
  notes: z.string().max(3000).optional(),
}).strict().refine((value) => Object.keys(value).length > 0);
