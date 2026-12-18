import { afterEach, describe, expect, it, vi } from "vitest";
import { keywordKey } from "../../../shared/keywords";
import type { KeywordUsage } from "../../../shared/types";
import { listMemories, searchMemories } from "../api";
import { collectionCountLabel, collectionEntries, collectionFilterAfterRefresh, quickCollections } from "./collections";
import { keywordFilterAfterRename, readVocabulary } from "./keywords";

const usage = (keyword: string, count: number, lastAssignedAt: number | null = null): KeywordUsage => ({
  keyword, key: keywordKey(keyword), count, lastAssignedAt,
});
const names = (entries: KeywordUsage[]) => entries.map((entry) => entry.keyword);

describe("collection browsing", () => {
  const vocabulary = [
    usage("Recipes", 8, 100), usage("Home", 4, 300), usage("Garden", 4, 200),
    usage("Art", 4, 200), usage("Travel", 1, 500), usage("Old maps", 0),
  ];

  it("offers at most four active labels ordered by count, assignment recency, then stable name", () => {
    expect(names(quickCollections(vocabulary))).toEqual(["Recipes", "Home", "Art", "Garden"]);
    expect(names(quickCollections([...vocabulary].reverse()))).toEqual(["Recipes", "Home", "Art", "Garden"]);
    expect(names(collectionEntries(vocabulary))).toEqual(["Recipes", "Home", "Art", "Garden", "Travel"]);
    expect(vocabulary[0]?.keyword).toBe("Recipes");
  });

  it("uses frequency and stable names when assignment times are missing", () => {
    expect(names(collectionEntries([usage("Zebra", 2), usage("Apple", 2), usage("Bear", 3)])))
      .toEqual(["Bear", "Apple", "Zebra"]);
    expect(names(collectionEntries([usage("Zebra", 2, 1), usage("Apple", 2)]))).toEqual(["Zebra", "Apple"]);
  });

  it("offers all labels through search and A–Z without changing saved spelling", () => {
    expect(names(collectionEntries(vocabulary, { sort: "az" }))).toEqual(["Art", "Garden", "Home", "Recipes", "Travel"]);
    expect(names(collectionEntries(vocabulary, { query: "  rE  " }))).toEqual(["Recipes"]);
    expect(names(collectionEntries(vocabulary, { query: "av" }))).toEqual(["Travel"]);
    expect(collectionEntries(vocabulary, { query: "missing" })).toEqual([]);
  });

  it("deduplicates normalized identities without summing active counts or merging similar names", () => {
    const duplicates = [usage("Home", 4, 100), usage("HOME", 4, 100), usage("Homework", 2), usage("House", 1)];
    const entries = collectionEntries(duplicates);
    expect(entries).toHaveLength(3);
    expect(entries.find((entry) => entry.key === "home")?.count).toBe(4);
    expect(collectionEntries([...duplicates].reverse())).toEqual(entries);
    expect(collectionEntries([usage("Home", 4), { ...usage("home", 4), key: " HOME " }])).toHaveLength(1);
  });

  it("shows outdated-only labels only with Show outdated and never in quick access", () => {
    expect(collectionEntries(vocabulary, { query: "maps" })).toEqual([]);
    expect(names(collectionEntries(vocabulary, { query: "maps", showOutdated: true }))).toEqual(["Old maps"]);
    expect(names(collectionEntries(vocabulary, { showOutdated: true })).at(-1)).toBe("Old maps");
    expect(collectionEntries([usage("Old maps", 0)])).toEqual([]);
    expect(quickCollections([usage("Old maps", 0)])).toEqual([]);
    expect(collectionCountLabel(usage("Old maps", 0), true)).toBe("Outdated only");
  });

  it("labels active counts without claiming totals including outdated memories or current cached counts", () => {
    const active = collectionEntries(vocabulary, { showOutdated: true })[0]!;
    expect(collectionCountLabel(active, true)).toBe("8 active");
    expect(collectionCountLabel(active, false)).toBe("Last known: 8 active");
    expect(collectionCountLabel(usage("Old maps", 0), false)).toBe("Last known: Outdated only");
    expect(collectionEntries(readVocabulary(null))).toEqual([]);
    expect(quickCollections([])).toEqual([]);
  });

  it("keeps full forty-character names searchable, selectable and distinct", () => {
    const long = "Fictional collection ".padEnd(40, "x");
    const entry = usage(long, 2);
    expect(collectionEntries([entry], { query: long.slice(-15) })).toEqual([entry]);
    expect(quickCollections([entry])[0]?.keyword).toHaveLength(40);
    expect(collectionFilterAfterRefresh(long.toUpperCase(), [entry], true)).toBe(long);
  });
});

