import {useEffect,useRef,useState} from "react";
import {boundedMedia,folderKey,safeFolder,safeMedia,workbook,zip,type CreativeFile} from "./export-files";
import {classify,type Ad} from "./ad-data";

export type ExportAd = {ad:Ad;scanId:string;capturedAt:string};
type Details = {adId:string;caption?:string;files:CreativeFile[]};
type Task = {row:ExportAd;index:number};
type Delta = {id:number;state?:{current:string}};
declare const chrome:{
  runtime:{sendMessage(message:object):Promise<{error?:string;items?:Details[]}>};
  downloads:{
    download(options:{url:string;filename:string;saveAs?:boolean;conflictAction:"uniquify"}):Promise<number>;
    search(query:{id:number}):Promise<{state:string}[]>;
    onChanged:{addListener(fn:(delta:Delta)=>void):void;removeListener(fn:(delta:Delta)=>void):void};
  };
};

const destination = "Meta Brand Result/";
const zipLimit = 100 * 1024 * 1024;

async function details(rows:ExportAd[],workspaceId:string,text:boolean,signal:AbortSignal,onLock:()=>void) {
  const groups = new Map<string,string[]>();
  for (const {ad,scanId} of rows) {
    if (!groups.has(scanId)) groups.set(scanId,[]);
    groups.get(scanId)!.push(ad.adArchiveId);
  }
  const result = new Map<string,Details>();
  const expired = new Set<string>();
  for (const [scanId,ids] of groups) {
    for (let i=0;i<ids.length;i+=12) {
      signal.throwIfAborted();
      const reply = await chrome.runtime.sendMessage({type:"export",workspaceId,scanId,adIds:ids.slice(i,i+12),text});
      signal.throwIfAborted();
      if (reply.error === "locked") { onLock(); throw Error("Session expired"); }
      if (reply.error === "expired") { expired.add(scanId); break; }
      if (reply.error === "export_unavailable") return null;
      // Older backends return a scan summary for unknown scan actions.
      if (!reply.error && !Array.isArray(reply.items)) return null;
      for (const item of reply.items ?? []) result.set(scanId+":"+item.adId,item);
    }
  }
  return {expired,result};
}

function watchDownload(id:number,signal:AbortSignal) {
  return new Promise<boolean>(resolve=>{
    function finish(ok:boolean) {
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(changed);
      signal.removeEventListener("abort",abort);
      resolve(ok);
    }
    function abort() { finish(false); }
    function inspect(state?:string) {
      if (state === "complete" || state === "interrupted") finish(state === "complete");
    }
    function changed(delta:Delta) { if (delta.id === id) inspect(delta.state?.current); }
    const timer = setTimeout(abort,5*60_000);
    chrome.downloads.onChanged.addListener(changed);
    signal.addEventListener("abort",abort,{once:true});
    if (signal.aborted) abort();
    else void chrome.downloads.search({id}).then(items=>inspect(items[0]?.state),abort);
  });
}

async function saveBlob(blob:Blob,filename:string,signal:AbortSignal) {
  const url = URL.createObjectURL(blob);
  try {
    const id = await chrome.downloads.download({url,filename,saveAs:true,conflictAction:"uniquify"});
    return await watchDownload(id,signal);
  } finally { URL.revokeObjectURL(url); }
}

