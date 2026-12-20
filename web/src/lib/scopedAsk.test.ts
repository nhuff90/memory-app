import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CATEGORY_LABELS, type AskResponse, type Memory, type MeResponse } from "../../../shared/types";
import { AnswerCard } from "../components/AnswerCard";
import { RecallTab } from "../components/RecallTab";
import { searchMemories } from "../api";
import { askScopeLabel, clearAskFilters, ScopedAskRequest, type ScopedAnswer } from "./scopedAsk";
import { recallContextKey, scopeFromRecallFilters, type RecallFilters } from "./intelligentRecall";
import { claudeSettingsCopy } from "./recipe";

const me: MeResponse = { aiEnabled: true, model: "fake", photoCaptions: false,
  counts: { memories: 2, photos: 0 }, capabilities: ["scoped-ask-v1", "recipe-v1"] };
const memory: Memory = { id: 1, body: "Original soup: 6 cups", category: "hobbies", categorySetByUser: false,
  tags: [], customKeywords: ["Recipe"], pinned: true, createdAt: 1, updatedAt: 2,
  archivedAt: null, enrichedAt: null, photos: [] };
const response = (answer: string, source = memory): AskResponse => ({ answer, message: answer, usedIds: [source.id], results: [source] });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fakeRequests() {
  const calls: { path: string; init: RequestInit; reply: ReturnType<typeof deferred<Response>> }[] = [];
  // Deliberately ignore cancellation, as a late transport/cache can do.
  vi.stubGlobal("fetch", vi.fn((path: string, init: RequestInit) => {
    const reply = deferred<Response>();
    calls.push({ path, init, reply });
    return reply.promise;
  }));
  return calls;
}
function setup() {
  let visible: ScopedAnswer | null = null;
  const publish = vi.fn((value: ScopedAnswer | null) => { visible = value; });
  const request = new ScopedAskRequest(publish);
  let filters: RecallFilters = { keyword: "Recipe", selected: null };
  let question = "How much stock?";
  let archived = false;
  let refreshKey = 0;
  let server: unknown = me;
  let key: string;
  const enter = (patch: Partial<RecallFilters & { question: string; archived: boolean; refreshKey: number; me: unknown }> = {}) => {
    filters = { keyword: patch.keyword === undefined ? filters.keyword : patch.keyword,
      selected: patch.selected === undefined ? filters.selected : patch.selected };
    question = patch.question ?? question;
    archived = patch.archived ?? archived;
    refreshKey = patch.refreshKey ?? refreshKey;
    server = patch.me ?? server;
    key = recallContextKey({ ...filters, question, archived, refreshKey });
    request.enter(key);
  };
  enter();
  return { request, publish, enter, submit: () => request.submit(key, question, { me: server, scope: scopeFromRecallFilters(filters) }),
    clearFilters: () => clearAskFilters(request, enter),
    visible: (): ScopedAnswer | null => visible, label: () => askScopeLabel(filters) };
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("scoped Ask request ownership", () => {
  it("switches Recipe to Home and ignores a late Recipe reply under the new label", async () => {
    const calls = fakeRequests();
    const view = setup();
    const recipe = view.submit();
    view.enter({ keyword: "Home" });
    expect(view.visible()).toBeNull();
    expect(calls[0]!.init.signal?.aborted).toBe(true);
    const home = view.submit();
    calls[1]!.reply.resolve(json(response("Home answer", { ...memory, id: 2, customKeywords: ["Home"] })));
    await home;
    calls[0]!.reply.resolve(json(response("Old Recipe answer")));
    await recipe;
    expect(view.label()).toContain("Home");
    expect(view.visible()?.state).toMatchObject({ status: "done", response: { answer: "Home answer", usedIds: [2] } });
    expect(calls.map((call) => call.path)).toEqual(["/api/ask/scoped", "/api/ask/scoped"]);
    expect(calls.map((call) => JSON.parse(call.init.body as string).scope)).toEqual([{ keyword: "Recipe" }, { keyword: "Home" }]);
  });

  it.each([
    { keyword: null }, { keyword: "Home" }, { selected: "hobbies" as const }, { selected: "pinned" as const },
    { question: "A different question?" }, { refreshKey: 1 }, { archived: true },
  ])("invalidates on %j, including a round trip to the original context", async (patch) => {
    const calls = fakeRequests();
    const view = setup();
    const pending = view.submit();
    view.enter(patch);
    expect(view.visible()).toBeNull();
    view.enter({ keyword: "Recipe", selected: null, question: "How much stock?", refreshKey: 0, archived: false });
    calls[0]!.reply.resolve(json(response("Stale answer")));
    await pending;
    expect(view.visible()).toBeNull();
    expect(calls).toHaveLength(1); // Changing context never asks automatically.
  });

  it("clears a settled answer on card edit and rejects an older in-flight answer after refresh", async () => {
    const calls = fakeRequests();
    const view = setup();
    const first = view.submit();
    calls[0]!.reply.resolve(json(response("6 cups")));
    await first;
    const pending = view.submit();
    view.enter({ refreshKey: 1 }); // App increments this after saving a manual recipe correction.
    expect(view.visible()).toBeNull();
    const corrected = view.submit();
    const correctedMemory = { ...memory, recipePreview: { title: "Soup", yield: "4", prepTime: "", cookTime: "",
      edited: true, excerpt: "4 cups stock" } };
    calls[2]!.reply.resolve(json(response("4 cups", correctedMemory)));
    await corrected;
    calls[1]!.reply.resolve(json(response("6 cups")));
    await pending;
    expect(view.visible()?.state).toMatchObject({ status: "done", response: { answer: "4 cups", results: [correctedMemory] } });
    view.enter({ refreshKey: 2 });
    expect(view.visible()).toBeNull();
  });

  it.each(["conflict", "missing source"])("withholds a stale answer (%s), keeps filters and retries only on demand", async (kind) => {
    const calls = fakeRequests();
    const view = setup();
    view.enter({ selected: "pinned" });
    const pending = view.submit();
    calls[0]!.reply.resolve(kind === "conflict"
      ? json({ error: "ask_sources_changed", message: "Changed" }, 409)
      : json({ ...response("Old answer"), results: [] }));
    await pending;
    expect(view.visible()?.state).toEqual({ status: "changed", question: "How much stock?" });
    const html = renderToStaticMarkup(createElement(AnswerCard, {
      state: view.visible()!.state, scopeLabel: view.label(), onRetry: () => {},
    }));
    expect(html).toContain("A note changed");
    expect(html).toContain("Ask again");
    expect(html).not.toContain("Old answer");
    expect(html).not.toContain("highlighted below");
    expect(calls).toHaveLength(1);
    const retry = view.submit();
    expect(calls[1]!.path).toBe("/api/ask/scoped");
    expect(JSON.parse(calls[1]!.init.body as string)).toMatchObject({
      question: "How much stock?", scope: { keyword: "Recipe", pinned: true },
    });
    calls[1]!.reply.resolve(json(response("3 cups")));
    await retry;
    expect(view.visible()?.state).toMatchObject({ status: "done", response: { answer: "3 cups" } });
  });

  it("ignores a late failure after a new success and ignores replies after unmount", async () => {
    const calls = fakeRequests();
    const view = setup();
    const old = view.submit();
    view.enter({ keyword: "Home" });
    const next = view.submit();
    calls[1]!.reply.resolve(json(response("New answer")));
    await next;
    calls[0]!.reply.reject(new TypeError("Old connection failed"));
    await old;
    expect(view.visible()?.state).toMatchObject({ status: "done", response: { answer: "New answer" } });
    const last = view.submit();
    view.request.invalidate(); // Layout-effect cleanup on unmount.
    const publications = view.publish.mock.calls.length;
    calls[2]!.reply.resolve(json(response("Too late")));
    await last;
    expect(calls[2]!.init.signal?.aborted).toBe(true);
    expect(view.visible()).toBeNull();
    expect(view.publish).toHaveBeenCalledTimes(publications);
    await view.submit();
    expect(calls).toHaveLength(3);
  });

  it("deduplicates repeated submit while pending and retries a failure only on explicit submit", async () => {
    const calls = fakeRequests();
    const view = setup();
    const first = view.submit();
    await view.submit();
    await view.submit();
    expect(calls).toHaveLength(1);
    calls[0]!.reply.reject(new TypeError("Offline"));
    await first;
    expect(view.visible()?.state).toMatchObject({ status: "error", message: expect.stringContaining("Check your connection") });
    expect(calls).toHaveLength(1);
    const retry = view.submit();
    expect(JSON.parse(calls[1]!.init.body as string).scope).toEqual({ keyword: "Recipe" });
    calls[1]!.reply.resolve(json(response("Recovered")));
    await retry;
    expect(view.visible()?.state).toMatchObject({ status: "done", response: { answer: "Recovered" } });
  });

  it.each<RecallFilters>([
    { keyword: null, selected: "pinned" }, { keyword: null, selected: "people" },
    { keyword: null, selected: "things" }, { keyword: null, selected: "work" }, { keyword: null, selected: "hobbies" },
    { keyword: "Recipe", selected: "hobbies" }, { keyword: "Recipe", selected: "pinned" },
  ])("asks only the intersection %j; outdated remains browsing-only", async (filters) => {
    const calls = fakeRequests();
    const view = setup();
    view.enter({ ...filters, archived: true });
    const pending = view.submit();
    expect(calls[0]!.path).toBe("/api/ask/scoped");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ question: "How much stock?",
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, scope: scopeFromRecallFilters(filters) });
    expect(calls[0]!.init.credentials).toBe("same-origin");
    expect(view.label()).toContain(filters.selected === "pinned" ? "Pinned" : CATEGORY_LABELS[filters.selected!]);
    if (filters.keyword) expect(view.label()).toContain("Recipe” ∩");
    calls[0]!.reply.resolve(json({ answer: "Nothing found", message: "Nothing found", usedIds: [], results: [] }));
    await pending;
    expect(view.visible()?.state).toMatchObject({ status: "done", response: { results: [] } });
    expect(calls).toHaveLength(1); // No automatic widening for empty scopes.
  });

  it.each<RecallFilters>([
    { keyword: "Recipe", selected: null }, { keyword: null, selected: "hobbies" },
    { keyword: null, selected: "pinned" }, { keyword: "Recipe", selected: "hobbies" },
    { keyword: "Recipe", selected: "pinned" },
  ])("clears an empty answer and filters %j without asking until explicitly submitted", async (filters) => {
    const calls = fakeRequests();
    const view = setup();
    view.enter(filters);
    const pending = view.submit();
    calls[0]!.reply.resolve(json({ answer: "Nothing found", message: "Nothing found", usedIds: [], results: [] }));
    await pending;
    expect(view.visible()?.state).toMatchObject({ status: "done", response: { results: [] } });

    view.clearFilters(); // The same transition used by the empty answer's Clear filters action.
    expect(view.visible()).toBeNull();
    expect(view.label()).toBe("All current memories");
    expect(calls).toHaveLength(1);

    const next = view.submit();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.path).toBe("/api/ask");
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({ question: "How much stock?",
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    calls[1]!.reply.resolve(json(response("Explicit unfiltered answer")));
    await next;
    expect(view.visible()?.state).toMatchObject({ status: "done", response: { answer: "Explicit unfiltered answer" } });
  });

  it("keeps legacy unfiltered Ask when filters are explicitly cleared, preserving dates and spoken response", async () => {
    const calls = fakeRequests();
    const view = setup();
    view.enter({ keyword: null, me: { aiEnabled: true } });
    const pending = view.submit();
    expect(view.label()).toBe("All current memories");
    expect(calls[0]!.path).toBe("/api/ask");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ question: "How much stock?", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    calls[0]!.reply.resolve(json({ ...response("Answer"), message: "Spoken answer" }));
    await pending;
    expect(view.visible()?.state).toMatchObject({ status: "done", response: { message: "Spoken answer", results: [{ createdAt: 1, updatedAt: 2 }] } });
  });

  it.each([{ aiEnabled: true }, { aiEnabled: true, capabilities: ["recipe-v1"] }, { ...me, aiEnabled: false }])(
    "blocks unsupported filtered Ask and leaves filtered search available for %j", async (server) => {
      const calls = fakeRequests();
      const view = setup();
      view.enter({ me: server });
      await view.submit();
      expect(calls).toHaveLength(0);
      const search = searchMemories("stock", { keyword: "Recipe", category: "hobbies", archived: true });
      expect(calls[0]!.path).toBe("/api/search?q=stock&archived=1&category=hobbies&keyword=Recipe");
      calls[0]!.reply.resolve(json({ results: [memory] }));
      expect((await search).results).toEqual([memory]);
    },
  );

  it.each([404, 405, 500])("never falls back globally after a scoped HTTP %s", async (status) => {
    const calls = fakeRequests();
    const view = setup();
    const pending = view.submit();
    calls[0]!.reply.resolve(json({ message: "Server failure" }, status));
    await pending;
    expect(calls).toHaveLength(1);
    expect(calls[0]!.path).toBe("/api/ask/scoped");
    expect(view.visible()?.state.status).toBe("error");
    if (status !== 500) expect(view.visible()?.state).toMatchObject({ message: expect.stringContaining("Use search, or clear the filters") });
  });
});

