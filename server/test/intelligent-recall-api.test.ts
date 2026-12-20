import { afterEach, describe, expect, it, vi } from "vitest";
import { SCOPED_ASK_CAPABILITY } from "../../shared/askScope.js";
import type { EditedRecipeCard, RecipeCard, RecipeResponse } from "../../shared/recipe.js";
import type { AskResponse, CreatedApiToken, MeResponse, Memory, MemoryList, SearchResponse } from "../../shared/types.js";
import { formatNotes, NOTHING_FOUND } from "../src/ask.js";
import { exportSnapshot } from "../src/export.js";
import { FakeLlm } from "./fakeLlm.js";
import { client, fakeJpeg, login, makeContext, type TestContext } from "./helpers.js";

let ctx: TestContext;
afterEach(() => { vi.restoreAllMocks(); ctx?.cleanup(); });
const BODY = "Original soup\n6 cups stock\n2 carrots\nSimmer for an hour.";
const CARD: RecipeCard = { title: "Original soup", servings: "8", prepTime: "10 minutes", cookTime: "60 minutes",
  ingredients: ["6 cups stock", "2 carrots"], steps: ["Simmer for an hour."], notes: [] };
const EDIT: EditedRecipeCard = { title: "Weeknight soup", servings: "4", prepTime: "5 minutes", cookTime: "20 minutes",
  ingredients: ["4 cups stock", "1 fennel bulb"], steps: ["Simmer briefly."], notes: [], ingredientHeadings: [] };

async function setup(ai = true) {
  const llm = new FakeLlm(() => ({ json: { answer: "Fixture answer.", used_ids: [] } }));
  const kick = vi.fn();
  ctx = makeContext({ app: { llm: ai ? llm : null, recipeWorker: { kick } } });
  return { api: client(ctx.app, await login(ctx.app)), llm, kick };
}

