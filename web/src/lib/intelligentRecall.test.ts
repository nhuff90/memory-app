import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskScope } from "../../../shared/askScope";
import { MAX_CUSTOM_KEYWORD_LENGTH } from "../../../shared/keywords";
import { MAX_RECIPE_PREVIEW_DETAIL, MAX_RECIPE_PREVIEW_EXCERPT, MAX_RECIPE_PREVIEW_TITLE } from "../../../shared/recipeRecall";
import { CATEGORIES, type Memory } from "../../../shared/types";
import { askQuestion, askRecallQuestion, listMemories, normalizeMemory, onUnauthorized, searchMemories } from "../api";
import { parseRecipePreview, recallAskBlocker, recallContextKey, scopeFromRecallFilters, supportsScopedAsk, type RecallFilters } from "./intelligentRecall";

const me = { aiEnabled: true, capabilities: ["recipe-v1", "scoped-ask-v1"] };
const preview = { title: "Soup 🥣", yield: "4", prepTime: "10 min", cookTime: "", edited: true, excerpt: "4 cups stock" };
const memory: Memory = {
  id: 1, body: "Original note: 6 cups stock", category: "hobbies", categorySetByUser: false,
  tags: ["soup"], pinned: true, customKeywords: ["Recipe"], createdAt: 1, updatedAt: 2,
  archivedAt: null, enrichedAt: null, photos: [],
};
const answer = { answer: "Soup", message: "Soup", usedIds: [1], results: [{ ...memory, recipePreview: preview }] };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function fakeFetch(body: unknown = answer, status = 200) {
  const fetch = vi.fn(async (_path: string, _init?: RequestInit) => json(body, status));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); onUnauthorized(() => {}); });

describe("optional recipe previews", () => {
  const malformed: unknown[] = [
    undefined, null, [], "Soup", {}, { ...preview, edited: "true" }, { ...preview, excerpt: null },
    { ...preview, title: "x".repeat(MAX_RECIPE_PREVIEW_TITLE + 1) },
    { ...preview, yield: "x".repeat(MAX_RECIPE_PREVIEW_DETAIL + 1) },
    { ...preview, prepTime: "x".repeat(MAX_RECIPE_PREVIEW_DETAIL + 1) },
    { ...preview, cookTime: "x".repeat(MAX_RECIPE_PREVIEW_DETAIL + 1) },
    { ...preview, excerpt: "x".repeat(MAX_RECIPE_PREVIEW_EXCERPT + 1) },
    ...Object.keys(preview).filter((key) => key !== "excerpt").map((key) => ({ ...preview, [key]: undefined })),
  ];
  it("whitelists display fields, preserves empty details and leaves original body accessible", () => {
    const raw = Object.freeze({ ...memory, recipePreview: Object.freeze({ ...preview, body: "Wrong body", steps: ["secret"], foreign: true }) });
    const normalized = normalizeMemory(raw);
    expect(normalized.recipePreview).toEqual(preview);
    expect(normalized.body).toBe(memory.body);
    expect(parseRecipePreview({ title: "", yield: "", prepTime: "", cookTime: "", edited: false }))
      .toEqual({ title: "", yield: "", prepTime: "", cookTime: "", edited: false });
    const boundary = { title: "t".repeat(MAX_RECIPE_PREVIEW_TITLE), yield: "y".repeat(MAX_RECIPE_PREVIEW_DETAIL),
      prepTime: "", cookTime: "", edited: false, excerpt: "e".repeat(MAX_RECIPE_PREVIEW_EXCERPT) };
    expect(parseRecipePreview(boundary)).toEqual(boundary);
  });
  it.each(["list", "search", "ask", "scoped"])("normalizes valid and malformed previews through %s responses", async (route) => {
    const results = [{ ...memory, recipePreview: { ...preview, foreign: "ignored" } },
      ...malformed.map((recipePreview) => ({ ...memory, recipePreview }))];
    const fetch = fakeFetch({ ...answer, results, memories: results, nextCursor: "next" });
    const returned = route === "list" ? (await listMemories()).memories
      : route === "search" ? (await searchMemories("stock")).results
      : route === "ask" ? (await askQuestion("stock")).results
      : (await askRecallQuestion("stock", { me, scope: { keyword: "Recipe" } })).results;
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe({ list: "/api/memories?", search: "/api/search?q=stock", ask: "/api/ask", scoped: "/api/ask/scoped" }[route]);
    expect(returned[0]).toEqual({ ...memory, recipePreview: preview });
    for (const result of returned.slice(1)) {
      expect(result).toEqual(memory);
      expect(result).not.toHaveProperty("recipePreview");
    }
  });
});