describe("scope presentation", () => {
  const renderRecall = (server: MeResponse, keyword: string | null) => renderToStaticMarkup(createElement(RecallTab, {
    inputRef: { current: null }, refreshKey: 0, me: server, keyword, vocabulary: [], vocabularyFresh: true,
    vocabularyError: null, onKeywordChange: () => {}, onOpen: () => {},
  }));

  it("places long collection names outside the full-width input with a short accessible Ask control", () => {
    const calls = fakeRequests();
    const keyword = "A very long collection name for my recipes".slice(0, 40);
    const html = renderRecall(me, keyword);
    expect(html).toContain("Questions: Current memories · Collection");
    expect(html).toContain(keyword);
    expect(html).not.toContain("Ask all memories");
    expect(html).toMatch(/<input[^>]*aria-label="Search or ask a question"/);
    expect(html).toMatch(/<input[^>]*pr-11 pl-11/);
    expect(html).not.toMatch(/<input[^>]*(pr-28|pr-48)/);
    expect(html).toContain('aria-label="Ask about Current memories');
    expect(html).toContain("focus-visible:outline");
    expect(html).toContain("dark:bg-indigo-600");
    expect(calls).toHaveLength(0);
  });

  it("explains unsupported servers, preserves AI-off browsing, and restores ordinary Ask with no filters", () => {
    expect(renderRecall({ ...me, capabilities: [] }, "Recipe")).toContain("Clear the filters to ask all current memories, or use search.");
    const off = renderRecall({ ...me, aiEnabled: false }, "Recipe");
    expect(off).toContain('aria-label="Search your memories"');
    expect(off).toContain("AI is off on this server");
    expect(off).not.toContain('type="submit"');
    expect(renderRecall(me, null)).toContain("Questions: All current memories");
  });

  it("labels sources and gives an explicit filter action on an empty answer", () => {
    const empty = renderToStaticMarkup(createElement(AnswerCard, { scopeLabel: "Current memories · Collection “Recipe” ∩ Pinned",
      state: { question: "Stock?", status: "done", response: { answer: "Nothing", message: "Nothing", usedIds: [], results: [] } },
      onRetry: () => {}, onClearFilters: () => {},
    }));
    expect(empty).toContain("Nothing");
    expect(empty).toContain("No notes were cited for this answer.");
    expect(empty).toContain("Clear filters");
    expect(empty).toContain("Recipe” ∩ Pinned");
    const done = renderToStaticMarkup(createElement(AnswerCard, { scopeLabel: "Current memories · Collection “Recipe”",
      state: { question: "Stock?", status: "done", response: response("4 cups") }, onRetry: () => {},
    }));
    expect(done).toContain("From the note highlighted below.");
    expect(done).toContain("4 cups");
    const limited = renderToStaticMarkup(createElement(AnswerCard, {
      state: { question: "Stock?", status: "done", response: { ...response("4 cups"), usedIds: [1, 2] } },
      scopeLabel: "Current memories", onRetry: () => {},
    }));
    expect(limited).toContain("From the note highlighted below.");
  });

  it.each(["I can't help with that one.", "An answer without citations"])("preserves uncited server text: %s", (answer) => {
    const html = renderToStaticMarkup(createElement(AnswerCard, { scopeLabel: "All current memories",
      state: { question: "Question?", status: "done", response: { answer, message: answer, usedIds: [], results: [] } },
      onRetry: () => {},
    }));
    expect(html).toContain(answer.replaceAll("'", "&#x27;"));
    expect(html).not.toContain("Clear filters");
  });

  it("discloses 50 current notes within scope, manual corrections and the unchanged Shortcuts boundary", () => {
    const copy = claudeSettingsCopy(me).sending.join(" ");
    expect(copy).toContain("at most 50 current notes within the selected collection, category or Pinned filters");
    expect(copy).toContain("Show outdated changes browsing only");
    expect(copy).toContain("saved manual recipe corrections");
    expect(copy).toContain("Siri Shortcuts still ask across current memories using the original notes");
    expect(copy).toContain("without web filters or manual recipe corrections; spoken responses are unchanged");
  });
});
