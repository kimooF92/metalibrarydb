import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowSquareOutIcon, BookmarkSimpleIcon, LockIcon, MagnifyingGlassIcon, MoonIcon, SunIcon } from "@phosphor-icons/react";
import "./panel.css";
import "./connected.css";
import { Scans, type Pointers } from "./scans";
import { SavedAds, SavedProvider, useSaved } from "./saved";
import { appOrigin, sessionKey } from "./app-origin";
import {advertiserFromTitle,cleanAdvertiserName} from "../../lib/extension-advertiser";

type Workspace = { id: string; name: string };
type Page = { id?:string; displayName: string | null; status: string | null; currentResults: number | null; lastCreativeScan: string | null };
type Reply = Pointers & { error?: string; retry?: number; items?: Workspace[]; expiresAt?: number; page?: Page | null };
type Command = { type: "login"; password: string } | { type: "lock" | "workspaces" }
  | ({ type: "status" } & AdvertiserContext & {workspaceId:string})
  | ({ type: "save-page"; displayName:string } & AdvertiserContext & {workspaceId:string});
type Listener<T> = { addListener(fn: T): void; removeListener(fn: T): void };
type Tab = { id?: number; url?: string; title?:string; active?: boolean; windowId?: number };
declare const chrome: {
  runtime: { sendMessage(message: Command): Promise<Reply> };
  tabs: {
    query(filter: { active: true; currentWindow: true }): Promise<Tab[]>;
    sendMessage(id:number,message:object,options:{frameId:number}):Promise<{displayName?:string}>;
    onActivated: Listener<() => void>;
    onUpdated: Listener<(id: number, change: { url?: string; status?: string }, tab: Tab) => void>;
  };
  storage: { onChanged: Listener<(changes: Record<string,{ newValue?: unknown }>) => void> };
};

const library = "https://www.facebook.com/ads/library/";
const errors: Record<string,string> = {
  admin_required: "An admin password is required.",
  invalid_password: "Incorrect password. Try again.",
  workspace_denied: "Workspace unavailable. Refresh the workspace list.",
  rate_limited: "Too many attempts. Please wait before trying again.",
  unavailable: "Couldn't connect. Check your internet connection and try again.",
};
function send(message: Command): Promise<Reply> {
  return chrome.runtime.sendMessage(message).catch(() => ({ error: "unavailable" }));
}

function getContext(tab?: Tab) {
  if (!tab?.url?.startsWith("https://www.facebook.com/")) return null;
  const url = new URL(tab.url);
  if (!/^\/ads\/library\/?$/.test(url.pathname)) return null;
  const ids = url.searchParams.getAll("view_all_page_id");
  const country = (url.searchParams.get("country") || "ALL").toUpperCase();
  return ids.length === 1 && /^\d{1,24}$/.test(ids[0]) && /^(ALL|[A-Z]{2})$/.test(country)
    ? { pageId: ids[0], country } : "search";
}

type Context = ReturnType<typeof getContext>;
type AdvertiserContext = Exclude<Context,"search"|null>;
type Status = { context: Context; page?: Page | null; error?: string; pointers?: Pointers; tabId?:number; displayName?:string };

