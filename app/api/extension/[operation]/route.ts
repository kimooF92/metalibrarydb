import { and, asc, desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { appSettings, trackedPages, workspaces } from "@/db/schema";
import { checkExtension, reply } from "@/lib/extension-access";
import { saveExtensionPageWithCachedScan, scanPointers } from "@/lib/extension-scans";
import {
  checkLoginRateLimit, createSessionToken, recordFailedLogin,
  resetLoginRateLimit, timingSafeEqual,
} from "@/lib/auth";
import { verifyPassword } from "@/lib/crypto-password";
import { checkRateLimit, getClientIp, loginRateLimiter, resetRateLimit, scanRateLimiter } from "@/lib/ratelimit";

export async function OPTIONS(request: Request) {
  return (await checkExtension(request)) ?? reply({ error: "invalid_preflight" }, 403);
}

export async function POST(request: Request) {
  try {
    const denied = await checkExtension(request);
    if (denied) return denied;
    const ip = getClientIp(request);
    if (new URL(request.url).pathname === "/api/extension/save-page") {
      const rate = await checkRateLimit(scanRateLimiter,"extension-save-page:"+ip);
      if (!rate.success) return reply({error:"rate_limited"},429,rate.retryAfterSeconds);
      if (!request.headers.get("content-type")?.startsWith("application/json"))
        return reply({error:"expected_json"},415);
      const body = await request.json().catch(()=>null);
      const {workspaceId,pageId,country,displayName} = body ?? {};
      if (typeof workspaceId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(workspaceId) ||
          typeof pageId !== "string" || !/^\d{1,24}$/.test(pageId) ||
          typeof country !== "string" || !/^(ALL|[A-Z]{2})$/.test(country) ||
          typeof displayName !== "string" || displayName.length > 240)
        return reply({error:"invalid_context"},400);
      try {
        const saved = await saveExtensionPageWithCachedScan({workspaceId,pageId,country},displayName);
        return reply(saved,saved.created ? 201 : 200);
      } catch (error) {
        const code = error instanceof Error ? error.message : "";
        if (code === "brand_already_registered" || code === "brand_scan_in_progress") return reply({error:code},409);
        if (code === "workspace_unavailable") return reply({error:code},403);
        return reply({error:"save_unavailable"},503);
      }
    }
    const rate = await checkRateLimit(loginRateLimiter, ip);
    const local = checkLoginRateLimit(ip);
    if (!rate.success || !local.allowed)
      return reply({ error: "rate_limited" }, 429, Math.max(rate.retryAfterSeconds, local.waitSeconds ?? 1));

    if (!request.headers.get("content-type")?.startsWith("application/json"))
      return reply({ error: "expected_json" }, 415);
    const password = (await request.json().catch(() => null))?.password;
    if (typeof password !== "string" || !password || password.length > 1024)
      return reply({ error: "invalid_password" }, 400);
    // An unavailable settings store must never reactivate a superseded password.
    const [settings] = await db.select({
      hash: appSettings.appPasswordHash, salt: appSettings.appPasswordSalt,
    }).from(appSettings).where(eq(appSettings.id, "default")).limit(1);
    const admin = settings?.hash
      ? !!settings.salt && verifyPassword(password, settings.hash, settings.salt)
      : !!process.env.APP_PASSWORD?.trim() && timingSafeEqual(password, process.env.APP_PASSWORD);
    if (!admin) {
      const { blockedSeconds } = recordFailedLogin(ip);
      if (blockedSeconds) return reply({ error: "rate_limited" }, 429, blockedSeconds);
      return process.env.STAFF_PASSWORD && timingSafeEqual(password, process.env.STAFF_PASSWORD)
        ? reply({ error: "admin_required" }, 403)
        : reply({ error: "invalid_password" }, 401);
    }
    resetLoginRateLimit(ip);
    await resetRateLimit(loginRateLimiter, ip);
    const duration = 86400;
    const expiresAt = new Date((Math.floor(Date.now() / 1000) + duration) * 1000).toISOString();
    const token = await createSessionToken(duration, "admin", "extension");
    return reply({ success: true, token, expiresAt });
  } catch {
    return reply({ error: "auth_unavailable" }, 503);
  }
}

export async function GET(request: Request) {
  try {
    const denied = await checkExtension(request);
    if (denied) return denied;
    const { pathname, searchParams } = new URL(request.url);
    if (pathname === "/api/extension/workspaces") {
      const items = await db.select({ id: workspaces.id, name: workspaces.name })
        .from(workspaces).orderBy(desc(workspaces.isDefault), asc(workspaces.name));
      return reply({ items });
    }
    const workspaceId = searchParams.get("workspaceId") || "";
    const pageId = searchParams.get("pageId") || "";
    const country = searchParams.get("country") || "";
    const url = URL.parse(searchParams.get("url") || "");
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(workspaceId)
        || !/^\d{1,24}$/.test(pageId) || !/^(?:ALL|[A-Z]{2})$/.test(country)
        || url?.origin !== "https://www.facebook.com" || !/^\/ads\/library\/?$/.test(url.pathname)
        || url.username || url.password || url.searchParams.getAll("view_all_page_id").length !== 1
        || url.searchParams.get("view_all_page_id") !== pageId || url.searchParams.get("country") !== country)
      return reply({ error: "invalid_context" }, 400);

    const [record] = await db.select({
      id: trackedPages.id, displayName: trackedPages.displayName, status: trackedPages.status,
      lastSuccessAt: trackedPages.lastSuccessAt, currentResults: trackedPages.currentResults,
      lastCreativeScan: trackedPages.lastCreativeScan,
    }).from(workspaces).leftJoin(trackedPages, and(
      eq(trackedPages.workspaceId, workspaces.id), eq(trackedPages.pageId, pageId)
    )).where(eq(workspaces.id, workspaceId)).orderBy(desc(trackedPages.updatedAt)).limit(1);
    if (!record) return reply({ error: "workspace_unavailable" }, 403);
    const page = record.id ? { ...record, pageId, workspaceId, dashboardPath: "/spy/brand/" + pageId } : null;
    const pointers = await scanPointers({workspaceId,pageId,country}).catch(() =>
      ({activeScanId:null,cachedScan:null,scansAvailable:false}));
    return reply({ tracked: !!page, page, ...pointers });
  } catch {
    return reply({ error: "status_unavailable" }, 503);
  }
}
