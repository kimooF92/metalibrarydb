import { useEffect, useMemo, useState } from "react";
import { ArrowSquareOutIcon, BookmarkSimpleIcon, DownloadSimpleIcon } from "@phosphor-icons/react";
import { MatchedProducts } from "./products";
import {classify,landingPageUrl,type Ad} from "./ad-data";
import {BulkExport} from "./bulk-export";
import {useSaved} from "./saved";
import {CreativeCard} from "./creative-card";
import {folderKey,safeFolder} from "./export-files";
export type {Ad} from "./ad-data";
type Scope = {workspaceId:string; scanId:string; pageId:string; country:string; tabId?:number};
type Props = {ads:Ad[]; capturedAt:string; coverage:string; captureLimit:number; scope:Scope; onLock:()=>void};
type Port = {
  postMessage(value:object):void; disconnect():void;
  onMessage:{addListener(fn:(value:{type:string;adId:string;asset:number;requestId:number})=>void):void};
  onDisconnect:{addListener(fn:()=>void):void};
};
declare const chrome: {
  runtime:{sendMessage(message:object):Promise<{error?:string}>;lastError?:unknown};
  tabs:{connect(tabId:number, options:{name:string;frameId:number}):Port};
};

const statuses = ["Winners","Scaling","Testing","Unknown"];
const formats = ["video","image","carousel","unknown"];
const destinations = {website:"Website",messenger:"Messenger",other:"Other",unknown:"Unknown"};
const resultTabs = ["Summary","Ads","Download","Settings"] as const;
const capitalize = (text:string) => text.charAt(0).toUpperCase()+text.slice(1);

function statusText(ad:Ad) {
  const status = classify(ad);
  return (status === "Winners" ? "Winner" : status) +
    (ad.daysRunning == null ? "" : " · "+ad.daysRunning+" days");
}

function tally(ads:Ad[], field:"landingPath"|"landingDomain") {
  const counts = new Map<string,number>();
  for (const ad of ads) {
    const value = ad[field];
    if (value) counts.set(value,(counts.get(value) ?? 0)+1);
  }
  return [...counts].sort((a,b)=>b[1]-a[1] || a[0].localeCompare(b[0]));
}

async function download(scope:Scope, ad:Ad, asset:number, onLock:()=>void) {
  try {
    if (!ad.assets?.some(file=>file.index === asset)) return {error:"unavailable"};
    const result = await chrome.runtime.sendMessage({
      type:"download",workspaceId:scope.workspaceId,scanId:scope.scanId,adArchiveId:ad.adArchiveId,asset,
    });
    if (result.error === "locked") onLock();
    return result;
  } catch { return {error:"unavailable"}; }
}

function useBadges({ads,scope,onLock,capturedAt}:Props, enabled:boolean) {
  const {tabId,pageId,country,workspaceId,scanId} = scope;
  const saved = useSaved();
  useEffect(()=>{
    if (!enabled || tabId == null) return;
    let port:Port;
    let connected = true;
    try {
      port = chrome.tabs.connect(tabId,{name:"mbr-library",frameId:0});
    } catch { return; }
    port.onDisconnect.addListener(()=>{void chrome.runtime.lastError; connected = false;});
    port.onMessage.addListener(async message=>{
      const ad = ads.find(item=>item.adArchiveId === message.adId);
      if (!connected || !ad) return;
      if (message.type === "save" && saved.ready) {
        try {
          if (saved.rows.some(row=>row.ad.adArchiveId === ad.adArchiveId)) await saved.remove(ad.adArchiveId);
          else await saved.save({ad,scanId,capturedAt,pageId});
        } catch {
          if (connected) port.postMessage({type:"download-result",requestId:message.requestId,error:"unavailable"});
        }
        return;
      }
      if (message.type !== "download") return;
      const result = await download({workspaceId,scanId,pageId,country},ad,message.asset,onLock);
      if (connected) port.postMessage({type:"download-result",requestId:message.requestId,error:result.error});
    });
    port.postMessage({type:"badges",context:{pageId,country},ads:ads.map(ad=>({
      id:ad.adArchiveId,status:classify(ad),statusText:statusText(ad),
      reason:classify(ad) === "Winners" && (ad.daysRunning ?? 0) < 25 ? "Winner by copies: "+ad.copiesCount : "",
      destination:ad.destinationKind === "website" ? "Website" : ad.destinationKind === "messenger" ? "Messenger" : "",
      format:ad.mediaType === "unknown" ? "" : capitalize(ad.mediaType),
      assets:(ad.assets ?? []).map(asset=>asset.kind),
      bookmark:saved.ready ? saved.rows.some(row=>row.ad.adArchiveId === ad.adArchiveId) : null,
    }))});
    return ()=>{connected=false;port.disconnect();};
  },[enabled,tabId,pageId,country,workspaceId,scanId,ads,onLock,capturedAt,saved]);
}

