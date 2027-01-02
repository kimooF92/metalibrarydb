import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { adScripts, adTranscripts } from "@/db/schema";
import { scriptMetrics, workspaceAdMetrics } from "@/lib/script-metrics";

export const transcriptRevision = sql<string>`extract(epoch from ${adTranscripts.updatedAt})`;

export async function recordCompletedScript(workspaceId: string, adId: string, transcriptId: string) {
  const [[transcript], [observation]] = await Promise.all([
    db.select({
      revision: transcriptRevision,
      language: adTranscripts.language,
      hook: sql<string | null>`left(${adTranscripts.hookText}, 300)`,
    }).from(adTranscripts).where(and(
      eq(adTranscripts.id, transcriptId), eq(adTranscripts.adId, adId), eq(adTranscripts.status, "completed"),
    )),
    workspaceAdMetrics(workspaceId, [adId]),
  ]);
  if (!transcript || !observation) return false;

  const metrics = scriptMetrics(observation);
  const result = await db.insert(adScripts).values({
    workspaceId, adId, transcriptId, transcriptRevision: transcript.revision,
    language: transcript.language, hook: transcript.hook, ...metrics,
  }).onConflictDoUpdate({
    target: [adScripts.workspaceId, adScripts.adId],
    setWhere: sql`(excluded.transcript_revision, excluded.transcript_id) >=
      (${adScripts.transcriptRevision}, ${adScripts.transcriptId})`,
    set: {
      ...metrics,
      transcriptId,
      transcriptRevision: transcript.revision,
      language: transcript.language,
      hook: transcript.hook,
    },
  });
  return result.count > 0;
}

export async function registerCompletedScript(workspaceId: string | undefined, adId: string, transcriptId: string) {
  if (!workspaceId) return;
  try {
    await recordCompletedScript(workspaceId, adId, transcriptId);
  } catch (error) {
    console.error("[Script Library] Could not register completed transcript", transcriptId, error);
  }
}
