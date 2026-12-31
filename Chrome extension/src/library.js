import "./library.css";
import {advertiserFromTitle,cleanAdvertiserName} from "../../lib/extension-advertiser";

const libraryPath = /^\/ads\/library\/?$/;
const libraryId = /^(?:Library ID|ID (?:dans|de) la bibliothèque)\s*:\s*(\d{1,24})$/i;
const details = /^(?:See ad details|View ad details|Voir les détails de la publicité)$/i;
const badgeClass = "mbr-library-badge";
const cardClass = "mbr-library-card";
let disconnectBadges;

function advertiserMatches(context) {
  const url = new URL(location.href);
  return libraryPath.test(url.pathname) &&
    url.searchParams.getAll("view_all_page_id").length === 1 &&
    url.searchParams.get("view_all_page_id") === context.pageId &&
    (url.searchParams.get("country") || "ALL").toUpperCase() === context.country;
}

function detectedAdvertiserName(pageId) {
  for (const link of document.querySelectorAll('a[href]')) {
    let url;
    try { url = new URL(link.href); } catch { continue; }
    if (url.origin !== location.origin) continue;
    const segments = url.pathname.split("/").filter(Boolean);
    const profile = (segments.length === 1 && segments[0] === pageId) ||
      (segments[0] === "profile.php" && url.searchParams.get("id") === pageId) ||
      (["people","pages"].includes(segments[0]) && segments.at(-1) === pageId);
    const library = libraryPath.test(url.pathname) && url.searchParams.get("view_all_page_id") === pageId;
    if (!profile && !library) continue;
    const name = cleanAdvertiserName(link.textContent);
    if (name) return name;
  }
  const title = advertiserFromTitle(document.title);
  if (title) return title;
  const heading = document.querySelector("main h1, [role=main] h1");
  return cleanAdvertiserName(heading?.textContent);
}

chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if (message?.type !== "mbr-advertiser-name" || sender.id !== chrome.runtime.id ||
      sender.url !== chrome.runtime.getURL("panel.html")) return;
  respond({displayName:advertiserMatches(message) ? detectedAdvertiserName(message.pageId) : ""});
});

function archiveId(node) {
  return libraryId.exec(node.textContent.trim().replace(/\s+/g, " "))?.[1];
}

function createBadge(ad, act) {
  const header = document.createElement("div");
  header.className = badgeClass;
  header.dataset.status = ad.status;
  const top = document.createElement("div");
  const extra = document.createElement("div");
  const status = document.createElement("strong");
  status.textContent = ad.statusText;
  if (ad.reason) status.title = ad.reason;
  top.append(status);
  const info = document.createElement("span");
  info.setAttribute("role","status");
  if (ad.bookmark !== null) {
    const save = document.createElement("button");
    save.type = "button";
    save.textContent = ad.bookmark ? "★" : "☆";
    save.setAttribute("aria-label",ad.bookmark ? "Remove saved ad" : "Save ad");
    save.setAttribute("aria-pressed",String(ad.bookmark));
    save.onclick = event => {
      event.preventDefault();
      save.disabled = true;
      act("save",ad.id,0,()=>{
        save.disabled = false;
        info.textContent = "Could not update saved ads";
      });
    };
    top.append(save);
  }

  if (ad.assets.length) {
    const picker = document.createElement("select");
    picker.setAttribute("aria-label","Creative file");
    ad.assets.forEach((kind,index) => picker.add(new Option(kind+" "+(index+1),String(index))));
    if (ad.assets.length > 1) top.append(picker);
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "Download";
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      button.disabled = true;
      info.textContent = "Starting…";
      act("download",ad.id,Number(picker.value || "0"), result => {
        button.disabled = false;
        info.textContent = result.error ? "Download unavailable" : "Download started";
      });
    };
    top.append(button);
  }
  top.append(info);
  for (const text of [ad.destination,ad.format]) {
    if (!text) continue;
    const chip = document.createElement("span");
    chip.textContent = text;
    extra.append(chip);
  }
  header.addEventListener("click", event=>event.stopPropagation());
  header.append(top);
  if (extra.childElementCount) header.append(extra);
  return header;
}

