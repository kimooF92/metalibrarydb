import { useState } from "react";
import { ArrowUpRight, Bookmark, ChevronDown, ChevronsUpDown, ChevronUp, Copy, Image as ImageIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ScriptCard } from "@/lib/script-library";
import { scriptSortFields, type ScriptSortDirection, type ScriptSortField } from "@/lib/script-library-filters";
import { cn } from "@/lib/utils";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function Thumbnail({ productImageUrl, thumbnailUrl }: Pick<ScriptCard, "productImageUrl" | "thumbnailUrl">) {
  const [failed, setFailed] = useState<string[]>([]);
  const source = [productImageUrl, thumbnailUrl].find((url) => url && !failed.includes(url));
  return <div className="flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-muted text-muted-foreground">
    {source ? (
      // eslint-disable-next-line @next/next/no-img-element -- Product and ad CDN hosts vary by listing.
      <img src={source} alt="" width={44} height={44} loading="lazy" decoding="async" referrerPolicy="no-referrer"
        className="size-full object-cover" onError={() => setFailed((current) => [...current, source])} />
    ) : <ImageIcon className="size-4" aria-hidden="true" />}
  </div>;
}

type RowActions = {
  open: (id: string, trigger: HTMLButtonElement) => void;
  save: (item: ScriptCard) => Promise<void>;
  copy: (id: string) => void;
};

type RowSelection = {
  ids: ReadonlySet<string>;
  toggle: (id: string, checked: boolean) => void;
  toggleAll: (checked: boolean) => void;
};

type TableSort = {
  field: ScriptSortField;
  direction: ScriptSortDirection;
  change: (field: ScriptSortField) => void;
};

function SortHeader({ field, sort, label, className }: {
  field: ScriptSortField;
  sort: TableSort;
  label: string;
  className?: string;
}) {
  const active = sort.field === field;
  const Arrow = active ? (sort.direction === "asc" ? ChevronUp : ChevronDown) : ChevronsUpDown;
  return <TableHead role="columnheader" className={cn("px-1.5 max-lg:w-auto max-lg:p-0", className)}
    aria-sort={active ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}>
    <Button type="button" variant="ghost" size="xs" className="px-0 text-[10px] uppercase tracking-wider max-lg:h-8 max-lg:px-1"
      aria-label={`Sort by ${scriptSortFields[field]}`} onClick={() => sort.change(field)}>
      {label}<Arrow className={cn("size-3", active ? "text-indigo-600 dark:text-indigo-400" : "opacity-50")} aria-hidden="true" />
    </Button>
  </TableHead>;
}

