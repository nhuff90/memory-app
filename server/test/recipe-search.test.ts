import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditedRecipeCard, RecipeCard } from "../../shared/recipe.js";
import { SearchIndex, type SearchOptions } from "../src/search.js";
import { client, DAY, login, makeContext, type TestContext } from "./helpers.js";

let ctx: TestContext;
afterEach(() => { vi.restoreAllMocks(); ctx?.cleanup(); });
const CARD: RecipeCard = {
  title: "Soup", servings: "", prepTime: "", cookTime: "",
  ingredients: ["1 onion"], steps: ["Simmer gently"], notes: [],
};
const EDIT: EditedRecipeCard = {
  ...CARD, title: "Saffron chowder", ingredients: ["2 fennel bulbs"],
  steps: ["Caramelize slowly"], ingredientHeadings: [],
};

async function recipe(body = "Original onion soup", edit: EditedRecipeCard | null = EDIT) {
  const { memory } = await ctx.store.create({ body, customKeywords: ["Recipe", "Dinner"] });
  const request = ctx.store.smartTags.request(memory.id, "recipe");
  if (request.status !== "requested") throw new Error("Expected recipe request");
  expect(ctx.store.smartTags.finish({ memoryId: memory.id, kind: "recipe", requestId: request.requestId },
    { status: "ready", card: CARD })).toBe(true);
  if (edit) correct(memory.id, edit);
  return memory.id;
}

function correct(id: number, edit: EditedRecipeCard) {
  expect(ctx.store.smartTags.editRecipe(id, ctx.store.smartTags.readRecipe(id).revision!, edit)).toBe(true);
}

async function ids(query: string, options: SearchOptions = {}) {
  return (await ctx.search.search(query, { cardAware: true, ...options })).map((hit) => hit.id);
}

