import { keywordKey } from "../../../shared/keywords";
import type { KeywordUsage } from "../../../shared/types";

export type CollectionSort = "most-used" | "az";

const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const byName = (a: KeywordUsage, b: KeywordUsage) =>
  compareText(a.key, b.key) || compareText(a.keyword, b.keyword);
const byUsage = (a: KeywordUsage, b: KeywordUsage) =>
  b.count - a.count || (b.lastAssignedAt ?? 0) - (a.lastAssignedAt ?? 0) || byName(a, b);

/** Counts already represent distinct active memories. Never sum duplicate vocabulary rows. */
export function collectionEntries(
  vocabulary: readonly KeywordUsage[],
  { showOutdated = false, query = "", sort = "most-used" }: {
    showOutdated?: boolean;
    query?: string;
    sort?: CollectionSort;
  } = {},
): KeywordUsage[] {
  const unique = new Map<string, KeywordUsage>();
  // The server supplies one saved spelling per key. Defensively choose a stable row if a cache has duplicates.
  for (const entry of [...vocabulary].sort(byUsage)) {
    const key = keywordKey(entry.key || entry.keyword);
    if (key && !unique.has(key)) unique.set(key, { ...entry, key });
  }
  const typed = keywordKey(query);
  return [...unique.values()]
    .filter((entry) => (showOutdated || entry.count > 0) && entry.key.includes(typed))
    .sort(sort === "az" ? byName : byUsage);
}

export function quickCollections(vocabulary: readonly KeywordUsage[]): KeywordUsage[] {
  return collectionEntries(vocabulary).slice(0, 4);
}

/** Count is global active usage, even when the view includes outdated memories or other filters. */
export function collectionCountLabel(entry: KeywordUsage, fresh: boolean): string {
  const usage = entry.count > 0 ? `${entry.count.toLocaleString()} active` : "Outdated only";
  return fresh ? usage : `Last known: ${usage}`;
}

/** Refresh spelling only with current evidence. Missing labels must never clear an exact scope. */
export function collectionFilterAfterRefresh(
  filter: string | null,
  vocabulary: readonly KeywordUsage[],
  fresh: boolean,
): string | null {
  if (filter === null || !fresh) return filter;
  return collectionEntries(vocabulary, { showOutdated: true })
    .find((entry) => entry.key === keywordKey(filter))?.keyword ?? filter;
}
