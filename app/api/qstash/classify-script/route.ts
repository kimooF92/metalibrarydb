import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";

export async function POST(request: Request) {
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;
  if (!currentSigningKey || !nextSigningKey) {
    return Response.json({ error: "QStash signing keys missing" }, { status: 503 });
  }
  // Acknowledge deliveries published before Script Library classification was retired.
  return verifySignatureAppRouter(async () => Response.json({ status: "skipped" }), {
    currentSigningKey, nextSigningKey,
  })(request);
}