function cardFor(node) {
  for (let card = node, depth = 0; card && depth < 10; card = card.parentElement, depth++) {
    if (!card.matches("div,article,[role=article]")) continue;
    if (card.matches("article,[role=article]") ||
        [...card.querySelectorAll("a,button,[role=button]")].some(action => details.test(action.textContent.trim()))) {
      if (card.querySelectorAll("article,[role=article]").length > 1) return null;
      return card;
    }
  }
  return null;
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== "mbr-library" || port.sender?.url !== chrome.runtime.getURL("panel.html")) return;
  disconnectBadges?.();
  const mounted = new Map();
  const pending = new Map();
  let context;
  let ads = new Map();
  let timer;
  let nextRequest = 0;

  function clear(card) {
    mounted.get(card)?.header.remove();
    card.classList.remove(cardClass);
    mounted.delete(card);
  }

  function render() {
    if (!context || !advertiserMatches(context)) {
      for (const card of mounted.keys()) clear(card);
      return;
    }
    const candidates = new Map();
    const tree = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (tree.nextNode()) {
      const node = tree.currentNode;
      const raw = node.textContent;
      if (!/Library ID|bibliothèque/i.test(raw)) continue;
      const label = node.parentElement;
      if (!label || label.closest("."+badgeClass+",script,style")) continue;
      const id = archiveId(label) || (label.parentElement && archiveId(label.parentElement));
      if (!id) continue;
      const card = cardFor(label);
      if (!card) continue;
      const previous = candidates.get(card);
      candidates.set(card, previous === undefined || previous === id ? id : null);
    }
    for (const [card, {id, header, ad}] of mounted) {
      if (candidates.get(card) !== id || ads.get(id) !== ad || header.parentElement !== card) clear(card);
    }
    for (const [card,id] of candidates) {
      const ad = ads.get(id);
      if (!ad || mounted.has(card)) continue;
      const header = createBadge(ad,(type,adId,asset,done)=>{
        if (!advertiserMatches(context) || !card.isConnected ||
            ![...card.querySelectorAll("span,div")].some(node=>archiveId(node) === adId)) {
          done({error:"stale"});
          return;
        }
        const requestId = ++nextRequest;
        pending.set(requestId,done);
        port.postMessage({type, adId, asset, requestId});
      });
      mounted.set(card,{id,header,ad});
      card.classList.add(cardClass);
      card.prepend(header);
    }
  }

  function schedule() {
    if (timer !== undefined) return;
    timer = setTimeout(() => {timer = undefined; render();},220);
  }
  const observer = new MutationObserver(records=>{
    if (records.some(record=>!record.target.parentElement?.closest("."+badgeClass) &&
      (record.type === "characterData" ||
      [...record.addedNodes,...record.removedNodes].some(node=>!(node instanceof Element && node.classList.contains(badgeClass)))))) schedule();
  });
  function cleanup() {
    clearTimeout(timer);
    observer.disconnect();
    window.removeEventListener("popstate",schedule);
    pending.clear();
    for (const card of mounted.keys()) clear(card);
    if (disconnectBadges === cleanup) disconnectBadges = undefined;
  }
  disconnectBadges = cleanup;
  port.onDisconnect.addListener(cleanup);
  port.onMessage.addListener(message=>{
    if (disconnectBadges !== cleanup) return;
    if (message.type === "download-result") {
      pending.get(message.requestId)?.(message);
      pending.delete(message.requestId);
    } else if (message.type === "badges") {
      context = message.context;
      ads = new Map(message.ads.map(ad=>[ad.id,ad]));
      observer.observe(document.body,{subtree:true,childList:true,characterData:true});
      window.addEventListener("popstate",schedule);
      render();
    }
  });
});
