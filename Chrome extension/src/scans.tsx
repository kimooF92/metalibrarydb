import { useEffect, useId, useRef, useState } from "react";
import { MagnifyingGlassIcon } from "@phosphor-icons/react";
import { Research, type Ad as ResearchAd } from "./research";
import { CreativeThumbnail } from "./creative-card";
import { Enrollment } from "./enrollment";
import { extensionScanLimit, extensionScanPageSize } from "../../lib/extension-scan-limits";

type Snapshot = { totalAds:number; capturedAt:string; coverage:"full"|"capped" };
export type Pointers = { activeScanId?:string; cachedScan?:Snapshot & {scanId:string}; scansAvailable?:boolean };
type Job = {scanId:string; status:string; startedAt:string; phase?:string; result?:Snapshot;
  preview?:Pick<ResearchAd,"adArchiveId"|"captionPrefix"|"mediaType"|"thumbnailUrl">[]; captureLimit?:number;
  cancelRequested?:boolean; error?:string; items?:ResearchAd[]; nextCursor?:number|null; retry?:number};
type Props = Pointers & {
  workspaceId:string;pageId:string;country:string;tabId?:number;onLock:()=>void;
  onPageName:(name:string)=>void;onImported:(id:string)=>void;
};
declare const chrome: {runtime:{sendMessage(message:object):Promise<Job>}};