describe("internal card-aware search", () => {
  it("finds edited titles, ingredients and steps without vectors and survives query embedding failure", async () => {
    ctx = makeContext();
    const id = await recipe();
    const empty = new SearchIndex(ctx.db, ctx.embedder, () => ctx.clock.now, () => {});
    for (const query of ["saffron chowder", "fennel", "caramelize"]) {
      expect((await empty.search(query, { cardAware: true })).map((hit) => hit.id)).toEqual([id]);
    }
    ctx.embedder.failQueries = true;
    expect(await ids("fennel")).toEqual([id]);
    expect(await ctx.search.search("fennel", { cardAware: true })).toEqual([
      expect.objectContaining({ id, cardTerms: ["fennel"], similarity: null, keywordRank: 1 }),
    ]);
  });

  it("cleans punctuation, escaping, repeated words and stopwords and bounds query size and terms", async () => {
    ctx = makeContext();
    const id = await recipe();
    ctx.embedder.failQueries = true;
    const base = await ctx.search.search("fenn", { cardAware: true });
    expect(await ctx.search.search('Where is "FENN"* (fenn OR fenn) -?', { cardAware: true })).toEqual(base);
    expect(await ids("CARAMEL")).toEqual([id]);
    expect(await ids("***")).toEqual([]);
    expect(await ids("where is it")).toEqual([]);
    expect(await ids(" ")).toEqual([]);
    expect(await ids(`${"z".repeat(500)} fennel`)).toEqual([]);
    expect(await ids("aa bb cc dd ee ff gg hh ii jj kk ll fennel")).toEqual([]);
  });

  it("keeps original-only and metadata matches and removes corrected and invalidated card-only words immediately", async () => {
    ctx = makeContext();
    const id = await recipe("Original rutabaga soup");
    ctx.embedder.failQueries = true;
    const embeds = ctx.embedder.documentCalls;
    for (const query of ["rutabaga", "Dinner", "fennel"]) expect(await ids(query)).toEqual([id]);
    ctx.db.prepare(`UPDATE memories SET captions = 'earthenware', tags = 'heirloom', photo_text = 'handwritten' WHERE id = ?`).run(id);
    for (const query of ["earthenware", "heirloom", "handwritten"]) expect(await ids(query)).toEqual([id]);
    correct(id, { ...EDIT, title: "Carrot bisque", ingredients: ["3 turnips"], steps: ["Roast"] });
    for (const query of ["saffron", "fennel", "caramelize"]) expect(await ids(query)).toEqual([]);
    expect(await ids("turnip")).toEqual([id]);
    expect(await ids("rutabaga")).toEqual([id]);
    expect(ctx.embedder.documentCalls).toBe(embeds);
    await ctx.store.update(id, { body: "Changed source" });
    expect(await ids("turnip")).toEqual([]);
    expect(ctx.db.prepare(`SELECT * FROM ai_usage`).all()).toEqual([]);
  });

  it.each(["keyword", "clear", "delete"])("stops finding a card after %s invalidation", async (change) => {
    ctx = makeContext();
    const id = await recipe();
    ctx.embedder.failQueries = true;
    if (change === "keyword") await ctx.store.update(id, { customKeywords: [] });
    if (change === "clear") ctx.store.smartTags.clear(id);
    if (change === "delete") await ctx.store.delete(id);
    expect(await ids("fennel")).toEqual([]);
  });

  it("gives overlapping sources and repeated ingredients only one lexical vote, with stable ties and limits", async () => {
    ctx = makeContext();
    const first = await recipe("onion soup", null);
    const second = await recipe("onion soup", null);
    ctx.embedder.failQueries = true;
    const before = await ctx.search.search("onion", { cardAware: true });
    correct(first, { ...EDIT, ingredients: ["onion", "onion", "onion"] });
    const after = await ctx.search.search("onion onion ONION", { cardAware: true });
    expect(after).toEqual(before);
    expect(after.map((hit) => hit.id)).toEqual([first, second]);
    expect(await ids("onion", { limit: 1 })).toEqual([first]);
    // Source-only and card-only evidence for the same word are equally one vote.
    correct(first, { ...EDIT, ingredients: ["fennel"] });
    expect((await ctx.search.search("onion", { cardAware: true })).map((hit) => hit.score))
      .toEqual(before.map((hit) => hit.score));
  });

  it("ranks an old exact card title above a recent weak meaning-only hit and retains semantic retrieval", async () => {
    ctx = makeContext();
    const card = await recipe("Old recipe", { ...EDIT, title: "Attic" });
    ctx.db.prepare(`UPDATE memories SET created_at = created_at - ? WHERE id = ?`).run(300 * DAY, card);
    const { memory: semantic } = await ctx.store.create({ body: "tools in the loft" });
    expect(await ids("attic")).toEqual([card, semantic.id]);
    expect(await ids("tablet")).toEqual([]);
    const { memory } = await ctx.store.create({ body: "ipad in gym" });
    expect(await ids("tablet")).toEqual([memory.id]);
  });

  it("keeps internal defaults, disabled, strict and Related source-only while HTTP search opts in", async () => {
    ctx = makeContext();
    const id = await recipe();
    expect(await ctx.search.search("fennel")).toEqual([]);
    expect(await ids("fennel", { cardAware: false })).toEqual([]);
    expect(await ids("fennel", { strict: true, minSimilarity: 0 })).toEqual([]);
    const { memory: source } = await ctx.store.create({ body: "fennel" });
    expect(await ctx.search.related(ctx.store, source.id)).toEqual([]);
    const api = client(ctx.app, await login(ctx.app));
    const response = await api.get("/api/search?q=saffron");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ results: [{ ...ctx.store.require(id), recipePreview: {
      title: "Saffron chowder", yield: "", prepTime: "", cookTime: "", edited: true, excerpt: "Saffron chowder",
    } }] });
    expect(await (await api.get("/api/search?q=saffron&strict=1")).json()).toEqual({ results: [] });
    expect(await ids("saffron")).toEqual([id]);
  });

  it.each(["card", "source"] as const)("keeps a rare %s word ahead of newer common matches beyond the cap", async (path) => {
    ctx = makeContext();
    const target = path === "card"
      ? await recipe("Old recipe")
      : (await ctx.store.create({ body: "saffron" })).memory.id;
    ctx.clock.now += DAY;
    for (let i = 0; i < 75; i++) await ctx.store.create({ body: "onion" });
    ctx.embedder.failQueries = true;
    const hits = await ctx.search.search("saffron onion", { cardAware: true });
    expect(hits[0]).toMatchObject({ id: target, keywordRank: 1, similarity: null });
    expect(hits).toHaveLength(30);
    if (path === "source") {
      expect(hits[0]?.cardTerms).toBeUndefined();
      expect((await ctx.search.search("saffron onion"))[0]?.id).toBe(target);
    } else {
      expect(hits[0]?.cardTerms).toEqual(["saffron"]);
    }
  });

  it("keeps an older exact card title ahead of more than a window of newer prefix matches", async () => {
    ctx = makeContext();
    const target = await recipe("Old recipe", { ...EDIT, title: "Ham" });
    ctx.clock.now += DAY;
    for (let i = 0; i < 75; i++) await ctx.store.create({ body: "hammer" });
    ctx.embedder.failQueries = true;
    const hits = await ctx.search.search("ham", { cardAware: true });
    expect(hits[0]).toMatchObject({ id: target, keywordRank: 1, cardTerms: ["ham"] });
    expect(hits).toHaveLength(30);
    correct(target, { ...EDIT, title: "Roast" });
    expect(await ids("ham", { limit: 100 })).not.toContain(target);
  });

  it("keeps an exact card title ahead of weak semantics beyond a full lexical window", async () => {
    ctx = makeContext();
    const card = await recipe("Old recipe", { ...EDIT, title: "Attic" });
    ctx.db.prepare(`UPDATE memories SET created_at = created_at - ? WHERE id = ?`).run(300 * DAY, card);
    for (let i = 0; i < 75; i++) {
      const { memory } = await ctx.store.create({ body: "attic" });
      ctx.search.vectors.delete(memory.id); // Exercise lexical-only candidates across the whole window.
    }
    const { memory: semantic } = await ctx.store.create({ body: "tools in the loft" });
    const hits = await ctx.search.search("attic", { cardAware: true, limit: 100 });
    expect(hits.find((hit) => hit.id === card)?.keywordRank).toBe(1);
    expect(hits.find((hit) => hit.id === semantic.id)?.keywordRank).toBeNull();
    expect(hits.map((hit) => hit.id).indexOf(card)).toBeLessThan(hits.map((hit) => hit.id).indexOf(semantic.id));
  });

  it("interleaves strong meaning-only hits when ordinary lexical hits fill the default limit", async () => {
    ctx = makeContext();
    for (let i = 0; i < 30; i++) await ctx.store.create({ body: "kitchen shelf paint brush" });
    const { memory } = await ctx.store.create({ body: "ipad" });
    const ordinary = await ctx.search.search("tablet kitchen");
    const aware = await ctx.search.search("tablet kitchen", { cardAware: true });
    expect(aware).toHaveLength(30);
    expect(aware.find((hit) => hit.id === memory.id)).toMatchObject({ keywordRank: null });
    expect(aware).toEqual(ordinary);
  });

  it.each(["card", "source", "vector"] as const)("applies combined filters before the %s candidate cap", async (path) => {
    ctx = makeContext();
    // Each decoy violates just one condition. Together they exceed both old candidate windows.
    for (let i = 0; i < 200; i++) {
      const id = await recipe(path === "source" ? "fennel" : path === "vector" ? "ipad" : "Original note");
      ctx.db.prepare(`UPDATE memories SET category = ?, pinned = ?, archived_at = ? WHERE id = ?`)
        .run(i % 4 === 0 ? "people" : "hobbies", i % 4 === 1 ? 0 : 1, i % 4 === 2 ? 1 : null, id);
      if (i % 4 === 3) await ctx.store.update(id, { customKeywords: ["Recipe", "Dinnertime"] });
    }
    const target = await recipe(path === "source" ? "fennel" : path === "vector" ? "ipad gym" : "Original note");
    const excluded = await recipe(path === "source" ? "fennel" : path === "vector" ? "ipad" : "Original note");
    ctx.db.prepare(`UPDATE memories SET category = 'hobbies', pinned = 1 WHERE id IN (?, ?)`).run(target, excluded);
    const options: SearchOptions = { category: "hobbies", pinned: true, keyword: " DINNER ", excludeId: excluded, limit: 1 };
    const query = path === "vector" ? "tablet" : "fennel";
    if (path === "source") options.cardAware = false;
    expect(await ids(query, options)).toEqual([target]);
    await ctx.store.update(target, { archived: true });
    expect(await ids(query, options)).toEqual([]);
    expect(await ids(query, { ...options, includeArchived: true, limit: 60 })).toContain(target);
    // Exact keyword identity must not include the otherwise eligible Dinnertime decoys.
    expect(await ids(query, { ...options, includeArchived: true, excludeId: target })).not.toContain(target);
  });

  it.each(["category", "active"])("filters vectors by %s before their cap even without other filters", async (filter) => {
    ctx = makeContext();
    for (let i = 0; i < 190; i++) {
      const { memory } = await ctx.store.create({ body: "ipad" });
      ctx.db.prepare(`UPDATE memories SET category = 'people', archived_at = ? WHERE id = ?`)
        .run(filter === "active" ? 1 : null, memory.id);
    }
    const { memory } = await ctx.store.create({ body: "ipad gym" });
    ctx.db.prepare(`UPDATE memories SET category = 'hobbies' WHERE id = ?`).run(memory.id);
    expect(await ids("tablet", filter === "category" ? { category: "hobbies" } : {})).toEqual([memory.id]);
  });

  it("exposes archived card matches only on opt-in and restores them without a rebuild", async () => {
    ctx = makeContext();
    const id = await recipe();
    ctx.embedder.failQueries = true;
    await ctx.store.update(id, { archived: true });
    expect(await ids("fennel")).toEqual([]);
    expect(await ids("fennel", { includeArchived: true })).toEqual([id]);
    await ctx.store.update(id, { archived: false });
    expect(await ids("fennel")).toEqual([id]);
  });
});