function AdRow({ad,scope,onLock,capturedAt}:{ad:Ad;scope:Scope;onLock:()=>void;capturedAt:string}) {
  const [asset,setAsset] = useState(0);
  const [state,setState] = useState("");
  const [busy,setBusy] = useState(false);
  const [saving,setSaving] = useState(false);
  const saved = useSaved();
  const bookmarked = saved.rows.some(row=>row.ad.adArchiveId === ad.adArchiveId);
  const files = ad.assets ?? [];
  return <CreativeCard ad={ad}>
      <div className="research-actions">
        <button className="bookmark-action" aria-label={bookmarked ? "Remove saved ad" : "Save ad"} aria-pressed={bookmarked}
          disabled={saving || !saved.ready} onClick={async ()=>{
            setSaving(true);
            try {
              if (bookmarked) await saved.remove(ad.adArchiveId);
              else await saved.save({ad,scanId:scope.scanId,capturedAt,pageId:scope.pageId});
            } catch (error) { setState(error instanceof Error ? error.message : "Could not update saved ads."); }
            finally { setSaving(false); }
          }}><BookmarkSimpleIcon aria-hidden="true" weight={bookmarked ? "fill" : "regular"}/>{bookmarked ? "Saved" : "Save"}</button>
        <a href={"https://www.facebook.com/ads/library/?id="+ad.adArchiveId} target="_blank" rel="noreferrer">Open ad <ArrowSquareOutIcon aria-hidden="true"/></a>
        {files.length > 0 && <div className="creative-download">
          {files.length > 1 && <select aria-label="Creative file" value={asset} onChange={e=>setAsset(Number(e.target.value))}>
            {files.map(file=><option key={file.index} value={file.index}>{file.kind} {file.index+1}</option>)}
          </select>}
          <button aria-label="Download" title="Download creative" disabled={busy} onClick={async ()=>{
            setBusy(true);
            setState("");
            const result = await download(scope,ad,asset,onLock);
            setState(result.error === "expired" ? "Media expired. Run a fresh scan." :
              result.error ? "Download unavailable" : "Download started");
            setBusy(false);
          }}><DownloadSimpleIcon aria-hidden="true"/>{files.length === 1 && "Download"}</button>
        </div>}
      </div>
      {state && <small role="status">{state}</small>}
  </CreativeCard>;
}

