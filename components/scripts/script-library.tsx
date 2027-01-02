"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useToast } from "@/components/toast-context";
import { useWorkspace } from "@/components/workspace-context";
import { Button } from "@/components/ui/button";
import { SelectMenu } from "@/components/ui/select-menu";
import { Skeleton } from "@/components/ui/skeleton";
import type { ScriptCard, ScriptTranscript } from "@/lib/script-library";
import { retiredScriptFilters, scriptFilterFields, scriptFilters, type ScriptSortDirection, type ScriptSortField } from "@/lib/script-library-filters";
import { ScriptDrawer } from "./script-drawer";
import { ScriptExportMenu } from "./script-export-menu";
import { ScriptLibraryTable } from "./script-library-table";
import { ScriptLibraryToolbar } from "./script-library-toolbar";

type Results = { items: ScriptCard[]; previousCursor: string | null; nextCursor: string | null };
type Curation = Pick<ScriptCard, "id" | "saved" | "tags">;

function pageScope(query: string) {
  const params = new URLSearchParams(query);
  params.delete("sortBy");
  params.delete("sortDir");
  return params.toString();
}

function ScriptResults({ workspaceId, query, onCursor, sort }: {
  workspaceId: string;
  query: string;
  onCursor: (cursor: string) => void;
  sort: { field: ScriptSortField; direction: ScriptSortDirection; change: (field: ScriptSortField) => void };
}) {
  const { showToast } = useToast();
  const [page, setPage] = useState<(Results & { query: string }) | null>(null);
  const [failedQuery, setFailedQuery] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [copyingId, setCopyingId] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const copyRequest = useRef<AbortController | null>(null);
  const drawerTrigger = useRef<HTMLButtonElement | null>(null);
  const resultsRegion = useRef<HTMLElement>(null);
  const rowsRegion = useRef<HTMLDivElement>(null);
  const displayedPageScope = useRef<string | null>(null);
  const filters = new URLSearchParams(query);
  const hasCursor = filters.has("cursor");
  const currentPage = page?.query === query;
  const error = failedQuery === query;
  const selectedRows = page?.items.flatMap(({ id }) => selectedIds.has(id) ? [id] : []) ?? [];
  const selectedCount = selectedRows.length;

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/scripts?${query}`, { headers: { "x-workspace-id": workspaceId }, signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Could not load scripts.");
        const result: Results = await response.json();
        if (controller.signal.aborted) return;
        const scope = pageScope(query);
        const changedPage = scope !== displayedPageScope.current;
        if (changedPage && rowsRegion.current) rowsRegion.current.scrollTop = 0;
        displayedPageScope.current = scope;
        setSelectedIds((current) => new Set(changedPage ? [] : result.items.filter(({ id }) => current.has(id)).map(({ id }) => id)));
        setPage({ ...result, query });
        setFailedQuery(null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailedQuery(query);
      });
    return () => controller.abort();
  }, [query, workspaceId, attempt]);

  useEffect(() => () => copyRequest.current?.abort(), []);

  function toggleRow(id: string, checked: boolean) {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function togglePage(checked: boolean) {
    setSelectedIds(new Set(checked ? page?.items.map(({ id }) => id) : []));
  }

  function applyCuration(change: Curation) {
    setPage((current) => {
      if (!current) return current;
      const filter = new URLSearchParams(current.query).get("saved");
      return {
        ...current,
        items: current.items.flatMap((item) => {
          if (item.id !== change.id) return [item];
          if (filter && change.saved !== (filter === "true")) return [];
          return [{ ...item, saved: change.saved, tags: change.tags }];
        }),
      };
    });
  }

  async function save(item: ScriptCard) {
    try {
      const response = await fetch(`/api/scripts/${item.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "x-workspace-id": workspaceId },
        body: JSON.stringify({ saved: !item.saved }),
      });
      if (!response.ok) throw new Error("Save failed");
      const result: Curation = await response.json();
      applyCuration(result);
      showToast({ type: "success", title: result.saved ? "Script saved" : "Script removed from saved" });
    } catch {
      showToast({ type: "error", title: "Could not update the saved script", message: "Try again." });
    }
  }

  async function copy(id: string) {
    if (copyRequest.current) return;
    const clipboard = navigator.clipboard;
    if (!clipboard) {
      showToast({ type: "error", title: "Clipboard access is unavailable" });
      return;
    }
    const controller = new AbortController();
    copyRequest.current = controller;
    setCopyingId(id);
    const unavailable = "This script has no transcript text to copy.";
    try {
      const transcript = fetch(`/api/scripts/${id}?view=transcript`, {
        headers: { "x-workspace-id": workspaceId }, signal: controller.signal,
      }).then(async (response) => {
        if (!response.ok) throw new Error("Transcript request failed");
        const { fullText, isTruncated }: ScriptTranscript = await response.json();
        if (!fullText?.trim()) throw new Error(unavailable);
        controller.signal.throwIfAborted();
        return { fullText, isTruncated };
      });
      // Start the clipboard write during the click so browsers that require user activation can authorize it.
      const write = typeof ClipboardItem === "function" && typeof clipboard.write === "function"
        ? clipboard.write([new ClipboardItem({
          "text/plain": transcript.then(({ fullText }) => new Blob([fullText], { type: "text/plain" })),
        })])
        : transcript.then(({ fullText }) => clipboard.writeText(fullText));
      const [{ isTruncated }] = await Promise.all([transcript, write]);
      if (!controller.signal.aborted) {
        showToast(isTruncated
          ? { type: "warning", title: "Available transcript copied", message: "The source transcript is truncated." }
          : { type: "success", title: "Script copied" });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        showToast(error instanceof Error && error.message === unavailable
          ? { type: "info", title: "No transcript to copy" }
          : { type: "error", title: "Could not copy the script", message: "Try again." });
      }
    } finally {
      copyRequest.current = null;
      if (!controller.signal.aborted) setCopyingId(null);
    }
  }

  return <>
    <section ref={resultsRegion} tabIndex={-1} aria-label="Script results" aria-busy={!currentPage && !error}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs dark:border-slate-800/80 dark:bg-slate-950/40">
      {error && <div className="flex items-center gap-3 p-4">
        <p role="alert" className="text-sm text-destructive">Could not load scripts.</p>
        <Button type="button" variant="outline" onClick={() => { setFailedQuery(null); setAttempt(attempt + 1); }}>Retry</Button>
        {hasCursor && <Button type="button" variant="ghost" onClick={() => onCursor("")}>Back to first page</Button>}
      </div>}
      {!page && !error && <div role="status" className="space-y-2 p-4">
        <span className="sr-only">Loading scripts…</span>
        {[0, 1, 2].map((row) => <Skeleton key={row} className="h-9 w-full" />)}
      </div>}
      {page && (page.items.length ? <div ref={rowsRegion} role="region" aria-label="Script rows" tabIndex={0}
        className="relative min-h-0 flex-1 overflow-auto overscroll-contain">
        <ScriptLibraryTable items={page.items} copyingId={copyingId} sort={sort}
          selection={{ ids: selectedIds, toggle: toggleRow, toggleAll: togglePage }} actions={{
          open: (id, trigger) => { drawerTrigger.current = trigger; setSelected(id); },
          copy: (id) => { void copy(id); },
          save,
        }} />
      </div> : <div className="flex-1 space-y-2 p-6">
        <p className="text-sm font-medium">{hasCursor ? "No scripts on this page." : "No scripts found."}</p>
        {currentPage && hasCursor && !page.previousCursor && !page.nextCursor
          ? <Button type="button" variant="outline" onClick={() => onCursor("")}>Back to first page</Button>
          : <p className="text-sm text-muted-foreground">Try changing your search or filters.</p>}
      </div>)}
      {page && <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-slate-200 bg-slate-50 px-4 py-2.5 dark:border-slate-800 dark:bg-slate-900/60">
        <div className="flex flex-wrap items-center gap-2">
          <p aria-live="polite" className="text-xs tabular-nums text-muted-foreground">
            {selectedCount ? `${selectedCount} selected` : `${page.items.length} ${page.items.length === 1 ? "script" : "scripts"} shown`}
          </p>
          {selectedCount > 0 && <Button type="button" variant="ghost" size="sm" onClick={() => togglePage(false)}>Clear selection</Button>}
          <ScriptExportMenu workspaceId={workspaceId} selectedIds={selectedRows} />
        </div>
        <nav aria-label="Script pages" className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={!currentPage || !page.previousCursor}
            onClick={() => { if (page.previousCursor) onCursor(page.previousCursor); }}><ChevronLeft aria-hidden="true" /> Previous</Button>
          <Button type="button" variant="outline" size="sm" disabled={!currentPage || !page.nextCursor}
            onClick={() => { if (page.nextCursor) onCursor(page.nextCursor); }}>Next <ChevronRight aria-hidden="true" /></Button>
        </nav>
      </footer>}
    </section>
    {selected && <ScriptDrawer key={selected} id={selected} workspaceId={workspaceId} onCuration={applyCuration} onClose={() => {
      setSelected(null);
      requestAnimationFrame(() => {
        const trigger = drawerTrigger.current;
        (trigger?.isConnected ? trigger : resultsRegion.current)?.focus({ preventScroll: true });
      });
    }} />}
  </>;
}

