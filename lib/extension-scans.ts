import { getRedis } from "./redis";
import { getApifyTokens } from "./apify";
import { extractAdArchiveId, extractMedia, extractPageInfo, parseAdStartDate, extractAdActiveStatus } from "./apify/apify-normalizer";
import { reply } from "./extension-access";
import { isFbCdnUrlExpired, isGenuineVideoUrl } from "./fb-cdn";
import { extensionProductLookupLimit, matchExtensionProducts } from "./extension-products";
import { importExtensionSnapshot, saveExtensionPage, type ImportAd } from "./extension-import";
import { extensionLaunchOrigin } from "./extension-launch-config";
import { extensionScanLimit, extensionScanPageSize as chunk } from "./extension-scan-limits";

export type ScanContext = { workspaceId:string; pageId:string; country:string };
type State = "queued" | "running" | "succeeded" | "failed" | "cancelled";
type PreviewAd = {adArchiveId:string; captionPrefix:string; mediaType:string; thumbnailUrl?:string|null};
type Job = ScanContext & {
  scanId:string; status:State; startedAt:string; secret:string; run?:string;
  phase:"actor" | "ingesting"; tokenIndex?:number; error?:string; cancelRequested?:boolean;
  preview?:PreviewAd[]; datasetOffset?:number;
  captureLimit?:number;
  result?: { totalAds:number; capturedAt:string; expiresAt:string; coverage:"full"|"capped" };
};
const ttl = 86400;
const legacyLimit = 100;
const jobLimit = (job:Job) => job.captureLimit ?? legacyLimit;
const prefix = "ext:v1:";
const key = (id:string) => prefix + "job:" + id;
const importKey = (id:string) => key(id) + ":auto-import";
// Preserve the existing Redis namespace so running scans and cached results survive deployment.
const scope = (c:ScanContext) => prefix + [c.workspaceId,c.pageId,c.country,"active",legacyLimit].join(":");
const active = (job:Job) => job.status === "queued" || job.status === "running";
const summary = (job:Job) => ({
  scanId:job.scanId, status:job.status, phase:job.phase, startedAt:job.startedAt,
  retryAfterMs:4000, error:job.error, result:job.result, cancelRequested:job.cancelRequested,
  preview:job.preview, captureLimit:jobLimit(job),
});
const providerId = /^[a-zA-Z0-9_-]{1,100}$/;

export async function scanPointers(context:ScanContext) {
  const redis = getRedis();
  if (!redis) return { activeScanId:null, cachedScan:null, scansAvailable:false };
  const [activeScanId,cachedScan] = await redis.mget<[string|null,object|null]>(
    scope(context)+":active", scope(context)+":cache"
  );
  return { activeScanId,cachedScan,scansAvailable:!!extensionLaunchOrigin() && !!getApifyTokens()[0] };
}

const maxTokenAttempts = 8;
const launchDeadlineMs = 40_000;
const providerTimeoutMs = 12_000;
const tokenCanFailover = (reason:string) => reason === "rate_limited" ||
  /^provider_rejected_(401|402|403)$/.test(reason);