function ScriptRow({ item, actions, copyingId, selection }: {
  item: ScriptCard;
  actions: RowActions;
  copyingId: string | null;
  selection: RowSelection;
}) {
  const [saving, setSaving] = useState(false);
  const product = item.productTitle || item.title || item.brand || "Ad creative";
  const tier = item.winnerTier.replace(/^./, (letter) => letter.toUpperCase());
  const preview = item.scriptPreview;
  const copyLabel = copyingId === item.id ? "Copying script" : "Copy script";
  const selected = selection.ids.has(item.id);
  const transcribedDate = dateFormat.format(new Date(item.transcribedAt));

  return <TableRow role="row" className={cn(
    "grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] gap-3 p-4 lg:table-row lg:p-0",
    selected ? "bg-indigo-500/5" : "hover:bg-slate-50 dark:hover:bg-slate-900/50",
  )}>
    <TableCell role="cell" className="self-center p-0 lg:px-3 lg:py-2.5">
      <Checkbox aria-label={`Select ${product}`} checked={selected} onCheckedChange={(checked) => selection.toggle(item.id, checked)} />
    </TableCell>
    <TableCell role="cell" className="col-span-2 min-w-0 p-0 lg:px-3 lg:py-2.5">
      <div className="flex items-center gap-3">
        <Thumbnail productImageUrl={item.productImageUrl} thumbnailUrl={item.thumbnailUrl} />
        <div className="min-w-0">
          <div dir="auto" title={product} className="line-clamp-2 break-words font-semibold">{product}</div>
          {item.brand && item.brand !== product && <div className="truncate text-xs text-muted-foreground">{item.brand}</div>}
          <time dateTime={item.transcribedAt} className="block text-[11px] text-muted-foreground lg:hidden">
            <span className="sr-only">Transcribed </span>{transcribedDate}
          </time>
        </div>
      </div>
    </TableCell>
    <TableCell role="cell" className="col-span-3 min-w-0 p-0 lg:px-3 lg:py-2.5">
      <p dir="auto" title={preview ?? undefined} className="line-clamp-2 break-words font-medium">{preview || "Transcript unavailable"}</p>
      {item.tags.length > 0 && <div className="mt-1 flex flex-wrap gap-1 text-[10px] text-muted-foreground">
        {item.tags.map((tag) => <span key={tag} className="max-w-full break-words rounded border border-border bg-muted px-1.5">{tag}</span>)}
      </div>}
    </TableCell>
    <TableCell role="cell" className="col-span-2 min-w-0 p-0 lg:px-2.5 lg:py-2.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="rounded bg-indigo-500/10 px-1.5 py-0.5 font-semibold text-indigo-700 dark:text-indigo-300" aria-label={`${tier}, score ${item.winnerScore}`}>
          {tier} · {item.winnerScore}
        </span>
        {item.isBreakout && <span className="font-medium text-amber-700 dark:text-amber-400">Breakout</span>}
      </div>
      <p className="mt-1 tabular-nums text-muted-foreground lg:hidden" title={`Snapshot ${new Date(item.metricsAt).toLocaleDateString()}`}>
        {item.daysRunning}d running
      </p>
    </TableCell>
    <TableCell role="cell" className="hidden px-2.5 tabular-nums text-muted-foreground lg:table-cell"
      title={`Snapshot ${new Date(item.metricsAt).toLocaleDateString()}`}>
      {item.daysRunning}
    </TableCell>
    <TableCell role="cell" className="hidden px-2.5 text-muted-foreground lg:table-cell">
      <time dateTime={item.transcribedAt}>{transcribedDate}</time>
    </TableCell>
    <TableCell role="cell" className="self-center p-0 lg:px-2 lg:py-2.5">
      <div className="flex items-center justify-end gap-0.5">
        <Button type="button" variant="ghost" size="icon" title={copyLabel} aria-label={copyLabel} disabled={copyingId !== null}
          onClick={() => actions.copy(item.id)}><Copy aria-hidden="true" /></Button>
        <Button type="button" variant="ghost" size="icon" title={item.saved ? "Remove from saved" : "Save script"} aria-label="Save script"
          aria-pressed={item.saved} disabled={saving} onClick={async () => {
            setSaving(true);
            try { await actions.save(item); } finally { setSaving(false); }
          }}><Bookmark aria-hidden="true" className={item.saved ? "fill-current text-indigo-600 dark:text-indigo-300" : undefined} /></Button>
        <Button type="button" variant="outline" disabled={saving} aria-label={`Open ${product}`}
          onClick={(event) => actions.open(item.id, event.currentTarget)}>Open <ArrowUpRight aria-hidden="true" /></Button>
      </div>
    </TableCell>
  </TableRow>;
}

export function ScriptLibraryTable({ items, actions, copyingId, selection, sort }: {
  items: ScriptCard[];
  actions: RowActions;
  copyingId: string | null;
  selection: RowSelection;
  sort: TableSort;
}) {
  const allSelected = items.every((item) => selection.ids.has(item.id));
  return <Table role="table" aria-label="Scripts" className="block lg:table lg:table-fixed">
    <TableHeader role="rowgroup" className="sticky top-0 z-10 block lg:table-header-group">
      <TableRow role="row" className="flex items-center gap-2 px-4 lg:table-row lg:p-0">
        <TableHead role="columnheader" className="w-10 px-3 max-lg:w-auto max-lg:p-0">
          <Checkbox aria-label="Select all rows on this page" title="Select all rows on this page" checked={allSelected}
            indeterminate={!allSelected && items.some((item) => selection.ids.has(item.id))}
            onCheckedChange={selection.toggleAll} />
        </TableHead>
        <TableHead role="columnheader" className="hidden w-[20%] px-3 lg:table-cell">Product / Brand</TableHead>
        <TableHead role="columnheader" className="hidden lg:table-cell">Script</TableHead>
        <SortHeader field="winnerScore" sort={sort} label="Score" className="w-[10%]" />
        <SortHeader field="daysRunning" sort={sort} label="Days" className="w-[7%]" />
        <SortHeader field="transcribedAt" sort={sort} label="Transcribed" className="w-[13%]" />
        <TableHead role="columnheader" className="hidden w-40 px-2 text-right lg:table-cell">Actions</TableHead>
      </TableRow>
    </TableHeader>
    <TableBody role="rowgroup" className="block lg:table-row-group">
      {items.map((item) => <ScriptRow key={item.id} item={item} actions={actions} copyingId={copyingId} selection={selection} />)}
    </TableBody>
  </Table>;
}
