import { useRef, useState, useEffect } from "react";
import { appOrigin } from "./app-origin";

type Product = {id:string;url:string;title:string|null;price:string|null;currency:string|null};
declare const chrome: {runtime:{sendMessage(message:object):Promise<{
  items?:Product[];checkedUrls?:number;error?:string;
}>}};

export function MatchedProducts({workspaceId,scanId,onLock}:{
  workspaceId:string;scanId:string;onLock:()=>void;
}) {
  const [items,setItems] = useState<Product[]>();
  const [checked,setChecked] = useState(0);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const current = useRef(0);
  useEffect(()=>()=>{current.current++;},[]);
  async function load() {
    const ticket = ++current.current;
    setBusy(true);
    setError("");
    try {
      const response = await chrome.runtime.sendMessage({type:"products",workspaceId,scanId});
      if (ticket !== current.current) return;
      if (response.error === "locked") return onLock();
      if (!Array.isArray(response.items)) throw Error("unavailable");
      setItems(response.items);
      setChecked(response.checkedUrls ?? 0);
    } catch {
      if (ticket === current.current) setError("Product lookup unavailable. Please try again.");
    } finally {
      if (ticket === current.current) setBusy(false);
    }
  }
  return <section>
    <h2>Products already in this workspace</h2>
    <button className="link" disabled={busy} onClick={()=>void load()}>
      {busy ? "Checking landing pages…" : "Find existing products"}
    </button>
    <small>Matches saved landing pages without starting a website scrape.</small>
    {error && <p role="alert">{error}</p>}
    {items && <p role="status">{items.length} matched products · {checked} landing pages checked</p>}
    {items?.map(product=><a className="destination" key={product.id}
      href={appOrigin+"/spy?productId="+encodeURIComponent(product.id)}
      target="_blank" rel="noreferrer">
      <span>{product.title || new URL(product.url).hostname}</span>
      <b>{[product.price,product.currency].filter(Boolean).join(" ") || "View product"}</b>
    </a>)}
  </section>;
}
