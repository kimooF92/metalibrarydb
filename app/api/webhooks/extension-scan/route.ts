import { inspectScan } from "@/lib/extension-scans";
import { reply } from "@/lib/extension-access";

export const maxDuration = 60;

export async function POST(request: Request) {
  const params = new URL(request.url).searchParams;
  const id = params.get("id") || "";
  const proof = params.get("proof") || "";
  if (![id,proof].every(value => /^[0-9a-f-]{36}$/.test(value))) return reply({error:"invalid"},400);
  try {
    const body = await request.json();
    const run = body?.eventData?.actorRunId || body?.resource?.id;
    // Never trust the event's dataset or success flag. Re-read the run from Apify.
    return await inspectScan(id,"","callback",params,proof,run);
  } catch { return reply({error:"unavailable"},503); }
}

