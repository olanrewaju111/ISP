// Searchable option picker — the §38 captive-portal plan-picker pattern folded
// into a shared component for the wholesale-purchase and retail-sale dialogs
// (agent portal + staff console). Replaces the unsearchable <Select> dropdowns:
// a search input above a scrollable radiogroup of product rows, every
// whitespace-separated search term must hit (src/lib/option-search.ts).
//
// Honesty rules carried over from §38:
//  - the empty-search state says the truth ("No product matches … — clear the
//    search to see all N") instead of a blank box;
//  - when the selected option is currently filtered out of view, a summary
//    line names it — the buy/sell buttons below keep acting on the real
//    selection, so the user must be able to see it;
//  - with zero options the list box is not rendered at all — each dialog
//    renders its own "why it is empty" helper (retry / admin-set-price copy).
"use client";
import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { optionMatches, type PickerOption } from "@/lib/option-search";

export function SearchableOptionPicker({
  inputId, ariaLabel, options, value, onValueChange,
  placeholder = "Search products…", disabledPlaceholder, disabled = false,
  maxHeightClass = "max-h-48",
}: {
  inputId: string;
  /** A11y name for the search input and the option group. */
  ariaLabel: string;
  options: PickerOption[];
  value: string;
  onValueChange: (v: string) => void;
  placeholder?: string;
  /** Shown in a disabled input when the picker is not usable yet (e.g. "Select agent first"). */
  disabledPlaceholder?: string;
  disabled?: boolean;
  maxHeightClass?: string;
}) {
  const [q, setQ] = useState("");

  if (disabled) {
    // Not usable yet — a muted, non-interactive stub keeps the dialog layout
    // stable; the caller's helper lines explain what is needed to enable it.
    return <Input disabled value="" placeholder={disabledPlaceholder ?? placeholder} aria-label={ariaLabel} readOnly />;
  }

  const filtered = options.filter((o) => optionMatches(o, q));
  const selected = options.find((o) => o.value === value) ?? null;
  const selectedHidden = !!selected && !filtered.some((o) => o.value === value);

  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          id={inputId}
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={placeholder}
          className="pl-9"
          autoCorrect="off"
          spellCheck={false}
          aria-label={ariaLabel}
        />
      </div>
      {options.length > 0 && (
        <div
          role="radiogroup"
          aria-label={`${ariaLabel} — options`}
          className={cn("space-y-1.5 overflow-y-auto rounded-md border bg-background p-1.5", maxHeightClass)}
        >
          {filtered.length === 0 ? (
            <p className="px-2 py-3 text-sm text-muted-foreground">
              No product matches &ldquo;{q.trim()}&rdquo; — clear the search to see all {options.length} option{options.length === 1 ? "" : "s"}.
            </p>
          ) : (
            filtered.map((o) => {
              const isSel = o.value === value;
              return (
                <button
                  key={o.value}
                  type="button"
                  role="radio"
                  aria-checked={isSel}
                  onClick={() => onValueChange(o.value)}
                  className={cn(
                    "w-full rounded-lg border px-3 py-2 text-left transition-colors",
                    isSel
                      ? "border-emerald-600 bg-emerald-50 ring-1 ring-emerald-600"
                      : "border-border bg-white hover:bg-emerald-50/60",
                  )}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-sm font-medium">{o.title}</span>
                    {o.badge ? (
                      <Badge className={cn("shrink-0", isSel ? "bg-emerald-600 hover:bg-emerald-700" : "bg-slate-600 hover:bg-slate-700")}>
                        {o.badge}
                      </Badge>
                    ) : null}
                  </span>
                  {o.detail ? <span className="block text-xs text-muted-foreground">{o.detail}</span> : null}
                </button>
              );
            })
          )}
        </div>
      )}
      {selectedHidden && selected ? (
        <p className="text-xs text-muted-foreground">
          Selected: <b>{selected.title}</b>
          {selected.badge ? ` — ${selected.badge}` : ""} (hidden by the current search — clear it to see this row again).
        </p>
      ) : null}
    </div>
  );
}
