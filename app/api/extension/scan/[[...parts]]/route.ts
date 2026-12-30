import { eq } from "drizzle-orm";
import { db } from "@/db";
import { workspaces } from "@/db/schema";
import { checkExtension, reply } from "@/lib/extension-access";
import { startScan, inspectScan } from "@/lib/extension-scans";
import { checkRateLimit, getClientIp, scanRateLimiter } from "@/lib/ratelimit";

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export const maxDuration = 60;

async function handle(request:Request) {
  try {
    const denied = await checkExtension(request);
    if (denied) return denied;
    const {pathname, searchParams} = new URL(request.url);
    const [, , , , id, action] = pathname.split("/");
    if (id) {
      const workspace = searchParams.get("workspaceId") || "";
      if (!uuid.test(id) || !uuid.test(workspace)) return reply({error:"invalid_context"},400);
      return await inspectScan(id,workspace,action || "status",searchParams);
    }
    const requestId = request.headers.get("idempotency-key") || "";
    const body = await request.json().catch(()=>null);
    if (!body || !uuid.test(requestId) || typeof body.forceRefresh !== "boolean" ||
      Object.keys(body).some(k=>!["workspaceId","pageId","country","forceRefresh","url"].includes(k)))
      return reply({error:"invalid_request"},400);
    const {workspaceId,pageId,country,url,forceRefresh} = body;
    if (typeof workspaceId !== "string" || !uuid.test(workspaceId) || typeof pageId !== "string" ||
        !/^\d{6,24}$/.test(pageId) || typeof country !== "string" || !/^(ALL|[A-Z]{2})$/.test(country) ||
        url !== "https://www.facebook.com/ads/library/?view_all_page_id="+pageId+"&country="+country)
      return reply({error:"invalid_context"},400);
    if (!scanRateLimiter) return reply({error:"cloud_unavailable"},503);
    const rate = await checkRateLimit(scanRateLimiter, "extension:"+getClientIp(request));
    if (!rate.success) return reply({error:"rate_limited"},429,rate.retryAfterSeconds);
    const [workspace] = await db.select({id:workspaces.id}).from(workspaces).where(eq(workspaces.id,workspaceId)).limit(1);
    if (!workspace) return reply({error:"workspace_unavailable"},403);
    return await startScan({workspaceId,pageId,country},forceRefresh,requestId);
  } catch { return reply({error:"cloud_unavailable"},503); }
}

export { handle as POST, handle as GET, handle as OPTIONS };