async function provider(path:string, method = "GET", body?:object, tokenIndex = 0, timeoutMs = providerTimeoutMs) {
  const token = getApifyTokens().slice(0,maxTokenAttempts)[tokenIndex];
  if (!token) throw Error("cloud_unavailable");
  const response = await fetch("https://api.apify.com/v2/"+path, {
    method, body:body ? JSON.stringify(body) : undefined, redirect:"error", cache:"no-store",
    headers:{ Authorization:"Bearer "+token, "Content-Type":"application/json" },
    signal:AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw Error(response.status === 429 ? "rate_limited" :
    response.status >= 400 && response.status < 500 ? `provider_rejected_${response.status}` : "cloud_unavailable");
  if (path.startsWith("datasets/")) {
    const reader = response.body?.getReader();
    if (!reader) throw Error("invalid_dataset");
    const parts: Uint8Array[] = [];
    let bytes = 0;
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8 * 1024 * 1024) {
        await reader.cancel();
        throw Error("dataset_too_large");
      }
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  }
  return response.json();
}

async function launchActor(path:string, body:object, beforeAttempt:(index:number)=>Promise<void>) {
  const attempts = Math.min(getApifyTokens().length,maxTokenAttempts);
  const deadline = Date.now()+launchDeadlineMs;
  let lastError:unknown;
  for (let tokenIndex=0; tokenIndex<attempts; tokenIndex++) {
    let remaining = deadline-Date.now();
    if (remaining <= 0) break;
    await beforeAttempt(tokenIndex);
    remaining = deadline-Date.now();
    if (remaining <= 0) break;
    try {
      const {data} = await provider(path,"POST",body,tokenIndex,Math.min(providerTimeoutMs,remaining));
      return {data,tokenIndex};
    } catch (error) {
      lastError = error;
      const reason = error instanceof Error ? error.message : "";
      if (!tokenCanFailover(reason) || tokenIndex === attempts-1) throw error;
    }
  }
  throw lastError instanceof Error ? lastError : Error("cloud_unavailable");
}

async function finish(job:Job) {
  const redis = getRedis()!;
  // Only the current reservation can publish a result or clear the active pointer.
  const cache = job.result ? JSON.stringify({ scanId:job.scanId, country:job.country, ...job.result }) : "";
  await redis.eval(`
    if redis.call("get", KEYS[1]) ~= ARGV[1] then return 0 end
    redis.call("set", KEYS[2], ARGV[2], "EX", ARGV[4])
    if ARGV[3] ~= "" then redis.call("set", KEYS[3], ARGV[3], "EX", ARGV[4]) end
    redis.call("del", KEYS[1])
    return 1`, [scope(job)+":active",key(job.scanId),scope(job)+":cache"],
    [job.scanId,JSON.stringify(job),cache,ttl]);
}

export async function startScan(c:ScanContext, force:boolean, requestId:string, autoImport?:string) {
  const redis = getRedis();
  const origin = extensionLaunchOrigin();
  if (!origin || !redis || !getApifyTokens()[0]) return reply({error:"cloud_unavailable"},503);
  const actor = (process.env.APIFY_ACTOR_ID || "curious_coder/facebook-ads-library-scraper").replace("/","~");
  if (!/^[a-zA-Z0-9_~-]+$/.test(actor)) return reply({error:"cloud_unavailable"},503);
  const job:Job = { ...c, scanId:crypto.randomUUID(), secret:crypto.randomUUID(),
    status:"queued", phase:"actor", startedAt:new Date().toISOString(), captureLimit:extensionScanLimit };
  const base = scope(c);
  // Reserve, deduplicate simultaneous tabs and record retries in one atomic operation.
  const decision = await redis.eval<string[],string>(`
    local prior = redis.call("get",KEYS[1])
    if prior then
      local saved = cjson.decode(prior)
      if saved.scope ~= ARGV[1] then return "conflict" end
      return saved.id
    end
    local id = redis.call("get",KEYS[2])
    local cache = redis.call("get",KEYS[3])
    if not id and cache and ARGV[2] == "0" then id = cjson.decode(cache).scanId end
    if not id then
      id = ARGV[3]
      redis.call("set",KEYS[2],id,"EX",900)
      redis.call("set",KEYS[4],ARGV[4],"EX",ARGV[5])
    end
    redis.call("set",KEYS[1],cjson.encode({scope=ARGV[1],id=id}),"EX",ARGV[5])
    return id`, [prefix+"request:"+requestId,base+":active",base+":cache",key(job.scanId)],
    [base+":"+force,force?"1":"0",job.scanId,JSON.stringify(job),String(ttl)]);
  if (decision === "conflict") return reply({error:"idempotency_conflict"},409);
  // Keep the import request separate from job state written by launch, poll and webhook handlers.
  if (autoImport) await redis.set(importKey(decision),autoImport,{ex:ttl});
  if (decision !== job.scanId) {
    const prior = await redis.get<Job>(key(decision));
    if (prior && autoImport) await importScheduledSnapshot(prior);
    return prior ? reply({...summary(prior),reused:true},active(prior)?202:200) : reply({error:"expired"},410);
  }
  const hooks = [{ eventTypes:["ACTOR.RUN.SUCCEEDED","ACTOR.RUN.FAILED","ACTOR.RUN.ABORTED","ACTOR.RUN.TIMED_OUT"],
    requestUrl:origin+"/api/webhooks/extension-scan?id="+job.scanId+"&proof="+job.secret }];
  const params = new URLSearchParams({memory:"512",timeout:"120",webhooks:Buffer.from(JSON.stringify(hooks)).toString("base64")});
  const url = "https://www.facebook.com/ads/library/?"+new URLSearchParams({
    view_all_page_id:c.pageId,country:c.country,active_status:"active",ad_type:"all",
  });
  try {
    const {data,tokenIndex} = await launchActor("acts/"+actor+"/runs?"+params,{
      urls:[{url}],limitPerSource:extensionScanLimit,count:extensionScanLimit,scrapeAdDetails:false,
      "scrapePageAds.activeStatus":"active","scrapePageAds.countryCode":c.country,
      "scrapePageAds.sortBy":"most_recent",
    },async tokenIndex=>{
      // Persist the account before launching so an early webhook or timeout can recover it.
      job.tokenIndex = tokenIndex;
      await redis.eval(`if redis.call("get",KEYS[1]) == ARGV[1] then
        local saved = cjson.decode(redis.call("get",KEYS[2]) or "{}")
        if saved.status == "queued" then redis.call("set",KEYS[2],ARGV[2],"EX",ARGV[3]) end
        end`,[base+":active",key(job.scanId)],[job.scanId,JSON.stringify(job),ttl]);
    });
    if (!data?.id || !providerId.test(data.id)) throw Error("unknown_launch");
    job.run = data.id;
    job.tokenIndex = tokenIndex;
    job.status = "running";
    await redis.eval(`if redis.call("get",KEYS[1]) == ARGV[1] then
      local saved = cjson.decode(redis.call("get",KEYS[2]) or "{}")
      if saved.status == "queued" then redis.call("set",KEYS[2],ARGV[2],"EX",ARGV[3]) end end`,
      [base+":active",key(job.scanId)],[job.scanId,JSON.stringify(job),ttl]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    if (reason === "rate_limited" || /^provider_rejected_4\d\d$/.test(reason)) {
      job.error = reason;
      job.status = "failed";
      await finish(job);
    }
    // A timeout might follow a paid launch. Keep the reservation for webhook reconciliation.
  }
  return reply({...summary(job),reused:false},active(job)?202:200);
}

export function normalizeScan(items:unknown[], pageId:string, captured:number) {
  const seen = new Set<string>();
  return items.flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const ad = item as Record<string,any>;
    const info = extractPageInfo(ad);
    const id = extractAdArchiveId(ad);
    if (info.pageId !== pageId || !/^\d{1,24}$/.test(id) || seen.has(id)) return [];
    seen.add(id);
    const start = parseAdStartDate(ad);
    const isActive = extractAdActiveStatus(ad);
    const copies = Number(ad.duplicationCount ?? ad.collatedCount ?? ad.collation_count);
    const text = ad.snapshot?.body?.text ?? ad.body?.text ?? ad.caption ?? ad.adText;
    const media = extractMedia(ad);
    const previewUrl = media.thumbnailUrl ? mediaUrl(media.thumbnailUrl) : null;
    const thumbnailUrl = previewUrl && !isFbCdnUrlExpired(previewUrl.href) &&
      !isGenuineVideoUrl(previewUrl.href) ? previewUrl.href : null;
    const urls = new Set<string>();
    const files = media.mediaUrls.flatMap(raw => {
      const url = mediaUrl(raw);
      if (!url || isFbCdnUrlExpired(url.href)) return [];
      const signature = url.hostname + url.pathname;
      if (urls.has(signature)) return [];
      const extension = /\.(jpe?g|png|webp|gif)$/i.exec(url.pathname)?.[1].toLowerCase();
      const video = isGenuineVideoUrl(url.href);
      if (!video && !extension) return [];
      urls.add(signature);
      return [{ url: url.href, kind: video ? "video" : "image", extension: video ? "mp4" : extension }];
    }).slice(0, 8);
    const cards = ad.snapshot?.cards ?? ad.cards ?? ad.ad_creative_cards;
    return [{adArchiveId:id,pageId,pageName:info.pageName?.slice(0,120) ?? null,
      startDate:start?.toISOString() ?? null, isActive,
      daysRunning:isActive && start && start.getTime() <= captured ? Math.floor((captured-start.getTime())/86400000) : null,
      copiesCount:Number.isSafeInteger(copies) && copies>0 ? copies : null,
      captionPrefix:typeof text === "string" ? text.slice(0,240) : "",
      caption:typeof text === "string" ? text.slice(0,32767) : "",
      thumbnailUrl,
      mediaType:Array.isArray(cards) && cards.length > 1 && files.length > 1 ? "carousel" : media.mediaType,
      ...destination(ad.linkUrl ?? ad.target_url ?? ad.link_url ?? ad.snapshot?.link_url ?? cards?.[0]?.link_url),
      assets:files.map(({kind},index) => ({kind, index})),
      files,
      libraryUrl:"https://www.facebook.com/ads/library/?id="+id}];
  });
}

