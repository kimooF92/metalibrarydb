import { useEffect, useRef, useState } from "react";
import { appOrigin } from "./app-origin";

declare const chrome: {runtime:{sendMessage(message:object):Promise<{
  trackedPageId?:string;importedAds?:number;error?:string;dashboardPath?:string;
}>}};

export function Enrollment({workspaceId,scanId,captureLimit,onLock,onImported}:{
  workspaceId:string;scanId:string;captureLimit:number;onLock:()=>void;onImported:(id:string)=>void;
}) {
  const [daily,setDaily] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [saved,setSaved] = useState<{id:string;count:number}>();
  const current = useRef(0);
  useEffect(()=>()=>{current.current++;},[]);
  async function enroll() {
    if (busy) return;
    const ticket = ++current.current;
    setBusy(true);
    setError("");
    try {
      const result = await chrome.runtime.sendMessage({type:"enroll",workspaceId,scanId,daily});
      if (ticket !== current.current) return;
      if (result.error === "locked") return onLock();
      if (!result.trackedPageId) throw Error(result.error);
      setSaved({id:result.trackedPageId,count:result.importedAds ?? 0});
      onImported(result.trackedPageId);
    } catch (failure) {
      if (ticket !== current.current) return;
      const reason = failure instanceof Error ? failure.message : "";
      setError(reason === "brand_scan_in_progress" ? "Another brand scan is running. Wait for it to finish, then retry." :
        reason === "brand_already_registered" ? "This brand URL is registered elsewhere. Check the selected workspace." :
        reason === "expired" ? "This snapshot expired. Run a fresh scan before importing." :
        "Could not save this scan. Check your connection and retry.");
    } finally {
      if (ticket === current.current) setBusy(false);
    }
  }
  return <section>
    <h2>Import scan</h2>
    {saved ? <>
      <p role="status">{saved.count} captured ads imported.</p>
      <a href={appOrigin+"/spy?trackedPageId="+encodeURIComponent(saved.id)}
        target="_blank" rel="noreferrer">View brand in dashboard ↗</a>
    </> : <>
      <p>Add this scan’s captured ads to the brand in your workspace.</p>
      <small>Captions contain up to 240 characters. Country and {captureLimit}-ad coverage limits apply.</small>
      <label><input type="checkbox" checked={daily} disabled={busy}
        onChange={event=>setDaily(event.target.checked)}/>Enable daily cloud scans</label>
      <small>Daily scans use Apify credits. The scheduler starts at most two brands per day across the app.</small>
      <button className="primary wide" disabled={busy} onClick={()=>void enroll()}>
        {busy ? "Importing…" : "Import captured ads"}
      </button>
    </>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