function formatAge(iso: string) {
  const mins = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.floor(mins / 60)}h ago`;
  return new Date(iso).toLocaleDateString();
}

export function Scans({workspaceId,pageId,country,tabId,onLock,activeScanId,cachedScan,scansAvailable,onPageName,onImported}:Props) {
  const [job,setJob] = useState<Job>();
  const [busy,setBusy] = useState(!!activeScanId);
  const [issue,setIssue] = useState("");
  const [snapshot,setSnapshot] = useState<{ads:ResearchAd[];meta:Snapshot;scanId:string;captureLimit:number}>();
  const [elapsed,setElapsed] = useState(0);
  const current = useRef(0);
  const request = useRef<string | null>(null);
  const timer = useRef<number>(0);
  const inFlight = useRef(false);
  const lastScan = useRef(activeScanId);
  const running = job?.status === "running" || job?.status === "queued";

  async function run(type:"scan"|"poll"|"cancel", scanId?:string, failures=0) {
    if (inFlight.current) return;
    inFlight.current = true;
    clearTimeout(timer.current);
    const ticket = ++current.current;
    setBusy(true);
    setIssue("");
    if (type === "scan") request.current ??= crypto.randomUUID();
    const send = async (message:object) => {
      const response = await chrome.runtime.sendMessage({workspaceId,...message});
      if (ticket !== current.current) throw Error("stale");
      if (response.error === "locked") { onLock(); throw Error("locked"); }
      if (response.error && !response.status) {
        if (response.error === "rate_limited") throw Error("retry:"+Math.max(1,response.retry || 60));
        throw Error(response.error);
      }
      return response;
    };
    try {
      const state = await send({type,pageId,country,scanId,requestId:request.current,
        forceRefresh:!!(cachedScan || snapshot)});
      request.current = null;
      lastScan.current = state.scanId;
      setJob(state);
      if (state.status === "running" || state.status === "queued") {
        timer.current = window.setTimeout(()=>void run("poll",state.scanId),4000+Math.random()*500);
      } else if (state.status === "succeeded" && state.result) {
        const records = new Map<string,ResearchAd>();
        let cursor:number|null = 0;
        const pages = Math.max(1,Math.ceil(Math.min(extensionScanLimit,state.result.totalAds)/extensionScanPageSize));
        for (let i=0; i<pages && cursor !== null; i++) {
          const page: Job = await send({type:"ads",scanId:state.scanId,cursor});
          for (const ad of page.items ?? []) records.set(ad.adArchiveId,ad);
          cursor = page.nextCursor ?? null;
        }
        if (cursor !== null || records.size !== state.result.totalAds) throw Error("incomplete");
        const ads = [...records.values()];
        const name = ads.find(ad=>ad.pageName)?.pageName;
        if (name) onPageName(name);
        setSnapshot({ads,meta:state.result,scanId:state.scanId,
          captureLimit:state.captureLimit ?? extensionScanLimit});
      }
    } catch (err) {
      if (ticket !== current.current) return;
      const code = err instanceof Error ? err.message : "";
      if (code === "expired") {
        lastScan.current = undefined;
        setJob(undefined);
        setIssue("This snapshot expired. Start a fresh scan.");
      } else if (code.startsWith("retry:")) {
        setIssue("Rate limit reached. Retry after "+code.slice(6)+" seconds.");
      } else if (type === "poll" && failures < 3) {
        setIssue("Reconnecting to the scan…");
        timer.current = window.setTimeout(()=>void run("poll",scanId,failures+1),Math.min(15000,3000*2**failures));
      } else setIssue(
        type === "cancel" ? "Cancellation unconfirmed. Check the run again." :
        "Cloud connection interrupted. Retry to check progress.");
    } finally {
      if (ticket === current.current) { inFlight.current = false; setBusy(false); }
    }
  }
  useEffect(()=>{
    if (activeScanId) void run("poll",activeScanId);
    return ()=>{ current.current++; clearTimeout(timer.current); inFlight.current=false; };
  },[activeScanId]);
  useEffect(()=>{
    if (!running || !job) return;
    const tick = ()=>setElapsed(Math.max(0,Math.floor((Date.now()-Date.parse(job.startedAt))/1000)));
    tick();
    const id = window.setInterval(tick,1000);
    return ()=>clearInterval(id);
  },[running,job?.startedAt]);

  const cached = cachedScan && !snapshot && !running && !issue;
  const cachedNoteId = useId();
  const freshNoteId = useId();
  const preview = job?.preview ?? [];
  const cap = job?.captureLimit ?? extensionScanLimit;
  const scanLabel = busy ? "Connecting…" : request.current ? "Retry scan request" :
    cachedScan || snapshot ? "Scan for new ads" : "Find ads";
  return <>
    <section className="cloud">
      <h2>Ad Library · {country} · Active ads</h2>
      {running ? <>
        <p role="status">{job.cancelRequested ? "Cancelling" : job.status === "queued"
          ? elapsed >= 20 ? "Starting your scan" : "Waiting to start" :
          job.phase === "ingesting" ? "Processing results" : "Finding ads"} · {elapsed}s</p>
        <progress aria-label="Ads captured toward the scan limit" max={cap}
          value={preview.length || undefined} style={{width:"100%"}}/>
        <small role="status">{preview.length} ads captured · {cap} ad limit</small>
        {!job.cancelRequested && job.status !== "queued" && job.phase !== "ingesting" &&
          <button disabled={busy} onClick={()=>void run("cancel",job.scanId)}>Cancel scan for this workspace</button>}
      </> : <>
        {job?.status === "cancelled" && <p role="status">Scan cancelled.</p>}
        {job?.status === "failed" && <p role="alert">{job.error === "launch_unconfirmed"
          ? "We couldn't confirm that the scan started. Please check back before starting another scan."
          : providerFailure(job.error) ?? "Scan failed · " + job.error?.replaceAll("_"," ")}</p>}
        <div className="scan-actions">
          {cached && <div className="scan-action">
            <button className="primary wide" disabled={busy} aria-describedby={cachedNoteId} onClick={()=>{
              lastScan.current=cachedScan.scanId; void run("poll",cachedScan.scanId);
            }}>Load cached scan · {cachedScan.totalAds} ads</button>
            <small id={cachedNoteId}>Captured {formatAge(cachedScan.capturedAt)} · Free</small>
          </div>}
          <div className="scan-action">
            <small id={freshNoteId}>{scansAvailable === false ? "Cloud scanning is unavailable." :
              <><strong>Uses credits</strong> · Up to {cap} ads</>}</small>
            <button disabled={busy || scansAvailable === false} className={cached ? "link wide" : "primary wide"}
              aria-describedby={freshNoteId} onClick={()=>void run("scan")}>
              <MagnifyingGlassIcon aria-hidden="true"/> {scanLabel}
            </button>
          </div>
        </div>
      </>}
      {issue && <p role="alert">{issue}</p>}
      {issue && lastScan.current && !request.current &&
        <button disabled={busy} onClick={()=>void run("poll",lastScan.current)}>Reconnect</button>}
      {snapshot && (running || issue || job?.status==="failed") && <small>Showing previous results</small>}
    </section>
    {preview.length > 0 && job?.status !== "succeeded" && <section className="cloud">
      <h2>{running ? "Ads captured so far" : "Partial scan results"}</h2>
      <ul className="scan-preview">{preview.map(ad=><li key={ad.adArchiveId}><article className="creative-row">
        <CreativeThumbnail src={ad.thumbnailUrl} format={ad.mediaType}/>
        <div className="copy">
          <b className="research-caption" dir="auto">{ad.captionPrefix || "No ad text"}</b>
          <div className="creative-tags">{ad.mediaType !== "unknown" && <span>{ad.mediaType}</span>}</div>
          <a href={"https://www.facebook.com/ads/library/?id="+ad.adArchiveId} target="_blank" rel="noreferrer">Open ad ↗</a>
        </div>
      </article></li>)}</ul>
    </section>}
    {snapshot && <>
      <Research key={snapshot.scanId} ads={snapshot.ads} coverage={snapshot.meta.coverage} captureLimit={snapshot.captureLimit}
        capturedAt={snapshot.meta.capturedAt} scope={{workspaceId,pageId,country,tabId,scanId:snapshot.scanId}} onLock={onLock}/>
      <Enrollment key={"enroll-"+snapshot.scanId} workspaceId={workspaceId} scanId={snapshot.scanId}
        captureLimit={snapshot.captureLimit} onLock={onLock} onImported={onImported}/>
    </>}
  </>;
}

function providerFailure(error?:string) {
  const status = /^provider_rejected_(4\d\d)$/.exec(error ?? "")?.[1];
  if (!status) return null;
  if (status === "402") return "Apify reached an account limit (402). Check the account’s usage and billing.";
  if (status === "401") return "Apify rejected the API token (401). Check the server’s token settings.";
  if (status === "403") return "Apify denied the scan request (403). Check the token’s access to the actor.";
  if (status === "404") return "Apify could not find the actor (404). Check the configured actor ID.";
  if (status === "400" || status === "422") return `Apify rejected the scan request (${status}). Check the actor’s input settings.`;
  return `Apify could not start this scan (${status}).`;
}

