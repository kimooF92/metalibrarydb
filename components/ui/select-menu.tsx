"use client";

import { Check, ChevronDown } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuRadioItemIndicator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export function SelectMenu({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const selected = options.find((option) => option.value === value)?.label;
  return <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
    <DropdownMenuTrigger render={<Button variant="outline" type="button" />} aria-label={selected ? `${label}: ${selected}` : label}>
      {selected ?? label}<ChevronDown aria-hidden="true" className="size-3 text-muted-foreground" />
    </DropdownMenuTrigger>
    <DropdownMenuContent className="w-max min-w-32" align="start">
      <DropdownMenuRadioGroup value={value} onValueChange={(selection) => {
        setOpen(false);
        onChange(selection);
      }}>
        {options.map((option) => <DropdownMenuRadioItem key={option.value} value={option.value} closeOnClick>
          <span className="size-3.5">
            <DropdownMenuRadioItemIndicator><Check aria-hidden="true" className="size-3.5" /></DropdownMenuRadioItemIndicator>
          </span>
          {option.label}
        </DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}
