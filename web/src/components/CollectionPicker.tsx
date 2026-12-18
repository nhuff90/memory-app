import { useId, useRef, useState } from "react";
import { keywordKey } from "../../../shared/keywords";
import type { KeywordUsage } from "../../../shared/types";
import { collectionCountLabel, collectionEntries, quickCollections, type CollectionSort } from "../lib/collections";

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500";

/** An inline disclosure keeps memory search reachable and uses ordinary Tab/Enter keyboard navigation. */
export function CollectionPicker({ vocabulary, fresh, error, showOutdated, keyword, onSelect }: {
  vocabulary: readonly KeywordUsage[];
  fresh: boolean;
  error: string | null;
  showOutdated: boolean;
  keyword: string | null;
  onSelect: (keyword: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<CollectionSort>("most-used");
  const toggle = useRef<HTMLButtonElement>(null);
  const id = useId();
  const available = collectionEntries(vocabulary, { showOutdated });
  const quick = quickCollections(vocabulary);
  const entries = collectionEntries(vocabulary, { showOutdated, query, sort });
  if (available.length === 0) return null;

  function close() {
    setOpen(false);
    setQuery("");
    toggle.current?.focus();
  }

  function select(entry: KeywordUsage) {
    onSelect(entry.keyword);
    close();
  }

  return (
    <div className="mt-3 min-w-0" onKeyDown={(event) => {
      if (open && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
      <div className="flex min-w-0 items-center gap-2">
        <button
          ref={toggle}
          type="button"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={() => { setOpen(!open); setQuery(""); }}
          className={`min-h-11 shrink-0 rounded-xl px-2 text-sm font-semibold text-indigo-700 dark:text-indigo-300 ${focus}`}
        >
          Collections <span aria-hidden="true">{open ? "−" : "+"}</span>
        </button>
        <div role="group" aria-label="Frequent collections" className="flex min-w-0 gap-2 overflow-x-auto py-1">
          {quick.map((entry) => (
            <button
              key={entry.key}
              type="button"
              aria-pressed={keyword !== null && keywordKey(keyword) === entry.key}
              aria-label={`${entry.keyword}, ${collectionCountLabel(entry, fresh)}`}
              title={entry.keyword}
              onClick={() => select(entry)}
              className={`flex min-h-11 max-w-40 shrink-0 items-center gap-2 rounded-xl bg-white px-3 text-sm ring-1 ring-stone-200 aria-pressed:bg-indigo-100 dark:bg-stone-900 dark:ring-stone-700 dark:aria-pressed:bg-indigo-950 ${focus}`}
            >
              <span className="truncate">{entry.keyword}</span>
              <span className="shrink-0 text-xs text-stone-500 dark:text-stone-400">{entry.count}{fresh ? "" : "*"}</span>
            </button>
          ))}
        </div>
      </div>
      {!fresh && <p className="px-2 text-xs text-stone-500 dark:text-stone-400">{error ? "Couldn’t refresh collections. " : "Refreshing collections. "}Last-known counts{quick.length > 0 ? " (*)" : ""}.</p>}
      {open && (
        <div id={id} role="region" aria-label="Choose a collection" className="mt-2 rounded-2xl bg-white p-3 ring-1 ring-stone-200 dark:bg-stone-900 dark:ring-stone-800">
          <p className="mb-2 text-xs text-stone-500 dark:text-stone-400">Saved custom keywords. Counts include all active memories, before other filters.</p>
          <input
            type="search"
            aria-label="Find a collection"
            placeholder="Find a collection"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className={`min-h-11 w-full rounded-xl bg-stone-100 px-3 text-base dark:bg-stone-800 ${focus}`}
          />
          <div role="group" aria-label="Sort collections" className="my-2 flex gap-2">
            {([ ["most-used", "Most used"], ["az", "A–Z"] ] as const).map(([value, label]) => (
              <button key={value} type="button" aria-pressed={sort === value} onClick={() => setSort(value)}
                className={`min-h-11 rounded-xl px-3 text-sm aria-pressed:bg-indigo-100 aria-pressed:text-indigo-800 dark:aria-pressed:bg-indigo-950 dark:aria-pressed:text-indigo-200 ${focus}`}>
                {label}
              </button>
            ))}
          </div>
          <ul className="max-h-56 space-y-1 overflow-y-auto overscroll-contain p-1">
            {entries.map((entry) => (
              <li key={entry.key}>
                <button type="button" onClick={() => select(entry)} aria-pressed={keyword !== null && keywordKey(keyword) === entry.key}
                  className={`min-h-11 w-full rounded-xl px-3 py-2 text-left hover:bg-stone-100 aria-pressed:bg-indigo-100 dark:hover:bg-stone-800 dark:aria-pressed:bg-indigo-950 ${focus}`}>
                  <span className="block text-sm font-medium [overflow-wrap:anywhere]">{entry.keyword}</span>
                  <span className="block text-xs text-stone-500 dark:text-stone-400">{collectionCountLabel(entry, fresh)}</span>
                </button>
              </li>
            ))}
          </ul>
          {entries.length === 0 && <p role="status" className="p-2 text-sm text-stone-500 dark:text-stone-400">No matching collections.</p>}
        </div>
      )}
    </div>
  );
}
