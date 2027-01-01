"use client";

import { useEffect, useState } from "react";
import { Bookmark, FileText, Search } from "lucide-react";
import { useWorkspace } from "@/components/workspace-context";
import { Button } from "@/components/ui/button";
import type { ScriptCard } from "@/lib/script-library";
import { hookTypes, scriptAngles, scriptFormats, winnerTiers } from "@/lib/script-taxonomy";
import { ScriptDrawer } from "./script-drawer";

type Results = { items: ScriptCard[]; nextCursor: string | null };
const filters = [
  { key: "winnerTier", label: "Winner tier", options: winnerTiers },
  { key: "hookType", label: "Hook type", options: hookTypes },
  { key: "format", label: "Format", options: scriptFormats },
  { key: "angle", label: "Angle", options: scriptAngles },
  { key: "classificationStatus", label: "Classification", options: ["pending", "processing", "completed", "failed"] },
] as const;

function display(value: string) {
  return value.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase());
}

function LibraryResults({ workspaceId }: { workspaceId: string }) {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [criteria, setCriteria] = useState<Record<string, string>>({});
  const [page, setPage] = useState<Results | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  const params = new URLSearchParams(Object.entries(criteria).filter(([, value]) => value));
  if (query.length >= 3) params.set("q", query);
  const queryString = params.toString();

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/scripts?${queryString}`, { headers: { "x-workspace-id": workspaceId }, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not load the Script Library.");
        const result: Results = await response.json();
        if (!controller.signal.aborted) setPage(result);
      }).catch((failure: Error) => {
        if (!controller.signal.aborted) setError(failure.message);
      });
    return () => controller.abort();
  }, [queryString, workspaceId]);

  function changeFilter(key: string, value: string) {
    setPage(null);
    setError("");
    setCriteria((current) => ({ ...current, [key]: value }));
  }

  async function loadMore() {
    const current = page;
    if (!current?.nextCursor || loadingMore) return;
    const next = new URLSearchParams(queryString);
    next.set("cursor", current.nextCursor);
    setLoadingMore(true);
    setError("");
    try {
      const response = await fetch(`/api/scripts?${next}`, { headers: { "x-workspace-id": workspaceId } });
      if (!response.ok) throw new Error("Could not load more scripts.");
      const result: Results = await response.json();
      setPage((previous) => previous?.nextCursor === current.nextCursor ? {
        items: [...previous.items, ...result.items.filter((item) => !previous.items.some(({ id }) => id === item.id))],
        nextCursor: result.nextCursor,
      } : previous);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not load more scripts.");
    } finally {
      setLoadingMore(false);
    }
  }

  return <>
    <div className="mt-6 flex flex-wrap gap-2">
      <label className="flex min-w-56 flex-1 items-center gap-2 rounded-lg border px-3">
        <Search size={17} aria-hidden="true" />
        <input aria-label="Search hooks and summaries" placeholder="Search hooks and summaries" value={search} maxLength={120}
          onChange={(event) => setSearch(event.target.value)} className="w-full bg-transparent py-2 text-sm outline-none" />
      </label>
      {filters.map(({ key, label, options }) => <select key={key} aria-label={label}
        className="rounded-lg border bg-white px-2 py-2 text-sm dark:bg-slate-950" value={criteria[key] ?? ""}
        onChange={(event) => changeFilter(key, event.target.value)}>
        <option value="">{label}</option>
        {options.map((value) => <option key={value} value={value}>{display(value)}</option>)}
      </select>)}
      <Button variant={criteria.saved ? "default" : "outline"} aria-pressed={Boolean(criteria.saved)}
        onClick={() => changeFilter("saved", criteria.saved ? "" : "true")}><Bookmark size={15} /> Saved</Button>
    </div>
    <form className="mt-2 flex flex-wrap items-end gap-2 text-sm" onSubmit={(event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      const next = Object.fromEntries(["language", "category", "tag"].map((key) => [key, String(form.get(key) ?? "").trim()]));
      if (Object.entries(next).some(([key, value]) => value !== (criteria[key] ?? ""))) {
        setPage(null);
        setError("");
        setCriteria((current) => ({ ...current, ...next }));
      }
    }}>
      {[["language", "Language code", 10], ["category", "Product category", 100], ["tag", "Tag", 40]].map(([key, label, max]) =>
        <input key={key} name={String(key)} aria-label={String(label)} placeholder={String(label)} maxLength={Number(max)}
          className="max-w-36 rounded-lg border bg-transparent p-2" />)}
      <label className="flex items-center gap-2 p-2"><input type="checkbox" checked={criteria.breakout === "true"} onChange={(event) => changeFilter("breakout", event.target.checked ? "true" : "")} /> Breakout</label>
      <Button variant="outline" type="submit">Apply filters</Button>
    </form>
    {search.trim().length > 0 && search.trim().length < 3 && <p className="mt-2 text-sm text-slate-500">Enter at least 3 characters to search.</p>}
    {error && <p role="alert" className="mt-4 text-sm text-red-600 dark:text-red-400">{error}</p>}
    {!page && !error && <p role="status" className="mt-6 text-sm text-slate-500">Loading scripts…</p>}
    {page?.items.length === 0 && <p className="mt-6 text-sm text-slate-500">No scripts matched these filters.</p>}
    <div className="mt-5 grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
      {page?.items.map((item) => <button key={item.id} onClick={() => setSelected(item.id)}
        className="rounded-xl border bg-white p-4 text-left shadow-sm hover:border-indigo-500 focus-visible:outline-2 focus-visible:outline-indigo-500 dark:bg-slate-950">
        <div className="flex items-start justify-between gap-2">
          <span className="text-xs font-medium text-slate-500">{item.brand || "Ad creative"}</span>
          <span className="whitespace-nowrap rounded-full bg-indigo-50 px-2 py-1 text-xs font-semibold text-indigo-700 dark:bg-indigo-950 dark:text-indigo-200">
            {display(item.winnerTier)} · {item.winnerScore}
          </span>
        </div>
        <p dir="auto" className="mt-2 line-clamp-2 font-semibold">{item.hook || item.title || "Open transcript"}</p>
        {item.summary && <p dir="auto" className="mt-2 line-clamp-3 text-sm text-slate-600 dark:text-slate-300">{item.summary}</p>}
        <p className="mt-3 flex flex-wrap items-center gap-2 text-xs text-slate-500">
          {item.saved && <Bookmark size={13} aria-label="Saved" />}
          {item.classificationStatus !== "completed" && <span>{display(item.classificationStatus)}</span>}
          {item.format && <span>{display(item.format)}</span>}
          <span>{item.copies} copies</span>
          <span>Snapshot {new Date(item.metricsAt).toLocaleDateString()}</span>
        </p>
      </button>)}
    </div>
    {page?.nextCursor && <Button variant="outline" className="mt-5" disabled={loadingMore} onClick={loadMore}>{loadingMore ? "Loading…" : "Load more"}</Button>}
    {selected && <ScriptDrawer key={selected} id={selected} workspaceId={workspaceId}
      onClose={() => setSelected(null)} onCuration={(change) => setPage((current) => current && {
        ...current,
        items: current.items.flatMap((item) => item.id !== change.id ? [item]
          : criteria.saved && !change.saved ? [] : [{ ...item, saved: change.saved, tags: change.tags }]),
      })} />}
  </>;
}

export function ScriptLibrary() {
  const { activeWorkspace } = useWorkspace();
  return <main className="mx-auto w-full max-w-7xl p-4 md:p-8">
    <h1 className="flex items-center gap-3 text-2xl font-semibold"><FileText aria-hidden="true" /> Script Library</h1>
    {activeWorkspace ? <LibraryResults key={activeWorkspace.id} workspaceId={activeWorkspace.id} />
      : <p className="mt-6 text-sm text-slate-500">Loading workspace…</p>}
  </main>;
}
