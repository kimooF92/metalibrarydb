import { NextResponse } from "next/server";
import { verifySessionToken } from "./auth";

// The public key in the connected build fixes the unpacked Chrome ID.
export const extensionId = "gmbadgakhnogfmibagglomgpeenhdhkf";
const origin = "chrome-extension://" + extensionId;
const methods: Record<string, string> = {
  "/api/extension/auth": "POST",
  "/api/extension/workspaces": "GET",
  "/api/extension/page-status": "GET",
  "/api/extension/save-page": "POST",
  "/api/extension/scan": "POST",
};

export const extensionHeaders = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Extension-Id, Idempotency-Key",
  "Access-Control-Expose-Headers": "Retry-After",
  "Cache-Control": "private, no-store",
  Vary: "Origin",
};

export function reply(body: object, status = 200, retry?: number) {
  const response = NextResponse.json(body, { status, headers: extensionHeaders });
  if (retry) response.headers.set("Retry-After", String(retry));
  return response;
}

export async function checkExtension(request: Request) {
  const path = new URL(request.url).pathname;
  const scan = /^\/api\/extension\/scan\/[a-f0-9-]{36}(?:\/(ads|cancel|media|products|enroll|export))?$/.exec(path);
  const method = scan ? (["cancel","enroll"].includes(scan[1]) ? "POST" : "GET") : methods[path];
  const supplied = request.headers.get("origin");
  if (!method) return reply({ error: "not_found" }, 404);
  if (supplied !== null && supplied !== origin) return reply({ error: "origin_denied" }, 403);
  if (request.method === "OPTIONS") {
    if (supplied !== origin || request.headers.get("access-control-request-method") !== method)
      return reply({ error: "invalid_preflight" }, 403);
    return new NextResponse(null, { status: 204, headers: extensionHeaders });
  }
  if (request.method !== method) return reply({ error: "method" }, 405);
  // Privileged extension GETs may omit Origin. The ID is routing metadata, never authentication.
  if (request.headers.get("x-extension-id") !== extensionId || (method === "POST" && supplied !== origin))
    return reply({ error: "origin_denied" }, 403);
  if (path === "/api/extension/auth") return null;
  const token = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(request.headers.get("authorization") || "")?.[1];
  const session = await verifySessionToken(token, "extension");
  if (!session || !Number.isFinite(session.exp) || session.exp <= Date.now() / 1000)
    return reply({ error: "unauthorized" }, 401);
  return session.role === "admin" ? null : reply({ error: "admin_required" }, 403);
}
