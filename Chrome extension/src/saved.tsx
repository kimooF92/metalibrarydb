import {createContext,useContext,useEffect,useState,type ReactNode} from "react";
import {ArrowSquareOutIcon,BookmarkSimpleIcon} from "@phosphor-icons/react";
import {BulkExport,type ExportAd} from "./bulk-export";
import {classify,type Ad} from "./ad-data";
import {CreativeCard} from "./creative-card";

const limit = 100;
type SavedAd = ExportAd & {pageId?:string};
type Collection = {
  rows:SavedAd[];
  ready:boolean;
  save:(row:SavedAd)=>Promise<void>;
  fillPreviews:(ads:Map<string,Ad>,pageId:string)=>Promise<void>;
  remove:(id:string)=>Promise<void>;
  clear:()=>Promise<void>;
};
const SavedContext = createContext<Collection|null>(null);
const rowsFrom = (value:unknown):SavedAd[]=>Array.isArray(value) ? value : [];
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
  const [rows,setRows] = useState<SavedAd[]>([]);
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
  async function edit(update:(current:SavedAd[])=>SavedAd[]) {
    await navigator.locks.request(key,async ()=>{
      const current = rowsFrom((await chrome.storage.local.get(key))[key]);
      const next = update(current);
      if (next.length > limit) throw Error("This workspace already has 100 saved ads.");
      if (next.length === current.length && next.every((row,index)=>row === current[index])) return;
      await chrome.storage.local.set({[key]:next});
    });
  }
  const value:Collection = {
    rows,ready,
    save:row=>edit(current=>[row,...current.filter(item=>item.ad.adArchiveId !== row.ad.adArchiveId)]),
    fillPreviews:(ads,pageId)=>edit(current=>current.map(row=>{
      const ad = ads.get(row.ad.adArchiveId);
      if (!ad) return row;
      const thumbnailUrl = row.ad.thumbnailUrl || ad.thumbnailUrl;
      if (row.pageId && thumbnailUrl === row.ad.thumbnailUrl) return row;
      return {...row,pageId:row.pageId ?? pageId,ad:{...row.ad,thumbnailUrl}};
    })),
    remove:id=>edit(current=>current.filter(item=>item.ad.adArchiveId !== id)),
    clear:()=>edit(()=>[]),
  };
  return <SavedContext.Provider value={value}>{children}</SavedContext.Provider>;
}

function groupByAdvertiser(rows:SavedAd[]) {
  const namedPages = new Map<string,string|null>();
  for (const {ad,pageId} of rows) {
    if (!ad.pageName || !pageId) continue;
    const known = namedPages.get(ad.pageName);
    namedPages.set(ad.pageName,known === undefined || known === pageId ? pageId : null);
  }
  const groups = new Map<string,{name:string;rows:SavedAd[]}>();
  for (const row of rows) {
    const name = row.ad.pageName || (row.pageId ? "Page "+row.pageId : "Unknown advertiser");
    const id = row.pageId || namedPages.get(name);
    const key = id ? "page:"+id : "name:"+name;
    const group = groups.get(key);
    if (group) group.rows.push(row);
    else groups.set(key,{name,rows:[row]});
  }
  return [...groups].map(([key,group])=>({key,...group}));
}

export function SavedAds({workspaceId,workspaceName,onLock}:{
  workspaceId:string;workspaceName:string;onLock:()=>void;
}) {
  const {rows,ready,remove,clear} = useSaved();
  const [brand,setBrand] = useState("");
  const [status,setStatus] = useState("");
  const [error,setError] = useState("");
  const [confirm,setConfirm] = useState(false);
  const [busy,setBusy] = useState(false);
  const groups = groupByAdvertiser(rows);
  const filter = groups.some(group=>group.key === brand) ? brand : "";
  const visibleGroups = groups.filter(group=>!filter || group.key === filter)
    .map(group=>({...group,rows:group.rows.filter(({ad})=>!status || classify(ad) === status)}))
    .filter(group=>group.rows.length);
  const visible = visibleGroups.flatMap(group=>group.rows);
  async function change(action:()=>Promise<void>) {
    setError("");
    setBusy(true);
    try { await action(); setConfirm(false); }
    catch { setError("Could not update saved ads."); }
    finally { setBusy(false); }
  }
  return <><section className="saved-overview">
    <div className="row saved-heading">
      <h1>Saved ads</h1>
      {rows.length > 0 && <button className="saved-manage" onClick={()=>setConfirm(value=>!value)} aria-expanded={confirm}>Clear all</button>}
    </div>
    {!ready ? <p>Loading saved ads…</p> : !rows.length
      ? <p>Save an ad from your scan results or from the Meta Ad Library to find it here.</p>
      : <>
      <p className="saved-count">{rows.length} {rows.length === 1 ? "ad" : "ads"} across {groups.length} {groups.length === 1 ? "advertiser" : "advertisers"}</p>
      <div className="saved-filters">
        <label><span id="saved-advertiser-label">Advertiser</span><select aria-labelledby="saved-advertiser-label"
          value={filter} onChange={event=>setBrand(event.target.value)}><option value="">All advertisers</option>
          {groups.map(group=><option key={group.key} value={group.key}>{group.name}</option>)}</select></label>
        <label><span id="saved-status-label">Status</span><select aria-labelledby="saved-status-label"
          value={status} onChange={event=>setStatus(event.target.value)}><option value="">All statuses</option>
          {[["Winners","Winner"],["Scaling","Scaling"],["Testing","Testing"],["Unknown","Unknown"]].map(([value,label])=>
            <option key={value} value={value}>{label}</option>)}</select></label>
      </div>
      {confirm && <div className="saved-confirm">
        <p>Remove all {rows.length} saved ads from {workspaceName}?</p>
        <button disabled={busy} onClick={()=>setConfirm(false)}>Cancel</button>
        <button className="primary" disabled={busy} onClick={()=>void change(clear)}>Remove all</button>
      </div>}
    </>}
    {error && <p role="alert">{error}</p>}
  </section>
  {rows.length > 0 && !visible.length && <section>No saved ads match these filters.</section>}
  {visibleGroups.map(group=><section className="cards saved-group" key={group.key}>
    <div className="row saved-group-heading"><h2 dir="auto">{group.name}</h2><small>{group.rows.length} {group.rows.length === 1 ? "ad" : "ads"}</small></div>
    {group.rows.map(({ad})=><CreativeCard key={ad.adArchiveId} ad={ad}>
      <div className="research-actions">
        <a href={"https://www.facebook.com/ads/library/?id="+ad.adArchiveId} target="_blank" rel="noreferrer">Open ad <ArrowSquareOutIcon aria-hidden="true"/></a>
        <button className="bookmark-action" aria-label={"Remove saved ad "+ad.adArchiveId}
          disabled={busy} onClick={()=>void change(()=>remove(ad.adArchiveId))}>
          <BookmarkSimpleIcon aria-hidden="true" weight="fill"/>Remove
        </button>
      </div>
    </CreativeCard>)}
  </section>)}
  {visible.length > 0 && <details className="saved-export">
    <summary>Export saved ads</summary>
    <BulkExport rows={visible} workspaceId={workspaceId} onLock={onLock} saved/>
  </details>}
  </>;
}