function Advertiser({ workspaceId, onLock }: { workspaceId: string; onLock: () => void }) {
  const [status, setStatus] = useState<Status>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let sequence = 0;
    let timer: number;
    function refresh() {
      const ticket = ++sequence;
      clearTimeout(timer);
      setStatus(undefined);
      if (document.hidden) return;
      timer = window.setTimeout(async () => {
        const [tab] = await chrome.tabs.query({ active:true, currentWindow:true }).catch(() => []);
        if (ticket !== sequence) return;
        const context = getContext(tab);
        if (!context || context === "search") return setStatus({ context });
        const [result,name] = await Promise.all([
          send({ type:"status", workspaceId, ...context }),
          tab?.id == null ? undefined : chrome.tabs.sendMessage(tab.id,
            {type:"mbr-advertiser-name",...context},{frameId:0}).catch(()=>undefined),
        ]);
        if (ticket !== sequence) return;
        if (result.error === "locked") return onLock();
        setStatus({ context, page:result.page, error:result.error, pointers:result, tabId:tab?.id,
          displayName:cleanAdvertiserName(name?.displayName) || advertiserFromTitle(tab?.title ?? "") });
      }, 250);
    }
    function updated(_id: number, change: {url?:string; status?:string}, tab: Tab) {
      if (tab.active && (change.url !== undefined || change.status === "loading" || change.status === "complete")) refresh();
    }
    refresh();
    chrome.tabs.onActivated.addListener(refresh);
    chrome.tabs.onUpdated.addListener(updated);
    document.addEventListener("visibilitychange",refresh);
    return () => {
      sequence++;
      clearTimeout(timer);
      chrome.tabs.onActivated.removeListener(refresh);
      chrome.tabs.onUpdated.removeListener(updated);
      document.removeEventListener("visibilitychange",refresh);
    };
  }, [workspaceId, retry, onLock]);

  if (!status) return <section role="status">Checking the active tab…</section>;
  const { context } = status;
  if (!context) return <section><h1>Find an advertiser</h1>
    <p>Open an advertiser in Meta Ad Library to check whether this workspace tracks it.</p>
    <a className="primary wide" href={library} target="_blank" rel="noreferrer">Open Ad Library <ArrowSquareOutIcon/></a></section>;
  if (context === "search") return <section><h1>Choose an advertiser</h1>
    <p>Open a specific advertiser’s ads from the search results. A keyword search can include several brands.</p></section>;
  return <AdvertiserRecord key={context.pageId+":"+context.country} context={context} status={status}
    workspaceId={workspaceId} onLock={onLock} onCheck={()=>setRetry(n=>n+1)}/>;
}

function AdvertiserRecord({context,status,workspaceId,onLock,onCheck}:{
  context:AdvertiserContext;status:Status;workspaceId:string;onLock:()=>void;onCheck:()=>void;
}) {
  const [page,setPage] = useState(status.page);
  const [scanName,setScanName] = useState("");
  const [nameInput,setNameInput] = useState("");
  const [saving,setSaving] = useState(false);
  const [saveError,setSaveError] = useState("");
  const fallbackName = "Page "+context.pageId;
  const detectedName = cleanAdvertiserName(scanName) || status.displayName || "";
  const title = page?.displayName && page.displayName !== fallbackName
    ? page.displayName : detectedName || fallbackName;

  async function savePage() {
    setSaving(true);
    setSaveError("");
    const result = await send({type:"save-page",workspaceId,...context,
      displayName:cleanAdvertiserName(nameInput) || detectedName});
    setSaving(false);
    if (result.error === "locked") return onLock();
    if (result.page) {
      const saved = result.page;
      setPage(current=>current?.status === "success" ? current : saved);
    } else setSaveError(result.error === "brand_already_registered"
      ? "This page URL is already registered in another workspace."
      : result.error === "rate_limited" || result.error === "workspace_denied" ? errors[result.error]
      : "Could not save the page. Try again.");
  }

  return <><section className="record">
    <div className="card-head">
      <h2>Advertiser</h2>
      {page === null && !status.error
        ? <button className="primary save-page" disabled={saving} onClick={()=>void savePage()}>{saving ? "Saving…" : "Save page"}</button>
        : <button className="link" onClick={onCheck}>Check again</button>}
    </div>
    <h1 dir="auto">{title}</h1>
    <small className="page-id">Advertiser ID · {context.pageId}</small>
    {status.error || page === undefined ? <p role="alert">{errors[status.error || "unavailable"] || "Unable to check tracking."}</p>
      : page ? <>
        <div className="row status-row">
          <b className="Winners" role="status">● In database</b>
          <a className="link" target="_blank" rel="noreferrer" href={appOrigin + "/spy/brand/" + (page.id || context.pageId)}>Open in dashboard <ArrowSquareOutIcon/></a>
        </div>
        <details>
          <summary>Tracking details</summary>
          <div className="row"><span>Tracking status</span><b>{page.status || "Unknown"}</b></div>
          <div className="row"><span>Ad count</span><b>{page.currentResults ?? "Unknown"}</b></div>
          <div className="row"><span>Last creative scan</span><b>{page.lastCreativeScan ? new Date(page.lastCreativeScan).toLocaleString() : "Never"}</b></div>
        </details>
      </> : <>
        <p>Not in database for this workspace.</p>
        {!detectedName && <label className="page-name-input">Page name<input value={nameInput} disabled={saving}
          placeholder="Optional" maxLength={120} onChange={event=>setNameInput(event.target.value)}/></label>}
      </>}
    {saveError && <p role="alert">{saveError}</p>}
  </section>
    {!status.error && page !== undefined && <Scans {...status.pointers} {...context} tabId={status.tabId}
      workspaceId={workspaceId} onLock={onLock} onPageName={setScanName}
      onImported={id=>setPage(current=>({id,
        displayName:current?.displayName === fallbackName ? detectedName : current?.displayName || detectedName,
        status:"success",currentResults:current?.currentResults ?? null,lastCreativeScan:current?.lastCreativeScan ?? null}))}/>}
  </>;
}

