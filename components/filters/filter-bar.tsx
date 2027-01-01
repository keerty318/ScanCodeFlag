"use client";

import { SearchIcon, XIcon } from "lucide-react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import {
  LAST_USAGE_FILTERS,
  LAST_USAGE_LABELS,
  SORTS,
  SORT_LABELS,
  type FacetOptions,
} from "@/domain/dashboard/filters";
import { RISK_LEVELS } from "@/domain/models/common";
import { HEALTH_CLASSIFICATIONS } from "@/domain/models/feature-flag";
import { FINDING_STATUSES, FINDING_STATUS_LABELS } from "@/domain/models/finding";
import { HEALTH_LABELS, RISK_LABELS, formatDetectionMethod } from "@/lib/dashboard/labels";

const ANY = "__any";

export type FilterField =
  | "q"
  | "repository"
  | "branch"
  | "environment"
  | "classification"
  | "risk"
  | "score"
  | "lastUsage"
  | "language"
  | "method"
  | "status"
  | "sort";

interface FilterBarProps {
  fields: FilterField[];
  facets: FacetOptions;
  repositoryNames: Record<string, string>;
  /** Shown in the search box. */
  searchLabel?: string;
}

interface Option {
  value: string;
  label: string;
}

function FilterSelect({
  id,
  label,
  value,
  options,
  anyLabel,
  onChange,
}: {
  id: string;
  label: string;
  value: string | null;
  options: Option[];
  anyLabel?: string;
  onChange: (value: string | null) => void;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id} className="text-muted-foreground text-xs">
        {label}
      </Label>
      <Select value={value ?? ANY} onValueChange={(v) => onChange(v === ANY ? null : v)}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {anyLabel && <SelectItem value={ANY}>{anyLabel}</SelectItem>}
          {options.map((o) => (
            <SelectItem key={o.value} value={o.value}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/**
 * Filters and sorting stored in the URL (shareable, back-button friendly).
 * The server re-validates every parameter; this only builds the query string.
 */
export function FilterBar({ fields, facets, repositoryNames, searchLabel = "Search flag keys" }: FilterBarProps) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const [pending, startTransition] = useTransition();
  const [query, setQuery] = useState(params.get("q") ?? "");
  const [scoreMin, setScoreMin] = useState(params.get("scoreMin") ?? "");
  const [scoreMax, setScoreMax] = useState(params.get("scoreMax") ?? "");
  const has = (f: FilterField) => fields.includes(f);

  function update(changes: Record<string, string | null>) {
    const next = new URLSearchParams(params.toString());
    for (const [key, value] of Object.entries(changes)) {
      if (value === null || value === "") next.delete(key);
      else next.set(key, value);
    }
    next.delete("page");
    const qs = next.toString();
    startTransition(() => router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false }));
  }

  const active = [...params.keys()].filter((k) => k !== "page" && k !== "sort").length;
  const opts = (values: readonly string[], label: (v: string) => string = (v) => v): Option[] => values.map((v) => ({ value: v, label: label(v) }));

  return (
    <section aria-label="Filters" className="bg-card space-y-3 rounded-xl border p-3 sm:p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        {has("q") && (
          <form
            role="search"
            className="grid flex-1 gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              update({ q: query.trim() || null });
            }}
          >
            <Label htmlFor="filter-q" className="text-muted-foreground text-xs">
              {searchLabel}
            </Label>
            <div className="relative">
              <SearchIcon className="text-muted-foreground pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2" aria-hidden />
              <Input id="filter-q" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. checkout" className="h-8 pl-8" maxLength={100} />
            </div>
          </form>
        )}
        {has("sort") && (
          <div className="sm:w-56">
            <FilterSelect
              id="filter-sort"
              label="Sort by"
              value={params.get("sort") ?? "risk"}
              options={opts(SORTS, (s) => SORT_LABELS[s as (typeof SORTS)[number]])}
              onChange={(v) => update({ sort: v === "risk" ? null : v })}
            />
          </div>
        )}
        <div className="flex items-center gap-2 sm:pb-0.5">
          {pending && <Spinner className="text-muted-foreground" />}
          {active > 0 && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setQuery("");
                setScoreMin("");
                setScoreMax("");
                const sort = params.get("sort");
                startTransition(() => router.replace(sort ? `${pathname}?sort=${sort}` : pathname, { scroll: false }));
              }}
            >
              <XIcon aria-hidden /> Clear filters ({active})
            </Button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        {has("status") && (
          <FilterSelect
            id="filter-status"
            label="Status"
            value={params.get("status") ?? "actionable"}
            options={[
              { value: "actionable", label: "Needs attention" },
              { value: "all", label: "All statuses" },
              ...opts(FINDING_STATUSES, (s) => FINDING_STATUS_LABELS[s as (typeof FINDING_STATUSES)[number]]),
            ]}
            onChange={(v) => update({ status: v === "actionable" ? null : v })}
          />
        )}
        {has("repository") && (
          <FilterSelect
            id="filter-repository"
            label="Repository"
            value={params.get("repository")}
            anyLabel="All repositories"
            options={opts(facets.repositories, (id) => repositoryNames[id] ?? id)}
            onChange={(v) => update({ repository: v })}
          />
        )}
        {has("branch") && (
          <FilterSelect id="filter-branch" label="Branch" value={params.get("branch")} anyLabel="All branches" options={opts(facets.branches)} onChange={(v) => update({ branch: v })} />
        )}
        {has("environment") && (
          <FilterSelect
            id="filter-environment"
            label="Environment"
            value={params.get("environment")}
            anyLabel="All environments"
            options={opts(facets.environments)}
            onChange={(v) => update({ environment: v })}
          />
        )}
        {has("classification") && (
          <FilterSelect
            id="filter-classification"
            label="Classification"
            value={params.get("classification")}
            anyLabel="All classifications"
            options={opts(HEALTH_CLASSIFICATIONS, (c) => HEALTH_LABELS[c as (typeof HEALTH_CLASSIFICATIONS)[number]])}
            onChange={(v) => update({ classification: v })}
          />
        )}
        {has("risk") && (
          <FilterSelect
            id="filter-risk"
            label="Risk"
            value={params.get("risk")}
            anyLabel="Any risk"
            options={opts(RISK_LEVELS, (r) => RISK_LABELS[r as (typeof RISK_LEVELS)[number]])}
            onChange={(v) => update({ risk: v })}
          />
        )}
        {has("lastUsage") && (
          <FilterSelect
            id="filter-last-usage"
            label="Last usage"
            value={params.get("lastUsage") ?? "any"}
            options={opts(LAST_USAGE_FILTERS, (u) => LAST_USAGE_LABELS[u as (typeof LAST_USAGE_FILTERS)[number]])}
            onChange={(v) => update({ lastUsage: v === "any" ? null : v })}
          />
        )}
        {has("language") && (
          <FilterSelect id="filter-language" label="Language" value={params.get("language")} anyLabel="All languages" options={opts(facets.languages)} onChange={(v) => update({ language: v })} />
        )}
        {has("method") && (
          <FilterSelect
            id="filter-method"
            label="Detection method"
            value={params.get("method")}
            anyLabel="All methods"
            options={opts(facets.methods, formatDetectionMethod)}
            onChange={(v) => update({ method: v })}
          />
        )}
        {has("score") && (
          <form
            className="grid gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              update({ scoreMin: scoreMin || null, scoreMax: scoreMax || null });
            }}
          >
            <span className="text-muted-foreground text-xs font-medium" id="filter-score-label">
              Score range
            </span>
            <div className="flex items-center gap-1.5" role="group" aria-labelledby="filter-score-label">
              <Input
                aria-label="Minimum score"
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                value={scoreMin}
                onChange={(e) => setScoreMin(e.target.value)}
                onBlur={() => update({ scoreMin: scoreMin || null })}
                placeholder="0"
                className="h-8"
              />
              <span className="text-muted-foreground" aria-hidden>
                –
              </span>
              <Input
                aria-label="Maximum score"
                type="number"
                inputMode="numeric"
                min={0}
                max={100}
                value={scoreMax}
                onChange={(e) => setScoreMax(e.target.value)}
                onBlur={() => update({ scoreMax: scoreMax || null })}
                placeholder="100"
                className="h-8"
              />
            </div>
          </form>
        )}
      </div>
    </section>
  );
}