export function BulkExport({rows,workspaceId,onLock,saved=false}:{
  rows:ExportAd[]; workspaceId:string; onLock:()=>void; saved?:boolean;
}) {
  const brand = safeFolder(saved ? "saved" : rows[0]?.ad.pageName ?? "ads");
  const [folder,setFolder] = useState(()=>localStorage.getItem(folderKey(workspaceId)) ?? brand);
  const [status,setStatus] = useState("");
  const [media,setMedia] = useState("");
  const [packageAs,setPackageAs] = useState("files");
  const [report,setReport] = useState("");
  const [progress,setProgress] = useState<{done:number;total:number}>();
  const [retry,setRetry] = useState<{tasks:Task[];folder:string;packed:boolean}>();
  const active = useRef<AbortController|null>(null);
  useEffect(()=>()=>active.current?.abort(),[]);
  const selected = [...new Map(rows.filter(({ad})=>!status || classify(ad) === status ||
    (status === "both" && ["Winners","Scaling"].includes(classify(ad))))
    .map(row=>[row.ad.adArchiveId,row])).values()];
  const tasks = selected.flatMap(row=>(row.ad.assets ?? []).filter(file=>!media || media === file.kind)
    .map(file=>({row,index:file.index})));

  async function run(kind:"excel"|"files"|"zip",selection?:typeof retry) {
    if (active.current) return;
    const controller = new AbortController();
    const {signal} = controller;
    active.current = controller;
    const directory = destination+(selection?.folder ?? safeFolder(folder))+"/";
    const chosen = selection?.tasks ?? tasks;
    const source = kind === "excel" ? selected : [...new Set(chosen.map(task=>task.row))];
    setReport("");
    setRetry(undefined);
    setProgress({done:0,total:kind === "excel" ? selected.length : chosen.length});
    function warn(event:BeforeUnloadEvent) { event.preventDefault(); event.returnValue = ""; }
    if (kind !== "files") window.addEventListener("beforeunload",warn);
    try {
      const exportDetails = await details(source,workspaceId,kind === "excel",signal,onLock);
      if (!exportDetails) {
        setReport("Bulk export is unavailable for this scan. Try individual downloads from the Ads tab.");
        return;
      }
      const {expired,result} = exportDetails;
      const lookup = ({ad,scanId}:ExportAd)=>result.get(scanId+":"+ad.adArchiveId);
      if (kind === "excel") {
        let partial = 0;
        const cells = selected.map(row=>{
          const {ad} = row;
          const detail = lookup(row);
          const files = detail?.files.filter(file=>safeMedia(file,ad.adArchiveId)) ?? [];
          if (detail?.caption === undefined || files.length < (ad.assets?.length ?? 0)) partial++;
          return [ad.adArchiveId,classify(ad) === "Winners" ? "Winner" : classify(ad),ad.daysRunning,ad.copiesCount,
            ad.startDate?.slice(0,10) ?? null,ad.isActive == null ? "" : ad.isActive ? "Yes" : "No",ad.mediaType,
            detail?.caption ?? ad.captionPrefix,ad.landingPath ? "https://"+ad.landingPath : "",
            "https://www.facebook.com/ads/library/?id="+ad.adArchiveId,files.map(file=>file.url).join("\n")];
        });
        const blob = await workbook(cells);
        signal.throwIfAborted();
        const complete = await saveBlob(blob,directory+brand+"_ads.xlsx",signal);
        setReport(complete ? `Exported ${cells.length} ads.`+
          (partial ? ` ${partial} rows have preview text or unavailable media links.` : "") : "Excel download interrupted.");
        return;
      }
      const entries = new Map<string,Uint8Array>();
      const failed:Task[] = [];
      const packed:Task[] = [];
      let remaining = zipLimit;
      let skipped = 0;
      let complete = 0;
      let done = 0;
      async function download(task:Task) {
        const file = lookup(task.row)?.files.find(item=>item.index === task.index);
        try {
          if (!file || !safeMedia(file,task.row.ad.adArchiveId)) {
            if (expired.has(task.row.scanId) || lookup(task.row)) skipped++;
            else failed.push(task);
          } else if (kind === "zip") {
            const bytes = await boundedMedia(file.url,remaining,signal);
            entries.set(file.filename,bytes);
            remaining -= bytes.byteLength;
            packed.push(task);
          } else {
            const id = await chrome.downloads.download({url:file.url,filename:directory+file.filename,conflictAction:"uniquify"});
            if (await watchDownload(id,signal)) complete++;
            else failed.push(task);
          }
        } catch { failed.push(task); }
        if (!signal.aborted) setProgress({done:++done,total:chosen.length});
      }
      const pending = chosen.values();
      await Promise.all(Array.from({length:kind === "zip" ? 1 : 3},async ()=>{
        while (!signal.aborted) {
          const next = pending.next();
          if (next.done) break;
          await download(next.value);
        }
      }));
      signal.throwIfAborted();
      if (entries.size) {
        const blob = await zip(entries);
        signal.throwIfAborted();
        if (await saveBlob(blob,directory+brand+"_ads.zip",signal)) complete = packed.length;
        else failed.push(...packed);
      }
      setReport(`${complete} completed, ${failed.length} failed, ${skipped} skipped.`);
      if (failed.length) setRetry({tasks:failed,folder:selection?.folder ?? safeFolder(folder),packed:kind === "zip"});
    } catch {
      if (signal.aborted) setReport("Export stopped. Downloads already handed to Chrome can continue.");
      else {
        setReport("Export could not finish.");
        if (kind !== "excel") setRetry({tasks:chosen,folder:selection?.folder ?? safeFolder(folder),packed:kind === "zip"});
      }
    } finally {
      window.removeEventListener("beforeunload",warn);
      active.current = null;
      setProgress(undefined);
    }
  }

  return <section className="bulk-export">
    <h2>{saved ? "Export saved ads" : "Download and export"}</h2>
    <fieldset disabled={!!progress}>
      <label>Folder<input value={folder} maxLength={64} onChange={event=>{
        setFolder(event.target.value);
        localStorage.setItem(folderKey(workspaceId),event.target.value);
      }}/></label>
      <small>Downloads/{destination}{safeFolder(folder)}/</small>
      <label>Ads<select value={status} onChange={event=>setStatus(event.target.value)}>
        <option value="">All</option><option>Winners</option><option value="both">Winners + Scaling</option><option>Scaling</option>
      </select></label>
      <label>Files<select value={media} onChange={event=>setMedia(event.target.value)}>
        <option value="">Videos + images</option><option value="video">Videos</option><option value="image">Images</option>
      </select></label>
      <label>Save as<select value={packageAs} onChange={event=>setPackageAs(event.target.value)}>
        <option value="files">Separate files</option><option value="zip">One ZIP file</option>
      </select></label>
      <p>{selected.length} ads · {tasks.length} files</p>
      <small>Expired media can be skipped. Excel uses saved preview text when full text is unavailable.</small>
      {packageAs === "zip" && <small>Each ZIP can contain up to 100 MB of media.</small>}
      <button className="primary wide" disabled={!tasks.length} onClick={()=>void run(packageAs === "zip" ? "zip" : "files")}>Download {tasks.length} files</button>
      <button className="wide" disabled={!selected.length} onClick={()=>void run("excel")}>{saved ? "Export Saved (.xlsx)" : "Export Excel (.xlsx)"}</button>
      {retry && <button onClick={()=>void run(retry.packed ? "zip" : "files",retry)}>Retry failed files</button>}
    </fieldset>
    {progress && <><small>Keep this panel open until the export finishes.</small>
      <progress aria-label="Export progress" value={progress.done} max={progress.total}/>
      <button onClick={()=>active.current?.abort()}>Stop export</button></>}
    {report && <p role="status">{report}</p>}
  </section>;
}
