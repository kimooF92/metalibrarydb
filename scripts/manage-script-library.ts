import { and, desc, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import { client, db } from "@/db";
import { adScripts, adTranscripts, workspaces } from "@/db/schema";
import { observedInWorkspace } from "@/lib/ad-workspace-access";
import { dispatchScriptClassification, expiredClassification, recordCompletedScript } from "@/lib/script-classification";

const options = z.tuple([z.enum(["seed", "requeue"]), z.guid(), z.coerce.number().int().min(1).max(25).optional()]);

async function main() {
  const args = process.argv.slice(2);
  const recordOnly = args.includes("--record-only");
  const parsed = options.safeParse(args.filter((arg) => arg !== "--record-only"));
  if (!parsed.success || (recordOnly && parsed.data[0] !== "seed")) {
    throw new Error("Usage: npx tsx --env-file=.env.local scripts/manage-script-library.ts <seed|requeue> <workspace-uuid> [1-25] [--record-only for seed]");
  }
  const [mode, workspaceId, limit = 25] = parsed.data;
  const [workspace] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  if (!workspace) throw new Error("Workspace not found.");
  if (mode === "requeue") {
    const jobs = await db.select({ id: adScripts.id, transcriptId: adScripts.transcriptId, revision: adScripts.transcriptRevision })
      .from(adScripts).where(and(
        eq(adScripts.workspaceId, workspaceId), observedInWorkspace(adScripts.adId, workspaceId),
        or(eq(adScripts.classificationStatus, "pending"), eq(adScripts.classificationStatus, "failed"),
          and(eq(adScripts.classificationStatus, "processing"), expiredClassification())),
      )).orderBy(desc(adScripts.transcriptRevision)).limit(limit);
    let dispatched = 0;
    for (const job of jobs) if (await dispatchScriptClassification(job, true)) dispatched++;
    console.log(JSON.stringify({ mode, selected: jobs.length, dispatched }));
    if (dispatched !== jobs.length) process.exitCode = 1;
    return;
  }

  const transcripts = await db.select({ id: adTranscripts.id, adId: adTranscripts.adId })
    .from(adTranscripts).where(and(
      sql`${adTranscripts.status} = 'completed'`,
      observedInWorkspace(adTranscripts.adId, workspaceId),
      sql`not exists (
        select 1 from ad_transcripts newer where newer.ad_id = ${adTranscripts.adId}
          and newer.status = 'completed'
          and (newer.updated_at, newer.id) > (${adTranscripts.updatedAt}, ${adTranscripts.id})
      )`,
    )).orderBy(desc(adTranscripts.updatedAt), desc(adTranscripts.id)).limit(limit);
  let pending = 0;
  let dispatched = 0;
  for (const transcript of transcripts) {
    const job = await recordCompletedScript(workspaceId, transcript.adId, transcript.id);
    if (!job) continue;
    pending++;
    if (!recordOnly && await dispatchScriptClassification(job)) dispatched++;
  }
  console.log(JSON.stringify({ mode, selected: transcripts.length, pending, dispatched, recordOnly }));
  if (!recordOnly && dispatched !== pending) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}).finally(() => client.end({ timeout: 3 }));