describe("collection filter transitions", () => {
  it("never broadens an active scope for missing, outdated-only, stale or failed vocabulary", () => {
    expect(collectionFilterAfterRefresh("Home", [], true)).toBe("Home");
    expect(collectionFilterAfterRefresh("Home", [], false)).toBe("Home");
    expect(collectionFilterAfterRefresh("Home", [usage("HOME", 2)], false)).toBe("Home");
    expect(collectionFilterAfterRefresh("Home", [usage("HOME", 0)], true)).toBe("HOME");
    expect(collectionFilterAfterRefresh(null, [usage("Home", 2)], true)).toBeNull();
    expect(collectionFilterAfterRefresh("Home", [usage("Homework", 3)], true)).toBe("Home");
  });

  it("follows successful rename, merge and case changes through refresh without undoing them from cache", () => {
    const stale = [usage("Home", 4), usage("Travel", 2)];
    let filter = keywordFilterAfterRename("HOME", "home", { status: "renamed", keyword: "House", key: "house" });
    expect(collectionFilterAfterRefresh(filter, stale, false)).toBe("House");
    filter = keywordFilterAfterRename(filter, "house", { status: "merged", keyword: "Travel", key: "travel" });
    expect(filter).toBe("Travel");
    filter = keywordFilterAfterRename(filter, "travel", { status: "respelled", keyword: "TRAVEL", key: "travel" });
    expect(collectionFilterAfterRefresh(filter, stale, false)).toBe("TRAVEL");
    expect(collectionFilterAfterRefresh(filter, [usage("TRAVEL", 6)], true)).toBe("TRAVEL");
    expect(keywordFilterAfterRename("Travel", "house", { status: "merged", keyword: "TRAVEL", key: "travel" })).toBe("TRAVEL");
  });

  afterEach(() => vi.unstubAllGlobals());

  it.each(["people", "pinned"] as const)("preserves %s, query and outdated visibility when selecting, switching and clearing", async (view) => {
    const requests: URL[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      requests.push(new URL(String(input), "https://fictional.invalid"));
      return new Response(JSON.stringify({ memories: [], nextCursor: null, results: [] }), { status: 200 });
    }));
    const options = { archived: true, category: view === "people" ? "people" as const : null, pinned: view === "pinned" };
    for (const keyword of ["Recipes", "Home", null]) {
      await listMemories({ ...options, keyword, photos: view === "people" });
      await searchMemories("fictional dinner", { ...options, keyword });
    }
    expect(requests).toHaveLength(6);
    for (const [index, request] of requests.entries()) {
      expect(request.searchParams.get("keyword")).toBe(["Recipes", "Home", null][Math.floor(index / 2)]);
      expect(request.searchParams.get("archived")).toBe("1");
      expect(request.searchParams.get("category")).toBe(view === "people" ? "people" : null);
      expect(request.searchParams.get("pinned")).toBe(view === "pinned" ? "1" : null);
      if (index % 2) expect(request.searchParams.get("q")).toBe("fictional dinner");
      else expect(request.searchParams.get("photos")).toBe(view === "people" ? "1" : null);
    }
  });
});
