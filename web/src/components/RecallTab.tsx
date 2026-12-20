import { useLayoutEffect, useMemo, useState, type RefObject } from "react";
import { CATEGORY_LABELS, type Category, type KeywordUsage, type Memory, type MeResponse } from "../../../shared/types";
import { useRecent, useSearch } from "../lib/hooks";
import { recallAskBlocker, recallContextKey, scopeFromRecallFilters } from "../lib/intelligentRecall";
import { askScopeLabel, clearAskFilters, ScopedAskRequest, type ScopedAnswer } from "../lib/scopedAsk";
import { AnswerCard } from "./AnswerCard";
import { CloseIcon, SearchIcon, SparkIcon } from "./icons";
import { MemoryList } from "./MemoryCard";
import { PeopleGrid } from "./PeopleGrid";
import { CollectionPicker } from "./CollectionPicker";

const FILTERS: (Category | "pinned" | null)[] = [null, "pinned", "people", "things", "work", "hobbies"];

function orList(items: string[]): string {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")}${items.length > 2 ? "," : ""} or ${items.at(-1)}`;
}

export function RecallTab({
  inputRef,
  refreshKey,
  me,
  keyword,
  vocabulary,
  vocabularyFresh,
  vocabularyError,
  onKeywordChange,
  onOpen,
}: {
  inputRef: RefObject<HTMLInputElement | null>;
  refreshKey: number;
  me: MeResponse | null;
  /** One exact custom keyword filter, intersected with every other filter. */
  keyword: string | null;
  vocabulary: readonly KeywordUsage[];
  vocabularyFresh: boolean;
  vocabularyError: string | null;
  onKeywordChange: (keyword: string | null) => void;
  onOpen: (memory: Memory) => void;
}) {
  const [query, setQuery] = useState("");
  const [showOutdated, setShowOutdated] = useState(false);
  const [selected, setSelected] = useState<Category | "pinned" | null>(null);
  const pinned = selected === "pinned";
  const category = pinned ? null : selected;
  const aiEnabled = me?.aiEnabled === true;
  const filters = { keyword, selected };
  const scope = scopeFromRecallFilters(filters);
  const scopeLabel = askScopeLabel(filters);
  const blocker = recallAskBlocker(me, scope);
  const [asked, setAsked] = useState<ScopedAnswer | null>(null);
  const [resetKey, setResetKey] = useState(0);
  const [asking] = useState(() => new ScopedAskRequest((next) => {
    setAsked(next);
    // A different tab may have changed both the search and the list behind it. Drop stale
    // rows immediately, without changing the question or submitting it again.
    if (next?.state.status === "changed" || (next?.state.status === "done" && !next.state.response.results.length)) {
      setResetKey((key) => key + 1);
    }
  }));
  // Raw query/display spelling also invalidate: even an edit that normalizes identically starts afresh.
  const contextKey = JSON.stringify([
    recallContextKey({ ...filters, question: query, archived: showOutdated, refreshKey }), query, keyword, blocker,
  ]);
  const browse = { archived: showOutdated, refreshKey, resetKey, category, pinned, keyword };
  const search = useSearch(query, browse);
  const recent = useRecent(browse);
  useLayoutEffect(() => {
    asking.enter(contextKey);
    return () => asking.invalidate();
  }, [asking, contextKey]);
  const trimmed = query.trim();
  const searching = trimmed.length > 0;
  const showFaces = category === "people" && !searching;
  // Faces already appear in the grid above the list.
  const recentMemories = showFaces ? recent.memories.filter((memory) => memory.photos.length === 0) : recent.memories;
  // Hide old data during render, before the new context's layout effect invalidates its request.
  const answer = asked?.key === contextKey ? asked.state : null;
  const answered = answer?.status === "done" ? answer.response : null;
  const usedIds = useMemo(() => new Set(answered?.usedIds ?? []), [answered]);

  function ask() {
    void asking.submit(contextKey, trimmed, { me, scope });
  }

  function changeQuery(next: string) {
    if (next !== query) asking.invalidate();
    setQuery(next);
  }

  function changeKeyword(next: string | null) {
    if (next !== keyword) asking.invalidate();
    onKeywordChange(next);
  }

  return (
    <section className="pt-4">
      <form
        role="search"
        onSubmit={(event) => {
          event.preventDefault();
          if (aiEnabled) ask();
          inputRef.current?.blur();
        }}
      >
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-lg text-stone-400" />
          <input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            placeholder={aiEnabled ? "Search or ask a question" : "Search your memories"}
            aria-label={aiEnabled ? "Search or ask a question" : "Search your memories"}
            aria-describedby="recall-ask-scope recall-ask-help"
            enterKeyHint={!blocker && searching ? "go" : "search"}
            autoComplete="off"
            autoCorrect="off"
            className="w-full min-w-0 rounded-2xl bg-white py-3 pr-11 pl-11 text-base shadow-sm ring-1 ring-stone-200 outline-none placeholder:text-stone-400 focus:ring-2 focus:ring-indigo-500 dark:bg-stone-900 dark:ring-stone-800 [&::-webkit-search-cancel-button]:hidden"
          />
          {query && (
            <div className="absolute top-1/2 right-1.5 flex -translate-y-1/2 items-center">
              <button
                type="button"
                onClick={() => {
                  changeQuery("");
                  inputRef.current?.focus();
                }}
                className="flex h-11 w-11 items-center justify-center rounded-full text-stone-400 hover:text-stone-600 focus-visible:outline-2 focus-visible:outline-indigo-500"
                aria-label="Clear search"
              >
                <CloseIcon />
              </button>
            </div>
          )}
        </div>
        <div className="mt-2 flex min-w-0 items-center gap-3 px-1">
          <p id="recall-ask-scope" className="min-w-0 flex-1 text-sm text-stone-600 [overflow-wrap:anywhere] dark:text-stone-300">
            Questions: {scopeLabel}
          </p>
          {aiEnabled && (
            <button
              type="submit"
              disabled={!searching || !!blocker || answer?.status === "loading"}
              aria-label={`Ask about ${scopeLabel}`}
              aria-describedby="recall-ask-help"
              className="flex min-h-11 shrink-0 items-center gap-1 rounded-xl bg-indigo-700 px-3 text-sm font-semibold text-white hover:bg-indigo-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500 disabled:opacity-60 dark:bg-indigo-600 dark:hover:bg-indigo-500"
            >
              <SparkIcon />
              Ask
            </button>
          )}
        </div>
        <p id="recall-ask-help" className="mt-1 px-1 text-sm text-stone-500 dark:text-stone-400">
          {blocker}
          {showOutdated && `${blocker ? " " : ""}Show outdated affects browsing only. Questions use current memories only.`}
        </p>
      </form>

      <div role="group" aria-label="Show only" className="-mx-4 mt-3 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none]">
        {FILTERS.map((filter) => (
          <button
            key={filter ?? "all"}
            type="button"
            aria-pressed={selected === filter}
            onClick={() => { if (filter !== selected) asking.invalidate(); setSelected(filter); }}
            className={`shrink-0 rounded-full px-3.5 py-1.5 text-sm font-medium ring-1 transition ${
              selected === filter
                ? "bg-indigo-700 text-white ring-indigo-700 dark:bg-indigo-600 dark:ring-indigo-600"
                : "bg-white text-stone-700 ring-stone-200 hover:bg-stone-50 dark:bg-stone-900 dark:text-stone-300 dark:ring-stone-800"
            }`}
          >
            {filter === "pinned" ? "Pinned" : filter ? CATEGORY_LABELS[filter] : "All"}
          </button>
        ))}
      </div>

      <CollectionPicker vocabulary={vocabulary} fresh={vocabularyFresh} error={vocabularyError}
        showOutdated={showOutdated} keyword={keyword} onSelect={changeKeyword} />

      {keyword && (
        <div role="group" aria-label="Keyword filter" className="mt-3 flex min-w-0 items-center gap-2 px-1 text-sm">
          <span className="shrink-0 text-stone-500 dark:text-stone-400">Collection</span>
          <span className="inline-flex min-h-11 min-w-0 items-center rounded-2xl bg-indigo-700 pl-3.5 font-medium text-white dark:bg-indigo-600">
            <span className="py-2 [overflow-wrap:anywhere]">{keyword}</span>
            <button
              type="button"
              onClick={() => changeKeyword(null)}
              aria-label={`Clear keyword filter ${keyword}`}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full hover:bg-indigo-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-indigo-500"
            >
              <CloseIcon />
            </button>
          </span>
        </div>
      )}

      {answer && <AnswerCard state={answer} scopeLabel={scopeLabel} onRetry={ask}
        onClearFilters={scope ? () => clearAskFilters(asking, (next) => {
          changeKeyword(next.keyword);
          setSelected(next.selected);
        }) : undefined} />}

      <div className="mt-3 mb-2 flex items-center justify-between px-1">
        <h2 className="text-sm font-semibold text-stone-500 dark:text-stone-400">
          {answered && answered.results.length > 0 ? "Sources in scope" : searching
            ? search.loading && search.results.length === 0
              ? "Searching…"
              : "Results"
            : pinned ? "Pinned" : category
              ? CATEGORY_LABELS[category]
              : "Recent"}
        </h2>
        <label className="flex min-h-11 items-center gap-2 text-sm text-stone-500 dark:text-stone-400">
          <input
            type="checkbox"
            checked={showOutdated}
            onChange={(event) => { asking.invalidate(); setShowOutdated(event.target.checked); }}
            className="h-4 w-4 accent-indigo-700"
          />
          Show outdated
        </label>
      </div>

      {answered && answered.results.length > 0 ? (
        <MemoryList memories={answered.results} query={trimmed} highlightIds={usedIds} onOpen={onOpen} />
      ) : searching ? (
        search.error ? (
          <p className="px-1 text-sm text-red-700 dark:text-red-400">{search.error}</p>
        ) : search.results.length > 0 ? (
          <MemoryList memories={search.results} query={search.query} onOpen={onOpen} />
        ) : (
          !search.loading &&
          !answered && (
            <p className="px-1 text-sm leading-relaxed text-stone-500">
              Nothing found for “{trimmed}”{category ? ` in ${CATEGORY_LABELS[category]}` : ""}
              {keyword ? ` labeled “${keyword}”` : ""}.{" "}
              {orList([
                "Try a different word",
                ...(category ? ["tap All"] : []),
                ...(keyword ? ["clear the keyword"] : []),
                ...(showOutdated ? [] : ["turn on Show outdated"]),
                ...(!blocker ? ["tap Ask"] : []),
              ])}
              .
            </p>
          )
        )
      ) : recent.error && recent.memories.length === 0 ? (
        <p className="px-1 text-sm text-stone-500">{recent.error}</p>
      ) : (
        <>
          {recent.loading && recent.memories.length === 0 && <p role="status" className="px-1 text-sm text-stone-500 dark:text-stone-400">Loading…</p>}
          {showFaces && <PeopleGrid archived={showOutdated} refreshKey={refreshKey} keyword={keyword} onOpen={onOpen} />}
          <MemoryList memories={recentMemories} onOpen={onOpen} />
          {!recent.loading && recent.memories.length === 0 && (
            <p className="px-1 text-sm leading-relaxed text-stone-500">
              {keyword
                ? `No ${pinned ? "pinned " : ""}${showOutdated ? "" : "current "}memories${
                    category ? ` in ${CATEGORY_LABELS[category]}` : ""
                  } are labeled “${keyword}”. ${orList([
                    ...(pinned || category ? ["tap All"] : []),
                    ...(showOutdated ? [] : ["turn on Show outdated"]),
                    "clear the keyword",
                  ]).replace(/^./, (first) => first.toUpperCase())}.`
                : pinned ? "No pinned memories yet. Open a memory and tap Pin." : category
                ? `Nothing in ${CATEGORY_LABELS[category]} yet. ${
                    aiEnabled ? "New memories are sorted automatically." : "Open any memory to choose its category."
                  }`
                : "Nothing saved yet."}
            </p>
          )}
          {recent.hasMore && (
            <button
              type="button"
              onClick={() => void recent.loadMore()}
              disabled={recent.loading}
              className="mt-3 w-full rounded-full py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-50 dark:text-indigo-300 dark:hover:bg-stone-900"
            >
              {recent.loading ? "Loading…" : "Show more"}
            </button>
          )}
        </>
      )}
    </section>
  );
}