function updateLibraryUrl(changes: Record<string, string>, resetPage: boolean, workspaceId?: string) {
  const url = new URL(window.location.href);
  const changed = Object.entries(changes).some(([key, value]) => (url.searchParams.get(key) ?? "") !== value);
  if (!changed) return;
  for (const [key, value] of Object.entries(changes)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  if (resetPage) url.searchParams.delete("cursor");
  for (const key of retiredScriptFilters) url.searchParams.delete(key);
  if (workspaceId) url.searchParams.set("cursorWorkspace", workspaceId);
  else url.searchParams.delete("cursorWorkspace");
  window.history.pushState(null, "", url);
}

function LibraryResults({ workspaceId }: { workspaceId: string }) {
  const urlParams = useSearchParams();
  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const params = new URLSearchParams();
  const hasRetiredFilters = retiredScriptFilters.some((key) => urlParams.has(key));
  for (const [key, validator] of Object.entries(scriptFilterFields)) {
    const raw = urlParams.get(key);
    if (raw === null || raw === "") continue;
    if (key === "cursor" && (hasRetiredFilters || (urlParams.has("cursorWorkspace") && urlParams.get("cursorWorkspace") !== workspaceId))) continue;
    const validated = validator.safeParse(raw);
    if (validated.success) params.set(key, String(validated.data));
  }
  const updateFilters = useCallback((changes: Record<string, string>) => updateLibraryUrl(changes, true), []);
  const onCursor = (cursor: string) => {
    updateLibraryUrl({ cursor }, false, cursor ? workspaceId : undefined);
    resultsHeading.current?.focus({ preventScroll: true });
  };

  const limit = params.get("limit") ?? "25";
  const query = new URLSearchParams(params);
  query.set("limit", limit);
  const { sortBy, sortDir } = scriptFilters.parse(Object.fromEntries(query));
  const pageSizes = Array.from(new Set([25, 50, Number(limit)])).sort((a, b) => a - b)
    .map((size) => ({ value: String(size), label: `${size} rows` }));
  const request = query.toString();

  return <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3">
    <div className="flex shrink-0 flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 flex-1 basis-full md:basis-auto">
        <ScriptLibraryToolbar params={params} update={updateFilters} />
      </div>
      <SelectMenu label="Rows per page" value={limit} options={pageSizes} onChange={(size) => updateFilters({ limit: size })} />
    </div>
    <h2 ref={resultsHeading} tabIndex={-1} className="sr-only">Script results</h2>
    <ScriptResults workspaceId={workspaceId} query={request} onCursor={onCursor} sort={{
      field: sortBy,
      direction: sortDir,
      change: (field) => {
        updateFilters({ sortBy: field, sortDir: field === sortBy && sortDir === "desc" ? "asc" : "desc" });
      },
    }} />
  </div>;
}

export function ScriptLibrary() {
  const { activeWorkspace } = useWorkspace();
  const loading = <p className="mt-6 text-sm text-muted-foreground" role="status">Loading library…</p>;
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
    <header className="shrink-0 border-b border-slate-200 pb-2 dark:border-slate-800/40">
      <h1 className="text-base font-extrabold tracking-tight text-slate-900 dark:text-white">Script Library</h1>
    </header>
    <Suspense fallback={loading}>
      {activeWorkspace ? <LibraryResults key={activeWorkspace.id} workspaceId={activeWorkspace.id} /> : loading}
    </Suspense>
  </div>;
}
