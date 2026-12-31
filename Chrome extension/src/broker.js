import "./background.js";
import { appOrigin, sessionKey } from "./app-origin";

const api = appOrigin + "/api/extension/";
const storage = chrome.storage.local;
const ready = storage.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
let generation = 0;
const locked = { error: "locked" };

async function lock() {
  generation++;
  await storage.remove(sessionKey);
  return locked;
}

async function request(path, { password, token, payload, requestId, exportRequest } = {}) {
  const headers = { "X-Extension-Id": chrome.runtime.id };
  if (token) headers.Authorization = "Bearer " + token;
  if (password || payload) headers["Content-Type"] = "application/json";
  if (requestId) headers["Idempotency-Key"] = requestId;
  const response = await fetch(api + path, {
    method: password || payload ? "POST" : "GET", headers, credentials: "omit",
    cache: "no-store", redirect: "error", signal: AbortSignal.timeout(28000),
    body: password ? JSON.stringify({ password }) : JSON.stringify(payload),
  });
  if (response.status === 429) return { error: "rate_limited", retry: Number(response.headers.get("Retry-After")) || 60 };
  if (response.status === 401) return { error: token ? "locked" : "invalid_password" };
  if (response.status === 403) return { error: token ? "workspace_denied" : "admin_required" };
  if (response.status === 404 && exportRequest) return {error:"export_unavailable"};
  if (response.status === 410) return {error:"expired"};
  if (response.status === 409) {
    const body = await response.json().catch(()=>({}));
    return {error:["brand_scan_in_progress","brand_already_registered"].includes(body.error) ? body.error : "conflict"};
  }
  if (!response.ok) return { error: "unavailable" };
  return response.json();
}

async function handle(message) {
  await ready;
  if (message.type === "lock") return lock();
  if (message.type === "login" && typeof message.password === "string" && message.password) {
    const current = ++generation;
    const result = await request("auth", { password: message.password });
    if (generation !== current) return locked;
    if (result.error) return result;
    const expiresAt = Date.parse(result.expiresAt);
    if (!result.token || !(expiresAt > Date.now())) return { error: "unavailable" };
    await storage.set({ [sessionKey]: { token: result.token, expiresAt } });
    return { expiresAt };
  }
  const current = generation;
  const { [sessionKey]: session } = await storage.get(sessionKey);
  if (!session) return locked;
  if (!(session.expiresAt > Date.now())) return lock();
  let path, payload, requestId;
  if (message.type === "workspaces") {
    path = "workspaces";
  } else if (message.type === "status" || message.type === "scan" || message.type === "save-page") {
    const { workspaceId, pageId, country } = message;
    if (!/^\d{1,24}$/.test(pageId) || !/^(ALL|[A-Z]{2})$/.test(country) ||
        !/^[a-f0-9-]{36}$/i.test(workspaceId)) return { error: "invalid_context" };
    const url = "https://www.facebook.com/ads/library/?view_all_page_id=" + pageId + "&country=" + country;
    path = "page-status?" + new URLSearchParams({ workspaceId, pageId, country, url });
    if (message.type === "scan") {
      if (!/^[a-f0-9-]{36}$/.test(message.requestId)) return {error:"invalid_request"};
      path = "scan";
      requestId = message.requestId;
      payload = {workspaceId,pageId,country,url,forceRefresh:message.forceRefresh === true};
    }
    if (message.type === "save-page") {
      if (typeof message.displayName !== "string" || message.displayName.length > 240) return {error:"invalid_context"};
      path = "save-page";
      payload = {workspaceId,pageId,country,displayName:message.displayName};
    }
  } else if (["poll","cancel","ads","download","products","enroll","export"].includes(message.type)) {
    const {scanId,workspaceId,cursor} = message;
    if (![scanId,workspaceId].every(id=>/^[a-f0-9-]{36}$/.test(id))) return {error:"invalid_context"};
    const params = new URLSearchParams({workspaceId});
    if (message.type === "ads") params.set("cursor",String(cursor ?? 0));
    if (message.type === "export") {
      if (!Array.isArray(message.adIds) || !message.adIds.length || message.adIds.length > 12 ||
          message.adIds.some(id=>typeof id !== "string" || !/^\d{1,24}$/.test(id))) return {error:"invalid_request"};
      for (const id of message.adIds) params.append("adId",id);
      if (message.text === true) params.set("text","true");
    }
    if (message.type === "cancel" || message.type === "enroll") payload = {};
    if (message.type === "enroll") {
      requestId = scanId;
      if (typeof message.daily !== "boolean") return {error:"invalid_request"};
      params.set("daily",String(message.daily));
    }
    let action = message.type;
    if (action === "download") {
      if (!/^\d{1,24}$/.test(message.adArchiveId) || !Number.isInteger(message.asset) ||
          message.asset < 0 || message.asset > 7) return {error:"invalid_asset"};
      action = "media";
      params.set("adArchiveId",message.adArchiveId);
      params.set("asset",String(message.asset));
    }
    path = "scan/"+scanId+(action === "poll" ? "" : "/"+action)+"?"+params;
  } else return { error: "unknown_command" };
  const result = await request(path, { token: session.token, payload, requestId, exportRequest:message.type === "export" });
  if (generation !== current) return locked;
  if (result.error === "locked" || session.expiresAt <= Date.now()) return lock();
  if (result.error && !result.status) return result;
  if (message.type === "download") {
    let url;
    try { url = new URL(result.url); } catch { return {error:"unavailable"}; }
    if (url?.protocol !== "https:" || url.username || url.password || url.port ||
        !(url.hostname === "fbcdn.net" || url.hostname.endsWith(".fbcdn.net")) ||
        !/^\d{1,24}-[1-8]\.(mp4|jpe?g|png|gif|webp)$/.test(result.filename))
      return {error:"unavailable"};
    const downloadId = await chrome.downloads.download({
      url:url.href, filename:"Meta Brand Result/"+result.filename, conflictAction:"uniquify",
    });
    return {downloadId};
  }
  if (message.type === "workspaces") {
    if (!Array.isArray(result.items)) return { error: "unavailable" };
    return { items: result.items, expiresAt: session.expiresAt };
  }
  return result;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("panel.html")) return false;
  handle(message).then(respond, () => respond({ error: "unavailable" }));
  return true;
});