export function Research(props: Props) {
  const {ads,scope,capturedAt,coverage,onLock} = props;
  const saved = useSaved();
  const [status,setStatus] = useState("");
  const [format,setFormat] = useState("");
  const [destination,setDestination] = useState("");
  const [sort,setSort] = useState("days");
  const [path,setPath] = useState("");
  const [domain,setDomain] = useState("");
  const [allPages,setAllPages] = useState(false);
  const [tab,setTab] = useState<(typeof resultTabs)[number]>("Ads");
  const [enabled,setEnabled] = useState(()=>localStorage.getItem("libraryBadges") !== "off");
  useBadges(props,enabled);
  useEffect(()=>{
    if (!saved.ready) return;
    const byId = new Map(ads.map(ad=>[ad.adArchiveId,ad]));
    if (saved.rows.some(row=>{
      const ad = byId.get(row.ad.adArchiveId);
      return ad && (!row.pageId || (!row.ad.thumbnailUrl && ad.thumbnailUrl));
    })) void saved.fillPreviews(byId,scope.pageId).catch(()=>{});
  },[ads,saved,scope.pageId]);
  const visible = useMemo(()=>ads.filter(ad=>
    (!status || classify(ad) === status) &&
    (!format || ad.mediaType === format) &&
    (!destination || (ad.destinationKind ?? "unknown") === destination) &&
    (!path || ad.landingPath === path) &&
    (!domain || ad.landingDomain === domain)
  ).sort((a,b)=>{
    const order = sort === "copies" ? (b.copiesCount ?? -1)-(a.copiesCount ?? -1)
      : sort === "newest" ? (b.startDate || "").localeCompare(a.startDate || "")
      : (b.daysRunning ?? -1)-(a.daysRunning ?? -1);
    return order || a.adArchiveId.localeCompare(b.adArchiveId);
  }),[ads,status,format,destination,path,domain,sort]);
  const pages = tally(ads,"landingPath");
  const domains = tally(ads,"landingDomain");
  const counts = Object.fromEntries(statuses.map(group=>[group,ads.filter(ad=>classify(ad) === group).length]));

  function apply(next:{status?:string;format?:string;path?:string;domain?:string}) {
    setStatus(next.status ?? "");
    setFormat(next.format ?? "");
    setPath(next.path ?? "");
    setDomain(next.domain ?? "");
    setDestination("");
  }

  function drillDown(next:Parameters<typeof apply>[0]) {
    apply(next);
    setTab("Ads");
    document.getElementById("research-tab-Ads")?.focus();
  }

  return <>
    <nav className="research-tabs" role="tablist" aria-label="Scan results">
      {resultTabs.map((name,index)=><button key={name} type="button" role="tab" id={"research-tab-"+name}
        aria-controls="research-view" aria-selected={tab === name} tabIndex={tab === name ? 0 : -1}
        onClick={()=>setTab(name)} onKeyDown={event=>{
          const target = ({ArrowLeft:(index+3)%4,ArrowRight:(index+1)%4,Home:0,End:3} as Record<string,number>)[event.key];
          if (target === undefined) return;
          event.preventDefault();
          const next = resultTabs[target];
          setTab(next);
          document.getElementById("research-tab-"+next)?.focus();
        }}>{name}</button>)}
    </nav>
    <div className="stack" id="research-view" role="tabpanel" aria-labelledby={"research-tab-"+tab}>
    {tab === "Summary" && <>
    <section>
      <h2>Scan results · {coverage === "capped" ? "First "+props.captureLimit+" records" : "Active ads"}</h2>
      <div className="metrics">{["",...statuses.slice(0,3)].map(group=>
        <button key={group} className={group} aria-pressed={status === group} onClick={()=>drillDown({status:group})}>
          <strong>{group ? counts[group] : ads.length}</strong><span>{group || "All ads"}</span>
        </button>)}</div>
      {counts.Unknown > 0 && <button aria-pressed={status === "Unknown"} onClick={()=>drillDown({status:"Unknown"})}>Unknown · {counts.Unknown}</button>}
      <small>{new Date(capturedAt).toLocaleString()}</small>
    </section>
    {ads.length > 0 && <section className="research-summary">
      <h2>Ad formats</h2>
      <table><thead><tr><th>Format</th>{["All","Win","Scale","Test",...(counts.Unknown ? ["Unknown"] : [])].map(label=><th key={label}>{label}</th>)}</tr></thead>
        <tbody>{formats.map(type=>{
          const rows = ads.filter(ad=>ad.mediaType === type);
          return !!rows.length && <tr key={type}>
            <th scope="row">{capitalize(type)}</th>
            {["",...statuses.filter(group=>group !== "Unknown" || counts.Unknown)].map(group=>{
              const count = group ? rows.filter(ad=>classify(ad) === group).length : rows.length;
              return <td key={group}>{count ? <button aria-label={type+" "+(group || "all")+" "+count}
                className={group} onClick={()=>drillDown({format:type,status:group})}>{count}</button> : "0"}</td>;
            })}
          </tr>;
        })}</tbody>
      </table>
      {!!pages.length && <>
        <h2>Top landing pages</h2>
        {pages.slice(0,allPages ? pages.length : 5).map(([value,count])=>{
          const url = landingPageUrl(value);
          return <div key={value} className="landing-page-row">
            <button className="destination" title={value} onClick={()=>drillDown({path:value})}><span>{value}</span><b>{count}</b></button>
            {url && <a className="landing-page-link" href={url} target="_blank" rel="noopener noreferrer"
              aria-label={"Open landing page: "+value}>Open <ArrowSquareOutIcon aria-hidden="true"/></a>}
          </div>;
        })}
        {pages.length > 5 && <button onClick={()=>setAllPages(!allPages)}>{allPages ? "Show fewer" : "View all pages"}</button>}
        <h2>Websites</h2>
        {domains.map(([value,count])=>
          <button key={value} className="destination" onClick={()=>drillDown({domain:value})}><span>{value}</span><b>{count}</b></button>)}
      </>}
    </section>}
    <MatchedProducts key={scope.scanId} workspaceId={scope.workspaceId} scanId={scope.scanId} onLock={onLock}/>
    <section><label>Download folder<input maxLength={64}
      defaultValue={localStorage.getItem(folderKey(scope.workspaceId)) ?? safeFolder(ads[0]?.pageName ?? "ads")}
      onChange={event=>localStorage.setItem(folderKey(scope.workspaceId),event.target.value)}/></label></section>
    </>}
    {tab === "Ads" && <>
    <section className="filters research-filters">
      <div className="row"><b aria-live="polite">{visible.length} of {ads.length} ads</b><button onClick={()=>apply({})}>Reset filters</button></div>
      {(path || domain) && <small>{path || domain}</small>}
      <label>Sort by<select value={sort} onChange={e=>setSort(e.target.value)}>
        <option value="days">Longest running</option><option value="copies">Most copies</option><option value="newest">Newest</option>
      </select></label>
      <details>
        <summary>Filter ads{status || format || destination ? " · Active" : ""}</summary>
        <label>Status<select value={status} onChange={e=>setStatus(e.target.value)}><option value="">All</option>
          {statuses.map(group=><option key={group}>{group}</option>)}</select></label>
        <label>Format<select value={format} onChange={e=>setFormat(e.target.value)}><option value="">All</option>
          {formats.map(group=><option key={group} value={group}>{capitalize(group)}</option>)}</select></label>
        <label>Destination<select value={destination} onChange={e=>setDestination(e.target.value)}><option value="">All</option>
          {Object.entries(destinations).map(([key,label])=><option key={key} value={key}>{label}</option>)}</select></label>
      </details>
    </section>
    {visible.length ? <section className="cards">{visible.map(ad=><AdRow key={ad.adArchiveId} {...{ad,scope,onLock,capturedAt}}/>)}</section>
      : <section>{ads.length ? "No ads match this filter." : "No active ads found for this country."}</section>}
    </>}
    {tab === "Download" && <BulkExport rows={ads.map(ad=>({ad,scanId:scope.scanId,capturedAt}))}
      workspaceId={scope.workspaceId} onLock={onLock}/>}
    {tab === "Settings" && <section>
      <label>Library card badges<input type="checkbox" checked={enabled} onChange={event=>{
        const show = event.target.checked;
        setEnabled(show);
        localStorage.setItem("libraryBadges",show ? "on" : "off");
      }}/></label>
    </section>}
    </div>
  </>;
}

