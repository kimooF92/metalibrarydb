import { z } from "zod";
import { winnerTiers } from "@/lib/script-taxonomy";

export const retiredScriptFilters = ["hookType", "format", "angle", "language", "category", "classificationStatus"] as const;

export const scriptSortFields = {
  winnerScore: "Score",
  copies: "Copies",
  daysRunning: "Days running",
  transcribedAt: "Transcription date",
} as const;

export type ScriptSortField = keyof typeof scriptSortFields;
export type ScriptSortDirection = "asc" | "desc";

export const scriptFilterFields = {
  q: z.string().trim().min(3).max(120),
  cursor: z.string().min(1).max(180).regex(/^[\w-]+$/),
  limit: z.coerce.number().int().min(1).max(50),
  sortBy: z.enum(Object.keys(scriptSortFields) as [ScriptSortField, ...ScriptSortField[]]),
  sortDir: z.enum(["desc", "asc"]),
  winnerTier: z.enum(winnerTiers),
  brand: z.string().trim().min(1).max(120),
  product: z.string().trim().min(1).max(120),
  tag: z.string().trim().min(1).max(40),
  saved: z.enum(["true", "false"]),
  breakout: z.enum(["true", "false"]),
  lean: z.enum(["true", "false"]),
  minScore: z.coerce.number().int().min(0).max(100),
  minCopies: z.coerce.number().int().min(0).max(2147483647),
};

export const scriptFilters = z.object(scriptFilterFields).partial().extend({
  limit: scriptFilterFields.limit.default(24),
  sortBy: scriptFilterFields.sortBy.default("winnerScore"),
  sortDir: scriptFilterFields.sortDir.default("desc"),
});
