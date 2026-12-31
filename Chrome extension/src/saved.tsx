import {createContext,useContext,useEffect,useState,type ReactNode} from "react";
import {BulkExport,type ExportAd} from "./bulk-export";
import {classify} from "./ad-data";

const limit = 100;
type Collection = {rows:ExportAd[];ready:boolean;save:(row:ExportAd)=>Promise<void>;remove:(id:string)=>Promise<void>;clear:()=>Promise<void>};
const SavedContext = createContext<Collection|null>(null);
const rowsFrom = (value:unknown):ExportAd[]=>Array.isArray(value) ? value : [];
declare const chrome:{
  storage:{
    local:{get(key:string):Promise<Record<string,unknown>>;set(value:object):Promise<void>};
    onChanged:{
      addListener(fn:(changes:Record<string,{newValue?:unknown}>,area:string)=>void):void;
      removeListener(fn:(changes:Record<string,{newValue?:unknown}>,area:string)=>void):void;
    };
  };
};

export const useSaved = ()=>useContext(SavedContext)!;

export function SavedProvider({workspaceId,children}:{workspaceId:string;children:ReactNode}) {
  const key = "saved:v1:"+workspaceId;
  const [rows,setRows] = useState<ExportAd[]>([]);
  const [ready,setReady] = useState(false);
  useEffect(()=>{
    let mounted = true;
    let changed = false;
    function update(changes:Record<string,{newValue?:unknown}>,area:string) {
      if (area !== "local" || !changes[key]) return;
      changed = true;
      setRows(rowsFrom(changes[key].newValue));
      setReady(true);
    }
    chrome.storage.onChanged.addListener(update);
    void chrome.storage.local.get(key).then(data=>{
      if (mounted && !changed) {
        setRows(rowsFrom(data[key]));
        setReady(true);
      }
    }).catch(()=>{});
    return ()=>{mounted=false;chrome.storage.onChanged.removeListener(update);};
  },[key]);
  async function edit(update:(current:ExportAd[])=>ExportAd[]) {
    await navigator.locks.request(key,async ()=>{
      const current = rowsFrom((await chrome.storage.local.get(key))[key]);
      const next = update(current);
      if (next.length > limit) throw Error("This workspace already has 100 saved ads.");
      await chrome.storage.local.set({[key]:next});
    });
  }
  const value:Collection = {
    rows,ready,
    save:row=>edit(current=>{
      const {thumbnailUrl:_thumbnail,...ad} = row.ad;
      return [{...row,ad},...current.filter(item=>item.ad.adArchiveId !== ad.adArchiveId)];
    }),
    remove:id=>edit(current=>current.filter(item=>item.ad.adArchiveId !== id)),
    clear:()=>edit(()=>[]),
  };
  return <SavedContext.Provider value={value}>{children}</SavedContext.Provider>;
}

export function SavedAds({workspaceId,workspaceName,onLock,onAds}:{
  workspaceId:string;workspaceName:string;onLock:()=>void;onAds:()=>void;
}) {
  const {rows,ready,remove,clear} = useSaved();
  const [brand,setBrand] = useState("");
  const [status,setStatus] = useState("");
  const [error,setError] = useState("");
  const [confirm,setConfirm] = useState(false);
  const [busy,setBusy] = useState(false);
  const brands = [...new Set(rows.map(({ad})=>ad.pageName ?? "Unknown advertiser"))].sort();
  const filter = brands.includes(brand) ? brand : "";
  const visible = rows.filter(({ad})=>(!filter || (ad.pageName ?? "Unknown advertiser") === filter) &&
    (!status || classify(ad) === status));
  async function change(action:()=>Promise<void>) {
    setError("");
    setBusy(true);
    try { await action(); setConfirm(false); }
    catch { setError("Could not update saved ads."); }
    finally { setBusy(false); }
  }
  return <><section>
    <h2>Saved ads</h2>
    <button onClick={onAds}>Back to Ads</button>
    {!ready ? <p>Loading saved ads…</p> : !rows.length ? <p>No saved ads yet.</p> : <>
      <label>Brand<select value={filter} onChange={event=>setBrand(event.target.value)}><option value="">All brands</option>
        {brands.map(name=><option key={name}>{name}</option>)}</select></label>
      <label>Status<select value={status} onChange={event=>setStatus(event.target.value)}><option value="">All statuses</option>
        {["Winners","Scaling","Testing","Unknown"].map(name=><option key={name}>{name}</option>)}</select></label>
      <p>{visible.length} of {rows.length} saved ads</p>
      {confirm ? <div>
        <p>Remove {rows.length} saved ads from {workspaceName}?</p>
        <button disabled={busy} onClick={()=>void change(clear)}>Remove all saved ads</button>
        <button disabled={busy} onClick={()=>setConfirm(false)}>Keep saved ads</button>
      </div> : <button onClick={()=>setConfirm(true)}>Clear Saved</button>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>
  {visible.length > 0 && <><section className="cards">{visible.map(({ad,capturedAt})=><article className="creative-row" key={ad.adArchiveId}>
    <div className="copy">
      <b>{ad.captionPrefix || "No ad text"}</b>
      <small>{ad.pageName || "Unknown advertiser"} · {classify(ad)} · {new Date(capturedAt).toLocaleDateString()}</small>
      {!(ad.assets?.length) || Date.now()-Date.parse(capturedAt) >= 86400_000 ? <small>Media unavailable</small> : null}
      <a href={"https://www.facebook.com/ads/library/?id="+ad.adArchiveId} target="_blank" rel="noreferrer">Open ad ↗</a>
      <button disabled={busy} onClick={()=>void change(()=>remove(ad.adArchiveId))}>Remove saved ad {ad.adArchiveId}</button>
    </div>
  </article>)}</section><BulkExport rows={visible} workspaceId={workspaceId} onLock={onLock} saved/></>}
  </>;
}