describe("Recall controls and answer identity", () => {
  it("derives keyword intersections, category and Pinned without including outdated visibility", () => {
    expect(scopeFromRecallFilters({ keyword: null, selected: null })).toBeUndefined();
    expect(scopeFromRecallFilters({ keyword: null, selected: "pinned" })).toEqual({ pinned: true });
    expect(scopeFromRecallFilters({ keyword: " ReCiPe ", selected: null })).toEqual({ keyword: "ReCiPe" });
    expect(scopeFromRecallFilters({ keyword: " ReCiPe ", selected: "pinned" })).toEqual({ keyword: "ReCiPe", pinned: true });
    for (const category of CATEGORIES) {
      expect(scopeFromRecallFilters({ keyword: "Recipe", selected: category })).toEqual({ keyword: "Recipe", category });
      expect(scopeFromRecallFilters({ keyword: null, selected: category })).toEqual({ category });
    }
    const controls = { keyword: "Recipe", selected: "hobbies", archived: true } as const;
    expect(scopeFromRecallFilters(controls)).toEqual({ keyword: "Recipe", category: "hobbies" });
    expect(scopeFromRecallFilters({ ...controls, keyword: null })).toEqual({ category: "hobbies" });
    for (const filters of [{ keyword: " ", selected: null }, { keyword: null, selected: "" },
      { keyword: "Recipe", selected: "Hobbies" }, { keyword: "a,b", selected: "pinned" }]) {
      expect(() => scopeFromRecallFilters(filters as RecallFilters)).toThrow("Invalid Ask scope");
    }
  });
  it("keys every context dimension deterministically and normalizes keyword identity", () => {
    const input = { question: " What soup? ", keyword: " ReCiPe ", selected: "hobbies", archived: false, refreshKey: 4 } as const;
    const key = recallContextKey(input);
    expect(recallContextKey({ ...input, question: "What soup?", keyword: "recipe" })).toBe(key);
    for (const patch of [{ question: "Other?" }, { keyword: "Recipes" }, { keyword: null },
      { selected: "people" as const }, { selected: "pinned" as const }, { selected: null }, { archived: true }, { refreshKey: 5 }]) {
      expect(recallContextKey({ ...input, ...patch })).not.toBe(key);
    }
    expect(() => recallContextKey({ ...input, keyword: "a,b", selected: null })).toThrow("Invalid Ask scope");
  });
});

