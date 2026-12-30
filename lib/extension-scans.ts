import { getRedis } from "./redis";
import { getApifyTokens } from "./apify";
import { extractAdArchiveId, extractMedia, extractPageInfo, parseAdStartDate, extractAdActiveStatus } from "./apify/apify-normalizer";
import { reply } from "./extension-access";
import { isFbCdnUrlExpired, isGenuineVideoUrl } from "./fb-cdn";
import { matchExtensionProducts } from "./extension-products";

export type ScanContext = { workspaceId:string; pageId:string; country:string };
type State = "queued" | "running" | "succeeded" | "failed" | "cancelled";
type PreviewAd = {adArchiveId:string; captionPrefix:string; mediaType:string; thumbnailUrl?:string|null};
type Job = ScanContext & {
  scanId:string; status:State; startedAt:string; secret:string; run?:string;
  phase:"actor" | "ingesting"; tokenIndex?:number; error?:string; cancelRequested?:boolean;
  preview?:PreviewAd[]; datasetOffset?:number;
  result?: { totalAds:number; capturedAt:string; expiresAt:string; coverage:"full"|"capped" };
};
const ttl = 86400;
const limit = 100;
const chunk = 25;
const prefix = "ext:v1:";
const key = (id:string) => prefix + "job:" + id;
const scope = (c:ScanContext) => prefix + [c.workspaceId,c.pageId,c.country,"active",limit].join(":");
const active = (job:Job) => job.status === "queued" || job.status === "running";
const summary = (job:Job) => ({
  scanId:job.scanId, status:job.status, phase:job.phase, startedAt:job.startedAt,
  retryAfterMs:4000, error:job.error, result:job.result, cancelRequested:job.cancelRequested,
  preview:job.preview, captureLimit:limit,
});
const providerId = /^[a-zA-Z0-9_-]{1,100}$/;

export async function scanPointers(context:ScanContext) {
  const redis = getRedis();
  if (!redis) return { activeScanId:null, cachedScan:null, scansAvailable:false };
  const [activeScanId,cachedScan] = await redis.mget<[string|null,object|null]>(
    scope(context)+":active", scope(context)+":cache"
  );
  return { activeScanId,cachedScan,scansAvailable:!!getApifyTokens()[0] };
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

async function launchActor(path:string, body:object) {
  const attempts = Math.min(getApifyTokens().length,maxTokenAttempts);
  const deadline = Date.now()+launchDeadlineMs;
  let lastError:unknown;
  for (let tokenIndex=0; tokenIndex<attempts; tokenIndex++) {
    const remaining = deadline-Date.now();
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

export async function startScan(c:ScanContext, force:boolean, requestId:string) {
  const redis = getRedis();
  if (!redis || !getApifyTokens()[0]) return reply({error:"cloud_unavailable"},503);
  const actor = (process.env.APIFY_ACTOR_ID || "curious_coder/facebook-ads-library-scraper").replace("/","~");
  if (!/^[a-zA-Z0-9_~-]+$/.test(actor)) return reply({error:"cloud_unavailable"},503);
  const job:Job = { ...c, scanId:crypto.randomUUID(), secret:crypto.randomUUID(),
    status:"queued", phase:"actor", startedAt:new Date().toISOString() };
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
  if (decision !== job.scanId) {
    const prior = await redis.get<Job>(key(decision));
    return prior ? reply({...summary(prior),reused:true},active(prior)?202:200) : reply({error:"expired"},410);
  }
  const origin = "https://metalibrarydb.vercel.app";
  const hooks = [{ eventTypes:["ACTOR.RUN.SUCCEEDED","ACTOR.RUN.FAILED","ACTOR.RUN.ABORTED","ACTOR.RUN.TIMED_OUT"],
    requestUrl:origin+"/api/webhooks/extension-scan?id="+job.scanId+"&proof="+job.secret }];
  const params = new URLSearchParams({memory:"512",timeout:"120",webhooks:Buffer.from(JSON.stringify(hooks)).toString("base64")});
  const url = "https://www.facebook.com/ads/library/?"+new URLSearchParams({
    view_all_page_id:c.pageId,country:c.country,active_status:"active",ad_type:"all",
  });
  try {
    const {data,tokenIndex} = await launchActor("acts/"+actor+"/runs?"+params,{
      urls:[{url}],limitPerSource:limit,count:limit,scrapeAdDetails:false,
      "scrapePageAds.activeStatus":"active","scrapePageAds.countryCode":c.country,
      "scrapePageAds.sortBy":"most_recent",
    });
    if (!data?.id || !providerId.test(data.id)) throw Error("unknown_launch");
    job.run = data.id;
    job.tokenIndex = tokenIndex;
    job.status = "running";
    await redis.eval(`if redis.call("get",KEYS[1]) == ARGV[1] then
      redis.call("set",KEYS[2],ARGV[2],"EX",ARGV[3]) end`,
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

export async function inspectScan(id:string, workspace:string, action:string, query:URLSearchParams, proof?:string, callbackRun?:string) {
  const redis = getRedis();
  if (!redis) return reply({error:"cloud_unavailable"},503);
  let job = await redis.get<Job>(key(id));
  if (!job) return reply({error:"expired"},410);
  const callback = action === "callback";
  if (callback ? !proof || job.secret !== proof : job.workspaceId !== workspace)
    return reply({error:"not_found"},404);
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
      const paths = [...new Set(pages.flatMap(page=>page ?? []).flatMap(ad=>ad.landingPath ? [ad.landingPath] : []))];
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
    if (!Number.isInteger(cursor) || cursor < 0 || cursor >= limit || cursor % chunk || cursor > job.result.totalAds)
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
  if (!active(job)) return reply(summary(job));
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
    if (!active(latest)) return reply(summary(latest));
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
        const items = await provider("datasets/"+data.defaultDatasetId+"/items?clean=true&limit="+limit,"GET",undefined,job.tokenIndex ?? 0);
        if (!Array.isArray(items) || items.length > limit) throw Error("invalid_dataset");
        const captured = Date.parse(data.finishedAt) || Date.now();
        const ads = normalizeScan(items,job.pageId,captured);
        if (items.length && !ads.length) {
          job.status = "failed"; job.error = "unmatched_results";
        } else {
          const pages = redis.pipeline();
          const metadata = ads.map(({files: _files, ...ad})=>ad);
          for (let i=0;i<metadata.length;i+=chunk) pages.set(key(id)+":"+i,metadata.slice(i,i+chunk),{ex:ttl+60});
          const media = ads.filter(ad=>ad.files.length).map(ad=>[ad.adArchiveId,ad.files] as const);
          if (media.length) {
            pages.hset(key(id)+":media",Object.fromEntries(media));
            pages.expire(key(id)+":media",ttl+60);
          }
          if (ads.length) await pages.exec();
          job.status = "succeeded";
          delete job.preview;
          job.result = { totalAds:ads.length, capturedAt:new Date(captured).toISOString(),
            expiresAt:new Date(Date.now()+ttl*1000).toISOString(), coverage:items.length>=limit ? "capped":"full" };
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

