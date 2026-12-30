import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { ArrowLeftIcon, BookmarkSimpleIcon, CaretRightIcon, ChartBarIcon, FilmStripIcon,
  ImageSquareIcon, MoonIcon, SunIcon, MagnifyingGlassIcon, FolderIcon,
  GlobeIcon, CheckCircleIcon, DownloadSimpleIcon, SlidersHorizontalIcon } from "@phosphor-icons/react";
import { classify, defaults, formats, labels, matching, sampleAds,
  type Ad, type Filter, type Limits } from "./sample";
import "./panel.css";

const tabs = ["Summary", "Ads", "Download", "Saved", "Settings"] as const;
type Tab = typeof tabs[number];
const categories = ["All ads", ...labels] as const;
const key = "mbr.preview.v1.";
const countAds = (n: number) => n === 1 ? "1 ad" : n + " ads";

type FolderProps = { folder: string; setFolder: (name: string) => void };

function Folder({ folder, setFolder }: FolderProps) {
  return <label className="folder"><span><FolderIcon size={16}/> Download folder</span>
    <input value={folder} maxLength={64} placeholder="Bizerta Deco"
      onChange={event => setFolder(event.target.value.replace(/[\\/:*?"<>|]/g, ""))}/>
  </label>;
}

// This component stays mounted while browsing other tabs. No network or jobs.
function ScanPreview() {
  const [step, setStep] = useState(-1);
  const stages = ["Queued", "Scanning sample ads", "Processing results"];
  const running = step >= 0 && step < stages.length;
  useEffect(() => {
    if (!running) return;
    const timer = window.setTimeout(() => setStep(step + 1), 1100);
    return () => window.clearTimeout(timer);
  }, [step, running]);
  return <div className="scan">
    {running ? <div className="primary progress">
      <span role="status">{stages[step]}…</span>
      <button onClick={() => setStep(-2)}>Cancel</button>
      <progress aria-label="Preview scan" value={step + 1} max={stages.length}/>
    </div> : <button className="primary wide" onClick={() => setStep(0)}>
      <MagnifyingGlassIcon size={17} weight="bold"/> Start Apify scan <span>Demo</span>
    </button>}
    <small role="status">{running ? "Simulation only · No credits used" :
      step === stages.length ? "Preview complete · " + countAds(sampleAds.length) + " found" :
      step === -2 ? "Preview cancelled · Previous results kept" : "Sample data only · No credits used"}</small>
  </div>;
}

function Summary({ ads, open, folder, setFolder }: FolderProps & { ads: Ad[]; open: (filter: Filter) => void }) {
  const paths = [...new Set(ads.map(ad => ad.path))].map(path => ({
    path, rows: matching(ads, { path }),
  })).sort((a,b) => b.rows.length - a.rows.length);
  return <>
    <div className="brand">
      <div className="initials">BD</div>
      <div><h1>Bizerta Deco</h1><small>Tunisia · Sample advertiser</small></div>
      <button className="link" onClick={() => open({})}>View ads <CaretRightIcon /></button>
    </div>
    <ScanPreview/>
    <Folder folder={folder} setFolder={setFolder}/>
    <section>
      <div className="metrics">{categories.map(label => {
        const status = label === "All ads" ? undefined : label;
        const n = matching(ads, { status }).length;
        return <button key={label} className={status} onClick={() => open({ status })}>
          <strong>{n}</strong><span>{label}</span>
        </button>;
      })}</div>
      <div className="bar" aria-hidden="true">{labels.map(status =>
        <i key={status} className={status} style={{ flexGrow: matching(ads, { status }).length }} />)}</div>
      <small className="line"><CheckCircleIcon weight="fill" className="Winners" size={15}/>{ads.filter(ad => ad.path).length} website ads · {ads.filter(ad => !ad.path).length} Messenger</small>
    </section>
    <section>
      <h2>Ad formats</h2>
      <table><thead><tr><th>Format</th>{categories.map(c => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>{formats.map(format => <tr key={format}>
          <th scope="row">{format}</th>
          {categories.map(c => {
            const status = c === "All ads" ? undefined : c;
            const n = matching(ads, { status, format }).length;
            return <td key={c}><button className={status} aria-label={[format,c,n].join(" ")}
              onClick={() => open({ format, status })}>{n}</button></td>;
          })}
        </tr>)}</tbody>
      </table>
    </section>
    <section>
      <h2>Top landing pages</h2>
      <small className="line"><GlobeIcon size={15}/>bizertadeco.tn</small>
      {paths.filter(group => group.path).map(({ path, rows }) => {
        const winners = matching(rows, { status: "Winners" }).length;
        return <button key={path} className="destination" onClick={() => open({ path })}>
          <span>{path}</span><b>{countAds(rows.length)}</b>
          {winners > 0 && <small className="Winners">{winners} {winners === 1 ? "Winner" : "Winners"}</small>}
          <CaretRightIcon />
        </button>;
      })}
    </section>
  </>;
}

function Cards({ rows, saved, toggle }: { rows: Ad[]; saved: string[]; toggle: (id: string) => void }) {
  return <section className="cards">
    {rows.length === 0 && <div className="empty"><SlidersHorizontalIcon size={26}/><h1>No matching ads</h1><small>Reset filters to see every sample ad.</small></div>}
    {rows.map(ad => {
      const selected = saved.includes(ad.id);
      const Icon = ad.format === "Video" ? FilmStripIcon : ImageSquareIcon;
      return <article key={ad.id}>
        <div className={"format " + ad.format}><Icon size={22} weight="duotone"/>{ad.format}</div>
        <div className="copy">
          <b dir="auto">{ad.caption}</b>
          <p><span className={ad.status}>{ad.status === "Winners" ? "Winner" : ad.status} · {ad.days} {ad.days === 1 ? "day" : "days"}</span>
            {ad.copies > 1 && " · " + ad.copies + " copies"}</p>
          <small>{ad.path ? "bizertadeco.tn" : "Messenger"} · {ad.id}</small>
        </div>
        <button aria-label={"Save " + ad.id} aria-pressed={selected} onClick={() => toggle(ad.id)}>
          <BookmarkSimpleIcon size={19} weight={selected ? "fill" : "regular"}/>
        </button>
      </article>;
    })}
  </section>;
}

function Choices({ title, options, value, change }: {
  title: string; options: string[]; value: string; change: (value: string) => void;
}) {
  return <fieldset><legend>{title}</legend><div className="chips">{options.map(name =>
    <button key={name} aria-pressed={value === name} onClick={() => change(name)}>{name}</button>)}</div></fieldset>;
}

function Downloads({ ads, folder, setFolder }: FolderProps & { ads: Ad[] }) {
  const [status, setStatus] = useState("All");
  const [media, setMedia] = useState("Videos + Images");
  const [pack, setPack] = useState("One ZIP file");
  const rows = ads.filter(ad => status === "All" || status.split(" + ").includes(ad.status));
  const files = rows.filter(ad => media.includes(ad.format));
  const fileCount = files.length + (files.length === 1 ? " file" : " files");
  return <>
    <h1>Download creatives</h1>
    <Folder folder={folder} setFolder={setFolder}/>
    <section>
      <Choices title="Ads" options={["All","Winners","Winners + Scaling","Scaling"]} value={status} change={setStatus}/>
      <Choices title="Files" options={["Videos + Images","Videos","Images"]} value={media} change={setMedia}/>
      <Choices title="Save as" options={["Separate files","One ZIP file"]} value={pack} change={setPack}/>
    </section>
    <section className="estimate">
      <h2>Selection preview</h2>
      <div className="row"><span>Excel rows</span><b>{countAds(rows.length)}</b></div>
      <div className="row"><span>Media</span><b>{fileCount}</b></div>
      <div className="bundle" role="status"><DownloadSimpleIcon size={18}/>
        {pack === "One ZIP file" && files.length ? "1 ZIP · " + fileCount : fileCount + " selected"}</div>
      <small>Sample ads have no media attached. Downloads and Excel export will be available with live data.</small>
    </section>
  </>;
}

function Settings({ limits, apply }: { limits: Limits; apply: (limits: Limits) => void }) {
  const [error, setError] = useState("");
  return <section className="rules">
    <h2>Ad classification</h2>
    <small>Winner if either threshold is met. Remaining ads below the scaling threshold are Testing.</small>
    <form key={JSON.stringify(limits)} onSubmit={e => {
      e.preventDefault();
      const values = new FormData(e.currentTarget);
      const next = { winner: Number(values.get("winner")), scaling: Number(values.get("scaling")), copies: Number(values.get("copies")) };
      if (next.scaling >= next.winner) return setError("Scaling days must be below Winner days.");
      apply(next);
      setError("Applied to the sample ads.");
    }}>
      {(["winner","copies","scaling"] as const).map((name,i) =>
        <label key={name}>{["Winner days","Winner copies","Scaling days"][i]}
          <input name={name} required type="number" min={1} max={9999} defaultValue={limits[name]}/>
        </label>)}
      <button className="primary wide">Apply thresholds</button>
      <button type="button" onClick={e => {
        e.currentTarget.form?.reset();
        apply(defaults);
        setError("Defaults restored.");
      }}>Restore defaults</button>
      <small role="status">{error}</small>
    </form>
  </section>;
}

function savedIds(): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(key + "saved") || "[]");
    return Array.isArray(ids) ? sampleAds.filter(ad => ids.includes(ad.id)).map(ad => ad.id) : [];
  } catch { return []; }
}

function Panel() {
  const [tab, setTab] = useState<Tab>("Summary");
  const [dark, setDark] = useState(() => localStorage.getItem(key + "theme") === "dark");
  const [limits, setLimits] = useState(defaults);
  const [filter, setFilter] = useState<Filter>({});
  const [folder, setFolder] = useState("Bizerta Deco");
  const [sort, setSort] = useState("Longest running");
  const [saved, setSaved] = useState(savedIds);
  const previous = useRef<{ top: number; control: HTMLElement } | null>(null);
  const ads = sampleAds.map(ad => ({ ...ad, status: classify(ad.days, ad.copies, limits) }))
    .sort((a,b) => b.days - a.days);
  const rows = matching(ads, filter);
  if (sort === "Most copies") rows.sort((a,b) => b.copies - a.copies);
  if (sort === "Newest") rows.sort((a,b) => a.days - b.days);
  function theme(value: boolean) {
    localStorage.setItem(key + "theme", value ? "dark" : "light");
    setDark(value);
  }
  function toggle(id: string) {
    const next = saved.includes(id) ? saved.filter(item => item !== id) : [...saved,id];
    localStorage.setItem(key + "saved", JSON.stringify(next));
    setSaved(next);
  }
  function navigate(name: Tab) {
    setTab(name);
    document.getElementById(name)?.focus();
    window.scrollTo(0,0);
  }
  function open(filter: Filter) {
    previous.current = tab === "Summary" ? { top: scrollY, control: document.activeElement as HTMLElement } : null;
    setFilter(filter);
    navigate("Ads");
  }
  return <div className={dark ? "app dark" : "app"}>
    <header>
      <div className="mast">
        <div className="logo"><ChartBarIcon size={22} weight="fill"/></div>
        <div><b>Meta Brand Result</b><small>Ad Library Scout</small></div>
        <span className="sample">Preview</span>
        <div className="themes">
          <button aria-label="Light theme" aria-pressed={!dark} onClick={() => theme(false)}><SunIcon size={16}/></button>
          <button aria-label="Dark theme" aria-pressed={dark} onClick={() => theme(true)}><MoonIcon size={16}/></button>
        </div>
      </div>
      <nav role="tablist" aria-label="Scout">{tabs.map((name,i) =>
        <button key={name} id={name} role="tab" aria-controls="view" aria-selected={tab === name}
          tabIndex={tab === name ? 0 : -1} onClick={() => navigate(name)}
          onKeyDown={e => {
            const index = {ArrowLeft:i+4, ArrowRight:i+1, Home:0, End:4}[e.key];
            if (index !== undefined) { e.preventDefault(); navigate(tabs[index % tabs.length]); }
          }}>{name}</button>)}</nav>
    </header>
    <main id="view" role="tabpanel" aria-labelledby={tab} tabIndex={0}>
      <div hidden={tab !== "Summary"}>
        <Summary ads={ads} open={open} folder={folder} setFolder={setFolder}/>
      </div>
      {tab === "Ads" && <>
        <div className="row"><h1>Bizerta Deco</h1>
          <button onClick={() => {
            navigate("Summary");
            const target = previous.current;
            if (target) requestAnimationFrame(() => {
              window.scrollTo(0,target.top);
              target.control.focus({ preventScroll:true });
            });
          }}><ArrowLeftIcon/> Summary</button>
        </div>
        <section className="filters">
        <div className="row"><b aria-live="polite">{countAds(rows.length)}</b>
          <button onClick={() => setFilter({})}>Reset filters</button></div>
        {filter.path && <small>{filter.path}</small>}
        <div className="chips">{categories.map(c => {
          const status = c === "All ads" ? undefined : c;
          return <button key={c} aria-pressed={filter.status === status}
            onClick={() => setFilter({ ...filter, status })}>{c}</button>;
        })}</div>
        <div className="chips">{([undefined,...formats]).map(format =>
          <button key={format || "all"} aria-pressed={filter.format === format}
            onClick={() => setFilter({ ...filter, format })}>{format || "All formats"}</button>)}</div>
        <label>Sort by<select value={sort} onChange={e => setSort(e.target.value)}>
          {["Longest running","Most copies","Newest"].map(name => <option key={name}>{name}</option>)}
        </select></label>
        </section>
        <Cards rows={rows} saved={saved} toggle={toggle}/>
      </>}
      <div hidden={tab !== "Download"} className="stack">
        <Downloads ads={ads} folder={folder} setFolder={setFolder}/>
      </div>
      {tab === "Saved" && <><div className="row"><h1>Saved ads</h1><b>{countAds(saved.length)}</b></div>
        {saved.length
        ? <Cards rows={ads.filter(ad => saved.includes(ad.id))} saved={saved} toggle={toggle}/>
        : <section className="empty"><BookmarkSimpleIcon size={32} weight="duotone"/>
          <h1>No saved ads yet</h1><small>Bookmark an ad to keep it in this browser.</small>
          <button className="primary" onClick={() => open({})}>Explore sample ads <CaretRightIcon/></button></section>}</>}
      {tab === "Settings" && <>
        <h1>Settings</h1>
        <section><Choices title="Appearance" options={["Light","Dark"]} value={dark ? "Dark" : "Light"} change={value => theme(value === "Dark")}/></section>
        <Settings limits={limits} apply={setLimits}/>
        <section><h2>Offline preview</h2><small>Theme and bookmarks stay in this browser. Thresholds reset when you reload. No account or cloud service is connected.</small></section>
      </>}
    </main>
  </div>;
}

createRoot(document.getElementById("panel")!).render(<Panel/>);
