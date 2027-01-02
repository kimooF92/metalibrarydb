import { useEffect, useState } from "react";
import { Bookmark, Search, SlidersHorizontal, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger } from "@/components/ui/popover";
import { winnerTiers } from "@/lib/script-taxonomy";

const fields = [
  { key: "brand", label: "Brand", maxLength: 120 },
  { key: "product", label: "Product", maxLength: 120 },
  { key: "tag", label: "Tag", maxLength: 40 },
  { key: "minScore", label: "Minimum score", max: 100 },
  { key: "minCopies", label: "Minimum copies", max: 2147483647 },
  { key: "winnerTier", label: "Winner tier" },
  { key: "breakout", label: "Breakout" },
] as const;

const tiers = [{ value: "", label: "Any" }, ...winnerTiers.map((tier) => ({ value: tier, label: capitalize(tier) }))];
const breakoutOptions = [
  { value: "", label: "Any" }, { value: "true", label: "Yes" }, { value: "false", label: "No" },
];

function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function filterValue(key: string, value: string) {
  if (key === "breakout") return value === "true" ? "Yes" : "No";
  return key === "winnerTier" ? capitalize(value) : value;
}

export function ScriptLibraryToolbar({ params, update }: {
  params: URLSearchParams;
  update: (changes: Record<string, string>) => void;
}) {
  const query = params.get("q") ?? "";
  const [seenQuery, setSeenQuery] = useState(query);
  const [search, setSearch] = useState(query);
  const [filtersOpen, setFiltersOpen] = useState(false);
  if (query !== seenQuery) {
    setSeenQuery(query);
    if (search.trim() !== query) setSearch(query);
  }

  const term = search.trim();
  useEffect(() => {
    if (term === query || (term.length > 0 && term.length < 3)) return;
    const timer = window.setTimeout(() => update({ q: term }), 300);
    return () => window.clearTimeout(timer);
  }, [term, query, update]);

  const active = fields.flatMap(({ key, label }) => {
    const value = params.get(key);
    return value ? [{ key, label, value }] : [];
  });
  const saved = params.get("saved");

  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <form role="search" className="min-w-0 basis-full sm:min-w-56 sm:flex-1"
        onSubmit={(event) => { event.preventDefault(); if (term.length >= 3 || !term) update({ q: term }); }}>
        <InputGroup>
          <InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon>
          <InputGroupInput type="search" aria-label="Search hooks" placeholder="Search hooks" value={search} maxLength={120}
            onChange={(event) => setSearch(event.target.value)} />
        </InputGroup>
      </form>
      <Button type="button" variant={saved === "true" ? "secondary" : "outline"} aria-pressed={saved === "true"}
        onClick={() => update({ saved: saved === "true" ? "" : "true" })}><Bookmark aria-hidden="true" /> Saved</Button>
      <Popover open={filtersOpen} onOpenChange={setFiltersOpen}>
        <PopoverTrigger render={<Button type="button" variant="outline" />}>
          <SlidersHorizontal aria-hidden="true" /> Filters{active.length > 0 && ` (${active.length})`}
        </PopoverTrigger>
        <PopoverContent align="end" className="max-w-[calc(100vw-1rem)] max-h-[var(--available-height)] overflow-y-auto">
          <PopoverHeader><PopoverTitle>Script filters</PopoverTitle></PopoverHeader>
          <AdvancedFilters key={JSON.stringify(fields.map(({ key }) => params.get(key)))}
            params={params} onApply={(values) => { update(values); setFiltersOpen(false); }} />
        </PopoverContent>
      </Popover>
    </div>
    {term.length > 0 && term.length < 3 && <p className="text-xs text-muted-foreground">Enter at least 3 characters to search.</p>}
    {(active.length > 0 || query || saved) && <div aria-label="Active filters" className="flex flex-wrap items-center gap-1.5">
      {query && <FilterChip text={`Search: ${query}`} clear={() => { setSearch(""); update({ q: "" }); }} />}
      {saved && <FilterChip text={saved === "true" ? "Saved only" : "Unsaved only"} clear={() => update({ saved: "" })} />}
      {active.map(({ key, label, value }) => <FilterChip key={key} text={`${label}: ${filterValue(key, value)}`} clear={() => update({ [key]: "" })} />)}
      <Button type="button" variant="ghost" size="sm" onClick={() => {
        setSearch("");
        update({ q: "", saved: "", ...Object.fromEntries(fields.map(({ key }) => [key, ""])) });
      }}>Clear all</Button>
    </div>}
  </div>;
}

function FilterChip({ text, clear }: { text: string; clear: () => void }) {
  return <Button type="button" variant="secondary" size="sm" className="max-w-full" aria-label={`Remove ${text}`} onClick={clear}>
    <span className="truncate">{text}</span><X aria-hidden="true" />
  </Button>;
}

function AdvancedFilters({ params, onApply }: {
  params: URLSearchParams;
  onApply: (changes: Record<string, string>) => void;
}) {
  const [tier, setTier] = useState(params.get("winnerTier") ?? "");
  const [breakout, setBreakout] = useState(params.get("breakout") ?? "");
  return <form className="grid gap-3" aria-label="Script filters" onSubmit={(event) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    onApply({ ...Object.fromEntries([...data].map(([key, value]) => [key, String(value).trim()])), winnerTier: tier, breakout });
  }}>
    <div className="grid grid-cols-2 gap-2">
      {fields.map((field) => {
        if ("maxLength" in field) return <label key={field.key} className="col-span-2 grid gap-1 font-medium">
          {field.label}
          <Input name={field.key} defaultValue={params.get(field.key) ?? ""} maxLength={field.maxLength} />
        </label>;
        if ("max" in field) return <label key={field.key} className="grid min-w-0 gap-1 font-medium">
          {field.label}
          <Input name={field.key} type="number" min={0} max={field.max} defaultValue={params.get(field.key) ?? ""} />
        </label>;
        return null;
      })}
    </div>
    <FilterOptions label="Winner tier" value={tier} options={tiers} setValue={setTier} />
    <FilterOptions label="Breakout" value={breakout} options={breakoutOptions} setValue={setBreakout} />
    <Button type="submit" className="justify-self-start">Apply filters</Button>
  </form>;
}

function FilterOptions({ label, value, options, setValue }: {
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  setValue: (value: string) => void;
}) {
  return <fieldset className="space-y-1">
    <legend className="font-medium">{label}</legend>
    <div className="flex flex-wrap gap-1">
      {options.map((option) => <Button key={option.value} type="button" size="xs"
        variant={value === option.value ? "secondary" : "outline"} aria-pressed={value === option.value}
        onClick={() => setValue(option.value)}>{option.label}</Button>)}
    </div>
  </fieldset>;
}