function mediaUrl(value: string) {
  const url = value.length <= 2048 ? URL.parse(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password && !url.port
    && (url.hostname === "fbcdn.net" || url.hostname.endsWith(".fbcdn.net")) ? url : null;
}

function destination(raw: unknown) {
  const unknown = {destinationKind:"unknown",landingPath:null,landingDomain:null};
  if (typeof raw !== "string" || raw.length > 2048) return unknown;
  let url = URL.parse(raw.trim());
  if (url && ["l.facebook.com","lm.facebook.com","l.instagram.com"].includes(url.hostname)) {
    url = URL.parse(url.searchParams.get("u") || "");
  }
  if (!url || !["http:","https:"].includes(url.protocol) || url.username || url.password) return unknown;
  const host = url.hostname.replace(/^www\./,"");
  if (["m.me","messenger.com"].includes(host) ||
      (["facebook.com","m.facebook.com"].includes(host) && url.pathname.startsWith("/messages/")))
    return {...unknown,destinationKind:"messenger"};
  if (["wa.me","whatsapp.com","instagram.com","facebook.com","fb.me"].some(domain => host === domain || host.endsWith("."+domain)))
    return {...unknown,destinationKind:"other"};
  for (const name of [...url.searchParams.keys()]) {
    if (/^(utm_.+|fbclid|gclid|wbraid|gbraid)$/i.test(name)) url.searchParams.delete(name);
  }
  url.searchParams.sort();
  const path = host + url.pathname.replace(/\/$/,"") + url.search;
  return path.length > 400 ? unknown : {destinationKind:"website",landingPath:path,landingDomain:host};
}

async function readLiveBatch(job:Job, datasetId:string) {
  const limit = jobLimit(job);
  const offset = job.datasetOffset ?? 0;
  if (offset >= limit || !providerId.test(datasetId)) return false;
  const redis = getRedis()!;
  if (!await redis.set(key(job.scanId)+":preview-check","1",{nx:true,ex:8})) return false;
  const size = Math.min(chunk,limit-offset);
  // Count raw rows so empty, duplicate and unrelated ads still advance the dataset cursor.
  const path = "datasets/"+datasetId+"/items?offset="+offset+"&limit="+size;
  const rows = await provider(path,"GET",undefined,job.tokenIndex ?? 0);
  if (!Array.isArray(rows) || !rows.length || rows.length > size) return false;
  const ads = new Map((job.preview ?? []).map(ad=>[ad.adArchiveId,ad]));
  for (const {adArchiveId,captionPrefix,mediaType,thumbnailUrl} of normalizeScan(rows,job.pageId,Date.now())) {
    ads.set(adArchiveId,{adArchiveId,captionPrefix:captionPrefix.slice(0,120),mediaType,thumbnailUrl});
  }
  job.datasetOffset = offset+rows.length;
  job.preview = [...ads.values()];
  return true;
}

async function readCompletedDataset(job:Job, datasetId:string) {
  const limit = jobLimit(job);
  const batchSize = 100;
  async function read(offset:number) {
    // Keep empty items so dataset offsets still correspond to the requested limits.
    const rows:unknown = await provider("datasets/"+datasetId+"/items?skipHidden=true&offset="+offset+
      "&limit="+batchSize,"GET",undefined,job.tokenIndex ?? 0);
    if (!Array.isArray(rows) || rows.length > batchSize) throw Error("invalid_dataset");
    return rows;
  }
  const first = await read(0);
  if (first.length < batchSize || limit <= batchSize) return first;
  const offsets = Array.from({length:Math.ceil(limit/batchSize)-1},(_,i)=>(i+1)*batchSize);
  return [first,...await Promise.all(offsets.map(read))].flat();
}

async function storeSnapshot(id:string, ads:ReturnType<typeof normalizeScan>) {
  const redis = getRedis()!;
  const pageCount = Math.ceil(ads.length/chunk);
  async function writePage(i:number) {
    const start = i*chunk;
    const rows = ads.slice(start,start+chunk);
    const pages = redis.pipeline();
    pages.set(key(id)+":"+start,rows.map(({files: _files,caption: _caption,...ad})=>ad),{ex:ttl+60});
    const media = rows.filter(ad=>ad.files.length).map(ad=>[ad.adArchiveId,ad.files] as const);
    if (media.length) {
      pages.hset(key(id)+":media",Object.fromEntries(media));
      pages.expire(key(id)+":media",ttl+60);
    }
    pages.hset(key(id)+":text",Object.fromEntries(rows.map(ad=>[ad.adArchiveId,{caption:ad.caption}])));
    pages.expire(key(id)+":text",ttl+60);
    await pages.exec();
  }
  for (let i=0;i<pageCount;i+=4) {
    await Promise.all(Array.from({length:Math.min(4,pageCount-i)},(_,j)=>writePage(i+j)));
  }
}

async function snapshotAds(job:Job) {
  const pageKeys = Array.from({length:Math.ceil((job.result?.totalAds ?? 0)/chunk)},(_,i)=>key(job.scanId)+":"+i*chunk);
  const pages = pageKeys.length ? await getRedis()!.mget<(ImportAd[]|null)[]>(...pageKeys) : [];
  if (pages.some(page=>page === null)) throw Error("expired");
  const media = await getRedis()!.hgetall<Record<string,{url:string}[]>>(key(job.scanId)+":media");
  return pages.flatMap(page=>page ?? []).map(ad=>({
    ...ad,mediaUrls:(media?.[ad.adArchiveId] ?? []).map(file=>file.url).filter(url=>!!mediaUrl(url)),
  }));
}

export async function saveExtensionPageWithCachedScan(context:ScanContext,displayName:string) {
  const redis = getRedis();
  if (!redis) return saveExtensionPage(context,displayName);
  const cached = await redis.get<{scanId:string}>(scope(context)+":cache");
  if (cached) {
    const job = await redis.get<Job>(key(cached.scanId));
    if (job?.status === "succeeded" && job.result && Date.parse(job.result.expiresAt) > Date.now() &&
        job.workspaceId === context.workspaceId && job.pageId === context.pageId && job.country === context.country) {
      const records = await snapshotAds(job).catch((error:unknown)=>{
        if (error instanceof Error && error.message === "expired") return null;
        throw error;
      });
      if (records) return importExtensionSnapshot(job,records,undefined,displayName);
    }
  }
  return saveExtensionPage(context,displayName);
}

async function importScheduledSnapshot(job:Job) {
  if (job.status !== "succeeded") return;
  const redis = getRedis()!;
  const pending = importKey(job.scanId);
  const trackedPageId = await redis.get<string>(pending);
  if (!trackedPageId) return;
  await importExtensionSnapshot({...job,autoImport:trackedPageId},await snapshotAds(job));
  await redis.del(pending);
}

export async function inspectScan(id:string, workspace:string, action:string, query:URLSearchParams, proof?:string, callbackRun?:string) {
  const redis = getRedis();
  if (!redis) return reply({error:"cloud_unavailable"},503);
  let job = await redis.get<Job>(key(id));
  if (!job) return reply({error:"expired"},410);
  const callback = action === "callback";
  if (callback ? !proof || job.secret !== proof : job.workspaceId !== workspace)
    return reply({error:"not_found"},404);
  if (action === "enroll") {
    if (job.status !== "succeeded" || !job.result) return reply({error:"not_ready"},409);
    const records = await snapshotAds(job);
    const daily = query.get("daily");
    if (daily !== "true" && daily !== "false") return reply({error:"invalid_request"},400);
    return reply(await importExtensionSnapshot(job,records,daily === "true"));
  }
  if (action === "export") {
    if (!job.result) return reply({error:"not_ready"},409);
    const ids = [...new Set(query.getAll("adId"))];
    if (!ids.length || ids.length > 12 || ids.some(adId=>!/^\d{1,24}$/.test(adId)))
      return reply({error:"invalid_request"},400);
    type File = ReturnType<typeof normalizeScan>[number]["files"][number];
    const [texts,media] = await Promise.all([
      query.get("text") === "true" ? redis.hmget<Record<string,{caption:string}>>(key(id)+":text",...ids) : null,
      redis.hmget<Record<string,File[]>>(key(id)+":media",...ids),
    ]);
    return reply({items:ids.map(adId=>({
      adId, caption:texts?.[adId]?.caption,
      files:(media?.[adId] ?? []).flatMap((file,index)=>
        mediaUrl(file.url) && !isFbCdnUrlExpired(file.url)
          ? [{index,kind:file.kind,url:file.url,filename:adId+"-"+(index+1)+"."+file.extension}] : []),
    }))});
  }
  if (action === "products") {
    if (!job.result) return reply({error:"not_ready"},409);
    const cacheKey = key(id)+":products";
    const cached = await redis.get(cacheKey);
    if (cached) return reply(cached);
    if (!await redis.set(cacheKey+":lock","1",{nx:true,ex:30})) return reply({error:"busy"},503);
    try {
      const pageKeys = Array.from({length:Math.ceil(job.result.totalAds/chunk)},(_,i)=>key(id)+":"+i*chunk);
      const pages = pageKeys.length ? await redis.mget<({landingPath?:string|null}[]|null)[]>(...pageKeys) : [];
      if (pages.some(page=>page === null)) return reply({error:"expired"},410);
      const paths = [...new Set(pages.flatMap(page=>page ?? []).flatMap(ad=>ad.landingPath ? [ad.landingPath] : []))]
        .slice(0,extensionProductLookupLimit);
      const items = await matchExtensionProducts(workspace,paths);
      const result = {items,checkedUrls:paths.length};
      await redis.set(cacheKey,result,{ex:300});
      return reply(result);
    } finally {
      await redis.del(cacheKey+":lock");
    }
  }
  if (action === "ads") {
    if (!job.result) return reply({error:"not_ready"},409);
    const cursor = Number(query.get("cursor") ?? 0);
    if (!Number.isInteger(cursor) || cursor < 0 || cursor >= jobLimit(job) || cursor % chunk || cursor > job.result.totalAds)
      return reply({error:"invalid_cursor"},400);
    const items = job.result.totalAds ? await redis.get(key(id)+":"+cursor) : [];
    return items ? reply({items,nextCursor:cursor+chunk < job.result.totalAds ? cursor+chunk : null}) : reply({error:"expired"},410);
  }
  if (action === "media") {
    if (!job.result) return reply({error:"not_ready"},409);
    const ad = query.get("adArchiveId") || "";
    const index = query.get("asset") || "";
    if (!/^\d{1,24}$/.test(ad) || !/^[0-7]$/.test(index)) return reply({error:"invalid_asset"},400);
    const files = await redis.hget<ReturnType<typeof normalizeScan>[number]["files"]>(key(id)+":media",ad);
    const file = files?.[Number(index)];
    if (!file || !mediaUrl(file.url)) return reply({error:"not_found"},404);
    if (isFbCdnUrlExpired(file.url)) return reply({error:"media_expired"},410);
    return reply({url:file.url,filename:ad+"-"+(Number(index)+1)+"."+file.extension});
  }
  if (!active(job)) {
    await importScheduledSnapshot(job);
    return reply(summary(job));
  }
  if (callback && (!callbackRun || !providerId.test(callbackRun) || (job.run && callbackRun !== job.run)))
    return reply({error:"invalid_run"},400);
  if (!job.run && !callback && Date.now()-Date.parse(job.startedAt) < 180000) return reply(summary(job));
  if (action === "cancel" && job.phase === "ingesting") return reply({error:"already_finishing"},409);
  if (!await redis.set(key(id)+":poll", "busy", {nx:true,ex:65}))
    return callback || action === "cancel" ? reply({error:"busy"},503) : reply(summary(job));
  try {
    // Another poll or webhook may have published while we were waiting for the lease.
    const latest = await redis.get<Job>(key(id));
    if (!latest) return reply({error:"expired"},410);
    if (!active(latest)) {
      await importScheduledSnapshot(latest);
      return reply(summary(latest));
    }
    job = latest;
    if (callback && job.run && callbackRun !== job.run) return reply({error:"invalid_run"},400);
    if (!job.run && callback) job.run = callbackRun;
    if (!job.run || Date.now()-Date.parse(job.startedAt) > 840000) {
      job.status = "failed";
      job.error = job.run ? "timeout" : "launch_unconfirmed";
    } else {
      const abort = action === "cancel" && !job.cancelRequested;
      const {data} = await provider("actor-runs/"+job.run+(abort?"/abort":""),abort?"POST":"GET",undefined,job.tokenIndex ?? 0);
      if (data.id !== job.run) throw Error("invalid_run");
      if (abort) job.cancelRequested = true;
      if (data.status === "SUCCEEDED") {
        if (!data.defaultDatasetId || !providerId.test(data.defaultDatasetId)) throw Error("invalid_dataset");
        job.phase = "ingesting";
        await redis.set(key(id),job,{ex:ttl});
        const items = await readCompletedDataset(job,data.defaultDatasetId);
        const captured = Date.parse(data.finishedAt) || Date.now();
        const ads = normalizeScan(items,job.pageId,captured);
        if (items.length && !ads.length) {
          job.status = "failed"; job.error = "unmatched_results";
        } else {
          await storeSnapshot(id,ads);
          job.status = "succeeded";
          delete job.preview;
          job.result = { totalAds:ads.length, capturedAt:new Date(captured).toISOString(),
            expiresAt:new Date(Date.now()+ttl*1000).toISOString(), coverage:items.length>=jobLimit(job) ? "capped":"full" };
        }
      } else if (data.status === "ABORTED") job.status = "cancelled";
      else if (["FAILED","TIMED-OUT"].includes(data.status)) {
        job.status = "failed"; job.error = data.status === "FAILED" ? "actor_failed" : "timeout";
      } else {
        job.status = "running";
        const updated = action === "status" && data.status === "RUNNING" && data.defaultDatasetId &&
          await readLiveBatch(job,data.defaultDatasetId).catch(()=>false);
        if (updated || abort || callback) await redis.set(key(id),job,{ex:ttl});
      }
    }
    if (!active(job)) await finish(job);
    await importScheduledSnapshot(job);
    return reply(summary(job));
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "dataset_too_large") throw error;
    job.status = "failed";
    job.error = error.message;
    await finish(job);
    return reply(summary(job));
  } finally {
    await redis.del(key(id)+":poll");
  }
}

