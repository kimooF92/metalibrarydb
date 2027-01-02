"use client";

import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox";
import { Check, Minus } from "lucide-react";
import { cn } from "@/lib/utils";

export function Checkbox({ className, indeterminate, ...props }: CheckboxPrimitive.Root.Props) {
  const Indicator = indeterminate ? Minus : Check;
  return <CheckboxPrimitive.Root data-slot="checkbox" indeterminate={indeterminate} className={cn(
    "inline-flex size-4 shrink-0 cursor-pointer items-center justify-center rounded border border-input bg-background transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground data-indeterminate:border-primary data-indeterminate:bg-primary data-indeterminate:text-primary-foreground data-disabled:cursor-not-allowed data-disabled:opacity-50",
    className,
  )} {...props}>
    <CheckboxPrimitive.Indicator><Indicator className="size-3" aria-hidden="true" /></CheckboxPrimitive.Indicator>
  </CheckboxPrimitive.Root>;
}