async function recipe(edit: EditedRecipeCard | null = EDIT) {
  const { memory } = await ctx.store.create({ body: BODY, customKeywords: ["Recipe", "Dinner"],
    photos: [{ full: fakeJpeg(), thumb: fakeJpeg() }] });
  const request = ctx.store.smartTags.request(memory.id, "recipe");
  if (request.status !== "requested") throw new Error("Expected recipe request");
  expect(ctx.store.smartTags.finish({ memoryId: memory.id, kind: "recipe", requestId: request.requestId },
    { status: "ready", card: CARD })).toBe(true);
  if (edit) expect(ctx.store.smartTags.editRecipe(memory.id, ctx.store.smartTags.readRecipe(memory.id).revision!, edit)).toBe(true);
  return ctx.store.require(memory.id);
}

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return await response.json() as T;
}
const promptIds = (llm: FakeLlm) => [...llm.lastContent.matchAll(/^\[#(\d+) \|/gm)].map((match) => Number(match[1]));
const ids = (memories: Memory[]) => memories.map((memory) => memory.id);
const withoutPreview = ({ recipePreview: _preview, ...memory }: Memory) => memory;

describe("signed-in intelligent recall handlers", () => {
  it.each([true, false])("advertises scoped Ask independently of aiEnabled (%s), and permits AI-off reads", async (ai) => {
    const { api, llm, kick } = await setup(ai);
    const memory = await recipe();
    const meResponse = await api.get("/api/me");
    expect(meResponse.headers.get("cache-control")).toBe("no-store");
    const me = await json<MeResponse>(meResponse);
    expect(me.aiEnabled).toBe(ai);
    expect(me.capabilities).toContain(SCOPED_ASK_CAPABILITY);
    const list = await json<MemoryList>(await api.get("/api/memories"));
    expect(list.memories[0]?.recipePreview?.title).toBe(EDIT.title);
    const search = await json<SearchResponse>(await api.get("/api/search?q=fennel"));
    expect(ids(search.results)).toEqual([memory.id]);
    expect(search.results[0]?.recipePreview?.excerpt).toBe("1 fennel bulb");
    const answer = await api.postJson("/api/ask/scoped", { question: "fennel", scope: { keyword: "Dinner" } });
    expect(answer.status).toBe(ai ? 200 : 503);
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(llm.requests).toHaveLength(ai ? 1 : 0);
    expect(kick).not.toHaveBeenCalled();
  });

  it("requires a session, rejects foreign origins and malformed JSON before any provider", async () => {
    const { api, llm } = await setup();
    const key = await json<CreatedApiToken>(await api.postJson("/api/tokens", { name: "fixture" }), 201);
    const query = vi.spyOn(ctx.embedder, "embedQuery");
    const body = JSON.stringify({ question: "soup", scope: { pinned: true } });
    const credentials: Record<string, string>[] = [{}, { authorization: `Bearer ${key.token}` }];
    for (const headers of credentials) {
      const response = await ctx.app.request("/api/ask/scoped", { method: "POST",
        headers: { ...headers, "content-type": "application/json" }, body });
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect((await api.send("/api/ask/scoped", { method: "POST", body,
      headers: { "content-type": "application/json", origin: "https://foreign.test", host: "localhost" } })).status).toBe(403);
    expect((await api.send("/api/ask/scoped", { method: "POST", body: "{",
      headers: { "content-type": "application/json" } })).status).toBe(400);
    expect(query).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(0);
  });

  it("rejects missing, blank, malformed and unknown selectors without silently asking globally", async () => {
    const { api, llm } = await setup();
    await recipe();
    const query = vi.spyOn(ctx.embedder, "embedQuery");
    const invalid = [undefined, null, {}, [], "Dinner", { keyword: " " }, { keyword: "a,b" }, { keyword: "x".repeat(41) },
      { keyword: 3 }, { category: "Recipe" }, { pinned: false }, { pinned: "true" }, { archived: true },
      { pinned: true, unexpected: true }, JSON.parse('{"__proto__":{"pinned":true}}') as unknown];
    for (const scope of invalid) {
      const response = await api.postJson("/api/ask/scoped", { question: "soup", scope });
      expect(response.status, JSON.stringify(scope)).toBe(400);
      expect((await response.json() as { message: string }).message).toBeTruthy();
    }
    for (const extra of [{ question: " " }, { question: "x".repeat(501) }, { extra: true }, { timeZone: "Not/AZone" }]) {
      expect((await api.postJson("/api/ask/scoped", { question: "soup", scope: { pinned: true }, ...extra })).status).toBe(400);
    }
    for (const scope of [null, {}, { keyword: "Dinner" }]) {
      expect((await api.postJson("/api/ask", { question: "soup", scope })).status).toBe(400);
    }
    expect(query).not.toHaveBeenCalled();
    expect(llm.requests).toHaveLength(0);
  });

  it.each([{ keyword: " dinner " }, { pinned: true, category: "hobbies" },
    { keyword: "Dinner", pinned: true, category: "hobbies" }])("intersects scope %j in prompt, citations and previews", async (scope) => {
    const { api, llm } = await setup();
    const included = await recipe();
    await ctx.store.update(included.id, { pinned: true, category: "hobbies" });
    await ctx.store.saveCaption(included.photos[0]!.id, "6 cups stock", "2 carrots\n6 cups stock");
    const { memory: decoy } = await ctx.store.create({ body: "Dinner fennel forbidden", photos: [{ full: fakeJpeg(), thumb: fakeJpeg() }] });
    await ctx.store.saveCaption(decoy.photos[0]!.id, "soup", "Dinner fennel unrelated secret");
    ctx.db.prepare("UPDATE memories SET category = 'work', tags = ? WHERE id = ?").run(JSON.stringify(["Dinner"]), decoy.id);
    const archived = await recipe();
    await ctx.store.update(archived.id, { archived: true, pinned: true, category: "hobbies" });
    llm.reply({ json: { answer: "Use four cups.", used_ids: [included.id, decoy.id, archived.id, 9999] } });
    const response = await api.postJson("/api/ask/scoped", { question: "How much stock?", timeZone: "UTC", scope });
    const result = await json<AskResponse>(response);
    expect(result.message).toBe(result.answer);
    expect(result.usedIds).toEqual([included.id]);
    expect(ids(result.results)).toEqual([included.id]);
    expect(promptIds(llm)).toEqual([included.id]);
    expect(llm.lastContent).toContain("4 cups stock");
    for (const excluded of ["6 cups", "2 carrots", "unrelated secret", "forbidden"]) expect(llm.lastContent).not.toContain(excluded);
    expect(result.results[0]?.recipePreview?.excerpt).toBe("4 cups stock");
    expect(result.results[0]?.body).toBe(BODY);
    expect(ctx.db.prepare("SELECT kind FROM ai_usage").all()).toEqual([{ kind: "ask" }]);
  });

  it("never broadens empty or literal malicious keyword scopes", async () => {
    const { api, llm } = await setup();
    await recipe();
    for (const keyword of ["Missing", "' OR 1=1 --", "Dinner*", "<script>"]) {
      const result = await json<AskResponse>(await api.postJson("/api/ask/scoped", { question: "soup", scope: { keyword } }));
      expect(result).toEqual({ answer: NOTHING_FOUND, message: NOTHING_FOUND, usedIds: [], results: [] });
    }
    expect(llm.requests).toHaveLength(0);
    expect(ctx.db.prepare("SELECT * FROM ai_usage").all()).toEqual([]);
  });

  it("opts session Ask into card-only retrieval above the small-library fallback while keeping Shortcuts evidence", async () => {
    const { api, llm } = await setup();
    const memory = await recipe();
    for (let index = 0; index < 51; index++) await ctx.store.create({ body: `unrelated keepsake ${index}` });
    const key = await json<CreatedApiToken>(await api.postJson("/api/tokens", { name: "fixture" }), 201);
    const siri = (body: unknown) => ctx.app.request("/api/ask", { method: "POST",
      headers: { authorization: `Bearer ${key.token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    llm.reply({ json: { answer: "Fennel.", used_ids: [memory.id] } });
    const web = await json<AskResponse>(await api.postJson("/api/ask", { question: "fennel", cardAware: false }));
    expect(ids(web.results)).toEqual([memory.id]);
    expect(web.results[0]?.recipePreview?.title).toBe(EDIT.title);
    expect(llm.lastContent).toContain("Saved edited recipe:");
    const bulk = vi.spyOn(ctx.store.smartTags, "readyRecipeCards");
    expect(await json<AskResponse>(await siri({ question: "fennel", cardAware: true })))
      .toEqual({ answer: NOTHING_FOUND, message: NOTHING_FOUND, usedIds: [], results: [] });
    llm.reply({ json: { answer: "Original.", used_ids: [memory.id] } });
    const old = await json<AskResponse>(await siri({ question: "carrots", timeZone: "UTC", cardAware: true }));
    expect(old.results).toEqual([memory]);
    expect(llm.lastContent).toBe(`Question: carrots\n\nNotes, newest first:\n${formatNotes([memory], "UTC")}`);
    expect(bulk).not.toHaveBeenCalled();
    expect((await siri({ question: "soup", scope: { pinned: true } })).status).toBe(400);
  });

  it("adds compact previews in one bounded query per page without changing pagination or editor data", async () => {
    const { api, llm, kick } = await setup();
    for (let index = 0; index < 5; index++) { ctx.clock.now++; await recipe(index === 0 ? null : EDIT); }
    const original = exportSnapshot(ctx.store);
    const jobs = ctx.db.prepare("SELECT * FROM smart_tag_jobs").all();
    const embeds = ctx.embedder.documentCalls;
    const bulk = vi.spyOn(ctx.store.smartTags, "readyRecipeCards");
    const single = vi.spyOn(ctx.store.smartTags, "readRecipe");
    const request = vi.spyOn(ctx.store.smartTags, "request");
    const prepare = vi.spyOn(ctx.db, "prepare");
    let cursor: string | null = null;
    const seen: number[] = [];
    do {
      const expected = ctx.store.list({ limit: 2, cursor });
      bulk.mockClear(); prepare.mockClear();
      const response = await api.get(`/api/memories?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const page = await json<MemoryList>(response);
      expect(page.nextCursor).toBe(expected.nextCursor);
      expect(page.memories.map(withoutPreview)).toEqual(expected.memories);
      expect(bulk).toHaveBeenCalledExactlyOnceWith(ids(page.memories));
      expect(prepare.mock.calls.filter(([sql]) => sql.includes("FROM smart_tag_jobs"))).toHaveLength(1);
      for (const memory of page.memories) {
        expect(Object.keys(memory.recipePreview!).sort()).toEqual(["cookTime", "edited", "prepTime", "title", "yield"]);
      }
      seen.push(...ids(page.memories)); cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(5);
    expect(single).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
    expect(kick).not.toHaveBeenCalled(); expect(llm.requests).toHaveLength(0);
    expect(ctx.embedder.documentCalls).toBe(embeds);
    expect(ctx.db.prepare("SELECT * FROM smart_tag_jobs").all()).toEqual(jobs);
    expect(exportSnapshot(ctx.store)).toEqual(original);
    expect(await json<Memory>(await api.get(`/api/memories/${seen[0]}`))).toEqual(ctx.store.require(seen[0]!));
  });

  it("reads saved card edits immediately; original-only hits never show superseded card values", async () => {
    const { api, llm, kick } = await setup();
    const memory = await recipe();
    const search = async (q: string) => json<SearchResponse>(await api.get(`/api/search?q=${encodeURIComponent(q)}`));
    expect((await search("carrots")).results[0]?.recipePreview).not.toHaveProperty("excerpt");
    expect((await search("stock")).results[0]?.recipePreview?.excerpt).toBe("4 cups stock");
    const ready = await json<RecipeResponse>(await api.get(`/api/memories/${memory.id}/recipe`));
    const edit = { ...EDIT, title: "New soup", ingredients: ["3 cups stock", "<b>saffron</b>"], servings: "" };
    await json<RecipeResponse>(await api.send(`/api/memories/${memory.id}/recipe`, { method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedUpdatedAt: memory.updatedAt, expectedRevision: ready.revision, card: edit }) }));
    expect((await search("fennel")).results).toEqual([]);
    const result = (await search("saffron")).results[0]!;
    expect(result.recipePreview).toMatchObject({ title: "New soup", yield: "", edited: true, excerpt: "<b>saffron</b>" });
    expect(withoutPreview(result)).toEqual(memory);
    expect((await search("stock")).results[0]?.recipePreview?.excerpt).toBe("3 cups stock");
    expect(kick).not.toHaveBeenCalled(); expect(llm.requests).toHaveLength(0);
  });

  it.each(["unknown", "malformed", "stale", "pending", "failed", "untagged"])("omits %s cards from previews and card-only matches", async (state) => {
    const { api } = await setup(false);
    const memory = await recipe();
    if (state === "unknown") ctx.db.prepare("UPDATE smart_tag_jobs SET format_version = 999").run();
    if (state === "malformed") ctx.db.prepare("UPDATE smart_tag_jobs SET result_json = '{}'").run();
    if (state === "stale") ctx.db.prepare("UPDATE smart_tag_jobs SET source_digest = 'old'").run();
    if (state === "pending" || state === "failed") {
      ctx.store.smartTags.clear(memory.id);
      const request = ctx.store.smartTags.request(memory.id, "recipe");
      if (request.status !== "requested") throw new Error("Expected pending fixture");
      if (state === "failed") ctx.store.smartTags.finish({ memoryId: memory.id, kind: "recipe", requestId: request.requestId },
        { status: "failed", reason: "invalid_reply" });
    }
    if (state === "untagged") await ctx.store.update(memory.id, { customKeywords: [] });
    const list = await json<MemoryList>(await api.get("/api/memories"));
    expect(list.memories[0]).not.toHaveProperty("recipePreview");
    expect((await json<SearchResponse>(await api.get("/api/search?q=fennel"))).results).toEqual([]);
  });

  it("keeps strict search and Related unchanged, and unrelated photo text searchable", async () => {
    const { api, llm, kick } = await setup();
    const memory = await recipe();
    const { memory: photo } = await ctx.store.create({ body: "Travel receipt", photos: [{ full: fakeJpeg(), thumb: fakeJpeg() }] });
    await ctx.store.savePhotoText(photo.photos[0]!.id, "saffron market receipt");
    const expectedStrict = ctx.store.getMany((await ctx.search.search("soup", { strict: true })).map((hit) => hit.id));
    const expectedRelated = await ctx.search.related(ctx.store, memory.id);
    const bulk = vi.spyOn(ctx.store.smartTags, "readyRecipeCards");
    expect((await json<SearchResponse>(await api.get("/api/search?q=soup&strict=1"))).results).toEqual(expectedStrict);
    expect((await json<SearchResponse>(await api.get(`/api/memories/${memory.id}/related`))).results).toEqual(expectedRelated);
    expect(bulk).not.toHaveBeenCalled();
    const result = await json<SearchResponse>(await api.get("/api/search?q=saffron"));
    expect(ids(result.results)).toEqual([photo.id]);
    expect(result.results[0]).not.toHaveProperty("recipePreview");
    expect(kick).not.toHaveBeenCalled(); expect(llm.requests).toHaveLength(0);
  });

  it("applies each selector before limits and never refills from outside the requested intersection", async () => {
    const { api, llm } = await setup();
    for (let index = 0; index < 65; index++) {
      const { memory } = await ctx.store.create({ body: "fennel forbidden", customKeywords: index % 3 === 0 ? [] : ["Dinner"] });
      await ctx.store.update(memory.id, { pinned: index % 3 !== 1, category: index % 3 === 2 ? "work" : "hobbies" });
    }
    for (let index = 0; index < 51; index++) {
      const { memory } = await ctx.store.create({ body: `keepsake ${index}`, customKeywords: ["Dinner"] });
      await ctx.store.update(memory.id, { pinned: true, category: "hobbies" });
    }
    const memory = await recipe();
    await ctx.store.update(memory.id, { pinned: true, category: "hobbies" });
    llm.reply({ json: { answer: "Fennel.", used_ids: [memory.id, 1] } });
    const result = await json<AskResponse>(await api.postJson("/api/ask/scoped",
      { question: "fennel", scope: { keyword: "Dinner", pinned: true, category: "hobbies" } }));
    expect(promptIds(llm)).toEqual([memory.id]);
    expect(result.usedIds).toEqual([memory.id]);
    expect(ids(result.results)).toEqual([memory.id]);
  });

  it.each(["/api/ask", "/api/ask/scoped"])("withholds an answer after a recipe-only change during %s and preserves citation order on retry", async (path) => {
    const { api, llm, kick } = await setup();
    const first = await recipe();
    const second = await recipe();
    const complete = llm.complete.bind(llm);
    vi.spyOn(llm, "complete").mockImplementationOnce(async (request) => {
      const result = await complete(request);
      expect(ctx.store.smartTags.editRecipe(first.id, ctx.store.smartTags.readRecipe(first.id).revision!,
        { ...EDIT, title: "Newest card", ingredients: ["3 cups stock"] })).toBe(true);
      return result;
    });
    const body = { question: "stock", ...(path.endsWith("/scoped") ? { scope: { keyword: "Dinner" } } : {}) };
    llm.reply({ json: { answer: "Use 4 cups.", used_ids: [second.id, first.id] } });
    const conflict = await api.postJson(path, body);
    expect(conflict.headers.get("cache-control")).toBe("no-store");
    expect(await json(conflict, 409)).toEqual({ error: "ask_sources_changed", message: expect.any(String) });
    expect(llm.requests).toHaveLength(1);
    expect(llm.lastContent).not.toContain("3 cups stock");
    expect(ctx.store.require(first.id).updatedAt).toBe(first.updatedAt);
    expect(ctx.db.prepare("SELECT kind FROM ai_usage").all()).toEqual([{ kind: "ask" }]);
    llm.reply({ json: { answer: "Four and three cups.", used_ids: [second.id, first.id] } });
    const result = await json<AskResponse>(await api.postJson(path, body));
    expect(llm.lastContent).toContain("3 cups stock");
    expect(ids(result.results)).toEqual([second.id, first.id]);
    expect(result.usedIds).toEqual([second.id, first.id]);
    expect(result.results[1]?.recipePreview).toMatchObject({ title: "Newest card", excerpt: "3 cups stock" });
    expect(result.results.map(withoutPreview)).toEqual([second, first]);
    expect(kick).not.toHaveBeenCalled();
  });

  it.each(["unpin", "archive", "delete", "remove keyword", "change category"])(
    "discards the whole response when a note leaves the filters during Ask (%s)", async (change) => {
      const { api, llm } = await setup();
      const source = await recipe();
      await ctx.store.update(source.id, { pinned: true, category: "hobbies" });
      const complete = llm.complete.bind(llm);
      vi.spyOn(llm, "complete").mockImplementationOnce(async (request) => {
        const result = await complete(request);
        if (change === "unpin") await ctx.store.update(source.id, { pinned: false });
        if (change === "archive") await ctx.store.update(source.id, { archived: true });
        if (change === "delete") await ctx.store.delete(source.id);
        if (change === "remove keyword") await ctx.store.update(source.id, { customKeywords: ["Recipe"] });
        if (change === "change category") await ctx.store.update(source.id, { category: "work" });
        return result;
      });
      llm.reply({ json: { answer: "Use 4 cups.", used_ids: [source.id] } });
      const ask = () => api.postJson("/api/ask/scoped", {
        question: "How much stock?", scope: { keyword: "Dinner", pinned: true, category: "hobbies" },
      });
      expect(await json(await ask(), 409)).toEqual({ error: "ask_sources_changed", message: expect.any(String) });
      expect(await json(await ask())).toEqual({ answer: NOTHING_FOUND, message: NOTHING_FOUND, usedIds: [], results: [] });
      expect(llm.requests).toHaveLength(1);
    },
  );

  it("checks uncited evidence, but ignores edits outside the supplied notes", async () => {
    const { api, llm } = await setup();
    const { memory } = await ctx.store.create({ body: "Use 4 cups.", customKeywords: ["Dinner"] });
    const { memory: outside } = await ctx.store.create({ body: "spare keys" });
    const complete = llm.complete.bind(llm);
    const ask = () => api.postJson("/api/ask/scoped", { question: "stock", scope: { keyword: "Dinner" } });
    const changeDuringAsk = (id: number) => vi.spyOn(llm, "complete").mockImplementationOnce(async (request) => {
      const result = await complete(request);
      await ctx.store.update(id, { body: "New text" });
      return result;
    });
    changeDuringAsk(outside.id);
    expect((await ask()).status).toBe(200);
    changeDuringAsk(memory.id);
    expect(await json(await ask(), 409)).toMatchObject({ error: "ask_sources_changed" });
    expect(llm.requests).toHaveLength(2);
  });
});