function WorkspaceViews({workspaceId,workspaceName,onLock,showSaved,setShowSaved}:{
  workspaceId:string;workspaceName:string;onLock:()=>void;showSaved:boolean;setShowSaved:(value:boolean)=>void;
}) {
  const {rows,ready} = useSaved();
  const scanScroll = useRef(0);
  const switched = useRef(false);
  useLayoutEffect(()=>{
    if (!switched.current) return;
    switched.current = false;
    const target = showSaved ? 0 : scanScroll.current;
    const frame = requestAnimationFrame(()=>window.scrollTo(0,target));
    return ()=>cancelAnimationFrame(frame);
  },[showSaved]);

  function switchView(saved:boolean) {
    if (saved === showSaved) return;
    if (saved) scanScroll.current = window.scrollY;
    switched.current = true;
    setShowSaved(saved);
  }

  return <>
    <nav className="workspace-nav" aria-label="Workspace views">
      <button aria-pressed={!showSaved} onClick={()=>switchView(false)}>
        <MagnifyingGlassIcon size={16} aria-hidden="true"/>Ad research
      </button>
      <button aria-pressed={showSaved} onClick={()=>switchView(true)}>
        <BookmarkSimpleIcon size={16} weight={showSaved ? "fill" : "regular"} aria-hidden="true"/>Saved ads
        {ready && rows.length > 0 && <span className="saved-nav-count" aria-hidden="true">{rows.length}</span>}
      </button>
    </nav>
    <div hidden={showSaved}><Advertiser workspaceId={workspaceId} onLock={onLock}/></div>
    {showSaved && <SavedAds workspaceId={workspaceId} workspaceName={workspaceName} onLock={onLock}/>}
  </>;
}

