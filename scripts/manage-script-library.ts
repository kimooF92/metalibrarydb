import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { client, db } from "@/db";
import { adTranscripts, workspaces } from "@/db/schema";
import { observedInWorkspace } from "@/lib/ad-workspace-access";
import { recordCompletedScript } from "@/lib/script-registration";

const options = z.tuple([z.literal("seed"), z.guid(), z.coerce.number().int().min(1).max(25).optional()]);

async function main() {
  const args = process.argv.slice(2);
  const parsed = options.safeParse(args.filter((arg) => arg !== "--record-only"));
  if (!parsed.success) {
    throw new Error("Usage: npx tsx --env-file=.env.local scripts/manage-script-library.ts seed <workspace-uuid> [1-25]");
  }
  const [mode, workspaceId, limit = 25] = parsed.data;
  const [workspace] = await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
  if (!workspace) throw new Error("Workspace not found.");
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
  let recorded = 0;
  for (const transcript of transcripts) {
    if (await recordCompletedScript(workspaceId, transcript.adId, transcript.id)) recorded++;
  }
  console.log(JSON.stringify({ mode, selected: transcripts.length, recorded }));
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}).finally(() => client.end({ timeout: 3 }));
