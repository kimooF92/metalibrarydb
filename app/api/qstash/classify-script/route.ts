import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";
import { classificationJob, classifyScript } from "@/lib/script-classification";

export const maxDuration = 60;

export async function POST(request: Request) {
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;
  if (!currentSigningKey || !nextSigningKey) {
    return Response.json({ error: "QStash signing keys missing" }, { status: 503 });
  }
  return verifySignatureAppRouter(async (req: Request) => {
    const job = classificationJob.safeParse(await req.json().catch(() => null));
    if (!job.success) return Response.json({ error: "Invalid classification job" }, { status: 400 });
    return Response.json({ status: await classifyScript(job.data) });
  }, { currentSigningKey, nextSigningKey })(request);
}