describe("filtered Ask requests", () => {
  it.each<AskScope>([{ keyword: " ReCiPe " }, { category: "hobbies" }, { pinned: true },
    { keyword: "Recipe", category: "hobbies" }, { keyword: "Recipe", pinned: true },
    { keyword: "Recipe", category: "hobbies", pinned: true }])("sends one scoped POST for %j", async (scope) => {
    vi.spyOn(Intl, "DateTimeFormat").mockReturnValue({ resolvedOptions: () => ({ timeZone: "America/New_York" }) } as Intl.DateTimeFormat);
    const fetch = fakeFetch();
    const signal = new AbortController().signal;
    expect(await askRecallQuestion("  What soup?  ", { me, scope, signal })).toEqual(answer);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/ask/scoped");
    expect(init).toMatchObject({ method: "POST", signal, credentials: "same-origin" });
    expect(new Headers(init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(init!.body as string)).toEqual({ question: "What soup?", timeZone: "America/New_York",
      scope: { ...scope, ...(scope.keyword === undefined ? {} : { keyword: scope.keyword.trim() }) } });
  });
  const sparse = new Array(2); sparse[1] = "scoped-ask-v1";
  const unsupported = [undefined, null, "scoped-ask-v1", [], ["recipe-v1"], ["SCOPED-ASK-V1"],
    ["scoped-ask-v1", 1], ["scoped-ask-v1", null], ["scoped-ask-v1", {}], sparse];
  it.each(unsupported.map((capabilities) => [capabilities]))("blocks scoped Ask but preserves old-server Ask and search for capabilities %j", async (capabilities) => {
    const legacy = { aiEnabled: true, capabilities };
    const fetch = fakeFetch();
    expect(supportsScopedAsk(legacy)).toBe(false);
    expect(recallAskBlocker(legacy, { pinned: true })).toMatch(/doesn't support.*filtered/);
    await expect(askRecallQuestion("Soup?", { me: legacy, scope: { pinned: true } })).rejects.toMatchObject({ code: "ask_unavailable" });
    expect(fetch).not.toHaveBeenCalled();
    const signal = new AbortController().signal;
    await askRecallQuestion("  Soup?  ", { me: legacy, signal });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe("/api/ask");
    expect(fetch.mock.calls[0]![1]?.signal).toBe(signal);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toEqual({ question: "Soup?", timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone });
    await searchMemories("soup", { keyword: "Recipe", category: "hobbies", pinned: true, archived: true, signal });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]![0]).toBe("/api/search?q=soup&archived=1&category=hobbies&pinned=1&keyword=Recipe");
  });
  it("keeps outdated visibility out of both filtered and unfiltered requests on a capable server", async () => {
    const fetch = fakeFetch();
    for (const selected of [null, "pinned"] as const) {
      const controls = { keyword: null, selected, archived: true };
      await askRecallQuestion("Soup?", { me, scope: scopeFromRecallFilters(controls) });
    }
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/ask", "/api/ask/scoped"]);
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).not.toHaveProperty("scope");
    expect(JSON.parse(fetch.mock.calls[1]![1]!.body as string).scope).toEqual({ pinned: true });
  });
  it.each([null, {}, [], { keyword: "" }, { keyword: " " }, { keyword: "a,b" },
    { keyword: "x".repeat(MAX_CUSTOM_KEYWORD_LENGTH + 1) }, { category: "Hobbies" }, { category: "" },
    { pinned: false }, { keyword: "Recipe", archived: true }, { keyword: "Recipe", foreign: 1 },
    { pinned: true, keyword: undefined }, { pinned: true, category: null }, { keyword: "Recipe", [Symbol("foreign")]: true }])
    ("rejects an invalid supplied scope without a global fallback: %j", async (scope) => {
      const fetch = fakeFetch();
      await expect(askRecallQuestion("Soup?", { me, scope: scope as AskScope })).rejects.toMatchObject({ code: "invalid_scope" });
      expect(fetch).not.toHaveBeenCalled();
    });
  it("blocks AI-off and blank questions without requests", async () => {
    const fetch = fakeFetch();
    for (const aiEnabled of [false, undefined, "true"]) {
      for (const scope of [undefined, { pinned: true } as const]) {
        await expect(askRecallQuestion("Soup?", { me: { ...me, aiEnabled }, scope })).rejects.toMatchObject({ code: "ask_unavailable", message: expect.stringContaining("AI is off") });
      }
    }
    await expect(askRecallQuestion("  ", { me, scope: { pinned: true } })).rejects.toMatchObject({ code: "invalid_question" });
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([401, 404, 500])("propagates HTTP %i and never retries globally", async (status) => {
    const fetch = fakeFetch({ error: "server_error", message: "Server explanation" }, status);
    const unauthorized = vi.fn(); onUnauthorized(unauthorized);
    await expect(askRecallQuestion("Soup?", { me, scope: { pinned: true } })).rejects.toMatchObject({ status, code: "server_error", message: "Server explanation" });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/ask/scoped"]);
    expect(unauthorized).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
  });
  it("propagates abort and connection failure without retries", async () => {
    const controller = new AbortController();
    const abort = new DOMException("Aborted", "AbortError");
    const fetch = vi.fn((_path: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(abort), { once: true });
    }));
    vi.stubGlobal("fetch", fetch);
    const pending = askRecallQuestion("Soup?", { me, scope: { pinned: true }, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBe(abort);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/ask/scoped"]);
    fetch.mockRejectedValueOnce(new TypeError("Connection failed"));
    await expect(askRecallQuestion("Soup?", { me, scope: { pinned: true } })).rejects.toMatchObject({ status: 0, code: "offline" });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/ask/scoped", "/api/ask/scoped"]);
  });
});
