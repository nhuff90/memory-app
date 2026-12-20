import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Category, KeywordUsage, Memory } from "../../../shared/types";
import { errorMessage, getKeywords, listMemories, searchMemories } from "../api";
import { readVocabulary } from "./keywords";
import { RecallRequestScope } from "./intelligentRecall";

/** Newest memories first, a page at a time. Reloads from the top whenever `refreshKey` changes. */
export function useRecent({
  archived,
  refreshKey,
  resetKey = 0,
  limit = 30,
  category = null,
  photos = false,
  pinned = false,
  keyword = null,
}: {
  archived: boolean;
  refreshKey: number;
  /** Unlike a normal refresh, a reset hides the previous rows while reloading. */
  resetKey?: number;
  limit?: number;
  category?: Category | null;
  photos?: boolean;
  pinned?: boolean;
  /** Exact custom keyword filter, applied by the server before pagination. */
  keyword?: string | null;
}) {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const scope = JSON.stringify([archived, category, photos, pinned, keyword, resetKey]);
  const [listedScope, setListedScope] = useState<string | null>(null);
  const loadedScope = useRef<string | null>(null);
  const requests = useRef(new RecallRequestScope());
  const requestKey = JSON.stringify([scope, limit, refreshKey]);
  const paging = useRef(false);

  useLayoutEffect(() => {
    const request = requests.current.begin(requestKey);
    paging.current = false;
    setListedScope(scope);
    setLoading(true);
    // A refresh keeps the current cards on screen until the new page arrives; only a new filter clears them.
    if (loadedScope.current !== scope) {
      loadedScope.current = scope;
      setMemories([]);
      setCursor(null);
      setError(null);
    }
    listMemories({ archived, limit, category, photos, pinned, keyword })
      .then((page) => {
        if (!request.isCurrent()) return;
        setMemories(page.memories);
        setCursor(page.nextCursor);
        setError(null);
      })
      .catch((caught: unknown) => {
        if (request.isCurrent()) setError(errorMessage(caught));
      })
      .finally(() => {
        if (request.isCurrent()) setLoading(false);
      });
    return request.cancel;
  }, [archived, refreshKey, limit, category, photos, pinned, keyword, scope, requestKey]);

  const loadMore = useCallback(async () => {
    if (!requests.current.canPaginate(requestKey, { cursor, loading, paging: paging.current })) return;
    const request = requests.current.capture(requestKey);
    paging.current = true;
    setLoading(true);
    try {
      const page = await listMemories({ cursor, archived, limit, category, photos, pinned, keyword });
      if (!request.isCurrent()) return;
      setMemories((previous) => {
        const seen = new Set(previous.map((memory) => memory.id));
        return [...previous, ...page.memories.filter((memory) => !seen.has(memory.id))];
      });
      setCursor(page.nextCursor);
    } catch (caught) {
      if (request.isCurrent()) setError(errorMessage(caught));
    } finally {
      if (request.isCurrent()) {
        paging.current = false;
        setLoading(false);
      }
    }
  }, [cursor, archived, limit, category, photos, pinned, keyword, loading, requestKey]);

  // A new filter renders before its effect runs. Never expose the previous filter's cards in that render.
  return listedScope === scope
    ? { memories, hasMore: cursor !== null, loading, error, loadMore }
    : { memories: [], hasMore: false, loading: true, error: null, loadMore };
}

export interface SearchState {
  results: Memory[];
  /** The query these results belong to, which lags the input while a search is in flight. */
  query: string;
  loading: boolean;
  error: string | null;
}

const IDLE: SearchState = { results: [], query: "", loading: false, error: null };

/** Searches as the user types, cancelling outdated requests so results never arrive out of order. */
export function useSearch(
  query: string,
  { archived = false, strict = false, refreshKey = 0, resetKey = 0, delay = 120, limit, category = null, pinned = false, keyword = null }: {
    archived?: boolean;
    strict?: boolean;
    refreshKey?: number;
    /** Unlike a normal refresh, a reset hides the previous rows while reloading. */
    resetKey?: number;
    delay?: number;
    limit?: number;
    category?: Category | null;
    pinned?: boolean;
    keyword?: string | null;
  } = {},
): SearchState {
  const trimmed = query.trim();
  const scope = JSON.stringify([trimmed, archived, strict, limit, category, pinned, keyword, resetKey]);
  const [state, setState] = useState<SearchState & { scope: string }>({ ...IDLE, scope: "" });
  const requests = useRef(new RecallRequestScope());

  useLayoutEffect(() => {
    const request = requests.current.begin(JSON.stringify([scope, refreshKey]));
    if (!trimmed) {
      setState({ ...IDLE, scope });
      return request.cancel;
    }
    const controller = new AbortController();
    // A refresh keeps the current results on screen; only a new query or filter clears them.
    setState((previous) =>
      previous.scope === scope
        ? { ...previous, loading: true, error: null }
        : { results: [], query: trimmed, loading: true, error: null, scope },
    );
    const timer = setTimeout(() => {
      searchMemories(trimmed, { archived, strict, limit, category, pinned, keyword, signal: controller.signal })
        .then((response) => {
          if (request.isCurrent()) setState({ results: response.results, query: trimmed, loading: false, error: null, scope });
        })
        .catch((caught: unknown) => {
          if (request.isCurrent()) setState((previous) => ({ ...previous, loading: false, error: errorMessage(caught) }));
        });
    }, delay);
    return () => {
      request.cancel();
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmed, archived, strict, refreshKey, delay, limit, category, pinned, keyword, scope]);

  return state.scope === scope ? state : trimmed ? { ...IDLE, query: trimmed, loading: true } : IDLE;
}

const VOCABULARY_KEY = "recall:keyword-vocabulary";

function cachedVocabulary(): KeywordUsage[] {
  try {
    return readVocabulary(JSON.parse(localStorage.getItem(VOCABULARY_KEY) ?? "null"));
  } catch {
    return [];
  }
}

/**
 * The user's keyword vocabulary for suggestions, refreshed whenever memories change. Suggestions are optional:
 * on failure (offline, older server) the last cached vocabulary is used and capture keeps working.
 */
export function useKeywordVocabulary(refreshKey: number, active: boolean): { vocabulary: KeywordUsage[]; error: string | null; fresh: boolean } {
  const [state, setState] = useState(() => ({
    vocabulary: cachedVocabulary(), error: null as string | null, loadedAt: null as number | null,
  }));
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    getKeywords(controller.signal).then(
      (data) => {
        if (controller.signal.aborted) return;
        const vocabulary = readVocabulary(data);
        try {
          localStorage.setItem(VOCABULARY_KEY, JSON.stringify({ keywords: vocabulary }));
        } catch {
          // Storage full or unavailable: suggestions still work for this session.
        }
        setState({ vocabulary, error: null, loadedAt: refreshKey });
      },
      (caught: unknown) => {
        if (!controller.signal.aborted) setState((previous) => ({ ...previous, error: errorMessage(caught), loadedAt: null }));
      },
    );
    return () => controller.abort();
  }, [refreshKey, active]);
  return { ...state, fresh: active && state.loadedAt === refreshKey && state.error === null };
}

/** Grows a textarea to fit its text. */
export function useAutosize(ref: RefObject<HTMLTextAreaElement | null>, value: string, minHeight = 0): void {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${Math.max(element.scrollHeight, minHeight)}px`;
  }, [ref, value, minHeight]);
}
