import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";
import { NextResponse } from "next/server";
import { runProductTranscriptionSchedule } from "@/lib/script-pilot";

export const maxDuration = 60;

export async function POST(req: Request) {
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;
  if (!currentSigningKey || !nextSigningKey) {
    return NextResponse.json({ error: "QStash signing keys missing" }, { status: 503 });
  }
  return verifySignatureAppRouter(async () => {
    return NextResponse.json(await runProductTranscriptionSchedule());
  }, { currentSigningKey, nextSigningKey, clockTolerance: 60 })(req);
}