function Connected() {
  const [dark, setDark] = useState(localStorage.getItem("theme") === "dark");
  const [session, setSession] = useState<Reply>();
  const [workspace, setWorkspace] = useState("");
  const [busy, setBusy] = useState(false);
  const [show, setShow] = useState(false);
  const [showSaved, setShowSaved] = useState(false);
  const sequence = useRef(0);
  const reset = useRef(() => {
    sequence.current++;
    setSession({ error: "locked" });
    setWorkspace("");
    setBusy(false);
    setShow(false);
    setShowSaved(false);
  }).current;
  function signOut() {
    reset();
    void send({type:"lock"});
  }
  async function load(password?: string) {
    const ticket = ++sequence.current;
    setBusy(true);
    const login = password ? await send({type:"login", password}) : null;
    if (ticket !== sequence.current) return;
    const result = login?.error ? login : await send({type:"workspaces"});
    if (ticket !== sequence.current) return;
    const previous = localStorage.getItem("workspace");
    setWorkspace(result.items?.find(item => item.id === previous)?.id || result.items?.[0]?.id || "");
    setSession(result);
    setBusy(false);
    setShow(false);
  }
  useEffect(() => {
    function changed(changes: Record<string,{newValue?:unknown}>) {
      if (changes[sessionKey] && !changes[sessionKey].newValue) reset();
    }
    chrome.storage.onChanged.addListener(changed);
    void load();
    return () => { sequence.current++; chrome.storage.onChanged.removeListener(changed); };
  }, [reset]);
  useEffect(() => {
    if (!session?.expiresAt) return;
    const timer = setTimeout(() => { reset(); void send({type:"lock"}); }, Math.max(0,session.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [session,reset]);
  const error = session?.error;
  const themeAction = dark ? "Switch to light theme" : "Switch to dark theme";
  const expires = session?.expiresAt ? new Date(session.expiresAt) : undefined;
  return <div className={dark ? "app connected dark" : "app connected"}>
    <header><div className="mast">
      {session?.items ? <span className="Winners admin-pill">● Admin</span> : <small className="scout-label">Ad Library Scout</small>}
      <div className="mast-actions">
        {session?.items && <button className="link" onClick={signOut}><LockIcon/> Lock</button>}
        <button className="link theme-toggle" title={themeAction} aria-label={themeAction} onClick={() => {
          localStorage.setItem("theme", dark ? "light" : "dark"); setDark(!dark);
        }}>{dark ? <SunIcon/> : <MoonIcon/>}</button>
      </div>
    </div></header>
    <main>
      {!session ? <section>Checking session…</section> : session.items ? <>
        <label className="workspace-row">Workspace<select value={workspace} onChange={event => {
          setWorkspace(event.target.value); localStorage.setItem("workspace",event.target.value);
        }}>{session.items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        {workspace ? <SavedProvider key={workspace} workspaceId={workspace}>
          <WorkspaceViews workspaceId={workspace} workspaceName={session.items.find(item=>item.id===workspace)?.name || "this workspace"}
            onLock={reset} showSaved={showSaved} setShowSaved={setShowSaved}/>
        </SavedProvider> : <section>No workspaces found.</section>}
        <footer className="row session-footer">
          {expires && <span className="session-expiry">
            Workspace access expires
            <time dateTime={expires.toISOString()}>{expires.toLocaleString(undefined, {
              dateStyle:"medium", timeStyle:"short",
            })}</time>
          </span>}
          <button className="link" disabled={busy} onClick={() => void load()}>Refresh workspaces</button>
        </footer>
      </> : error === "unavailable" || error === "workspace_denied" ? <section>
        <h1>Connection interrupted</h1>
        <p role="alert">{errors[error]}</p>
        <button className="primary wide" disabled={busy} onClick={() => void load()}>Retry connection</button>
        <button onClick={signOut}>Lock and return to sign in</button>
      </section> : <section>
        <h1>Unlock your workspace</h1>
        <p>Use your Meta Brand Result admin password.</p>
        <form onSubmit={event => {
          event.preventDefault();
          const input = event.currentTarget.elements.namedItem("password") as HTMLInputElement;
          const value = input.value;
          input.value = "";
          if (value && !busy) void load(value);
        }}>
          <label>App password<input type={show ? "text" : "password"} name="password" autoComplete="off" required maxLength={1024}/></label>
          <button type="button" onClick={() => setShow(!show)}>{show ? "Hide" : "Show"} password</button>
          {error && error !== "locked" && <p role="alert">{errors[error] || "Unlock failed."} {session.retry ? "Retry in " + session.retry + " seconds." : ""}</p>}
          <button disabled={busy} className="primary wide">{busy ? "Connecting…" : "Unlock"}</button>
        </form>
        <small>Meta Brand Result</small>
      </section>}
    </main>
  </div>;
}
createRoot(document.getElementById("panel")!).render(<Connected/>);

