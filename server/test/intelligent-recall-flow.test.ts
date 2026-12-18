import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it } from "vitest";
import type { EditedRecipeCard, RecipeCard, RecipeResponse } from "../../shared/recipe.js";
import type { AskResponse, Memory, MemoryList, SearchResponse } from "../../shared/types.js";
import { UsageLog } from "../src/ai.js";
import { NOTHING_FOUND } from "../src/ask.js";
import { RECIPE_PROMPT } from "../src/recipe.js";
import { SmartTagWorker } from "../src/smartTagWorker.js";
import { FakeLlm } from "./fakeLlm.js";
import { client, login, makeContext, type TestContext } from "./helpers.js";

const ORIGINAL = "Autumn soup\n6 cups stock\n2 carrots\nSimmer for an hour.";
const GENERATED: RecipeCard = {
  title: "Autumn soup", servings: "", prepTime: "", cookTime: "",
  ingredients: ["6 cups stock", "2 carrots"], steps: ["Simmer for an hour."], notes: [],
};
const EDITED: EditedRecipeCard = {
  ...GENERATED, title: "Fennel bisque", ingredients: ["4 cups stock", "1 fennel bulb"],
  ingredientHeadings: [],
};

let ctx: TestContext | undefined;
let worker: SmartTagWorker | undefined;
afterEach(async () => {
  worker?.stop();
  await worker?.idle();
  ctx?.cleanup();
  ctx = undefined;
  worker = undefined;
});

async function json<T>(response: Response, status = 200): Promise<T> {
  expect(response.status).toBe(status);
  return await response.json() as T;
}
const ids = (memories: Memory[]) => memories.map((memory) => memory.id);

describe("intelligent recall saved workflow", () => {
  it("carries generated and corrected cards through collections, search, Ask, export and a stale editor", async () => {
    // All fixture writes use authenticated HTTP. Only job/embedding observations read the stores.
    const llm = new FakeLlm((request) => {
      if (request.system !== RECIPE_PROMPT) throw new Error("Queue an explicit fake Ask reply");
      if (request.content === ORIGINAL) return { json: { isRecipe: true, ...GENERATED } };
      const [title, ingredient, step] = String(request.content).split("\n") as [string, string, string];
      return { json: { isRecipe: true, title, servings: "", prepTime: "", cookTime: "",
        ingredients: [ingredient], steps: [step], notes: [] } };
    });
    const context = makeContext({ setup: ({ store, db, clock }) => {
      const usage = new UsageLog(db, () => clock.now);
      worker = new SmartTagWorker({ smartTags: store.smartTags, llm, usage, log: () => {} });
      return { llm, usage, recipeWorker: worker };
    } });
    ctx = context; // makeContext attaches its FakeEmbedder to the real SearchIndex.
    const api = client(context.app, await login(context.app));
    const create = async (body: string, customKeywords: string[]) => {
      context.clock.now++;
      const memory = await json<Memory>(await api.postJson("/api/memories", { body, customKeywords }), 201);
      await worker!.idle();
      return memory;
    };
    const soup = await create(ORIGINAL, ["Recipe", "Weeknight"]);
    const home = await create("Home cupboard: spare keys in the blue tin. Recipe clippings nearby.", ["Home", "Recipes"]);
    const other = await create("Turnip mash\n3 turnips\nBoil and mash.", ["Recipe"]);
    const outdated = await create("Old fennel stew\n9 cups stock\nSimmer slowly.", ["Recipe", "Weeknight"]);
    await json<Memory>(await api.patch(`/api/memories/${outdated.id}`, { archived: true, pinned: true }));
    await json<Memory>(await api.patch(`/api/memories/${home.id}`, { pinned: true }));
    const pinned = await json<Memory>(await api.patch(`/api/memories/${soup.id}`, { pinned: true }));
    const path = `/api/memories/${soup.id}/recipe`;
    const readCard = async () => json<RecipeResponse>(await api.get(path));
    const saveCard = (version: RecipeResponse, card: EditedRecipeCard) => api.send(path, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedUpdatedAt: version.updatedAt, expectedRevision: version.revision, card }),
    });
    const generated = await readCard();
    expect(generated).toMatchObject({ memoryId: soup.id, state: { status: "ready", card: GENERATED } });
    expect(generated.revision).toEqual(expect.any(String));
    const recipeCalls = () => llm.requests.filter((request) => request.system === RECIPE_PROMPT);
    expect(recipeCalls().map((request) => request.content)).toEqual([ORIGINAL, other.body, outdated.body]);
    const jobs = () => context.db.prepare(
      "SELECT memory_id, kind, request_id, source_digest, state FROM smart_tag_jobs ORDER BY memory_id",
    ).all();
    const originalJobs = jobs();
    const documentCalls = context.embedder.documentCalls;

    const edited = await json<RecipeResponse>(await saveCard(generated, EDITED));
    expect(edited.revision).not.toBe(generated.revision);
    expect(await readCard()).toEqual(edited);
    expect(edited.state).toEqual({ status: "ready", card: { ...GENERATED,
      title: EDITED.title, ingredients: EDITED.ingredients } });
    expect(edited.ingredientHeadings).toEqual([]);
    expect(await json<Memory>(await api.get(`/api/memories/${soup.id}`))).toEqual(pinned);
    expect(pinned.body).toBe(ORIGINAL);

    const list = async (query = "") => (await json<MemoryList>(await api.get(`/api/memories${query}`))).memories;
    const search = async (q: string, filters = "") => (await json<SearchResponse>(
      await api.get(`/api/search?q=${encodeURIComponent(q)}${filters}`),
    )).results;
    const all = await list();
    expect(new Set(ids(all))).toEqual(new Set([soup.id, home.id, other.id]));
    expect(all.find((memory) => memory.id === soup.id)?.recipePreview).toMatchObject({ title: "Fennel bisque", edited: true });
    // Whole normalized keyword, not the Home note's body mention or its plural Recipes label.
    expect(new Set(ids(await list("?keyword=ReCiPe")))).toEqual(new Set([soup.id, other.id]));
    expect(ids(await list("?keyword=Recipe&pinned=1"))).toEqual([soup.id]);
    for (const filters of ["", "&keyword=Recipe", "&keyword=Recipe&pinned=1"]) {
      const found = await search("fennel", filters);
      expect(ids(found)).toEqual([soup.id]);
      expect(found[0]?.recipePreview).toMatchObject({ title: "Fennel bisque", edited: true, excerpt: "Fennel bisque" });
      expect(found[0]?.body).toBe(ORIGINAL);
    }
    expect(ids(await search("Fennel bisque"))).toEqual([soup.id]);
    const ingredient = await search("bulb", "&keyword=Recipe");
    expect(ids(ingredient)).toEqual([soup.id]);
    expect(ingredient[0]?.recipePreview?.excerpt).toBe("1 fennel bulb");
    expect((await search("stock", "&keyword=Recipe&pinned=1"))[0]?.recipePreview?.excerpt).toBe("4 cups stock");

    const ask = async (pinnedOnly: boolean) => json<AskResponse>(await api.postJson("/api/ask/scoped", {
      question: "How much stock for fennel?", timeZone: "UTC",
      scope: { keyword: "Recipe", ...(pinnedOnly ? { pinned: true } : {}) },
    }));
    for (const pinnedOnly of [false, true]) {
      // Invalid model citations must not escape the selected collection or outdated exclusion.
      llm.reply({ json: { answer: "Use 4 cups stock.", used_ids: [soup.id, home.id, outdated.id, 999999] } });
      const answer = await ask(pinnedOnly);
      expect(answer.answer).toBe("Use 4 cups stock.");
      expect(answer.message).toBe(answer.answer);
      expect(answer.usedIds).toEqual([soup.id]);
      expect(ids(answer.results)).toEqual([soup.id]);
      expect(answer.results[0]?.recipePreview).toMatchObject({ title: "Fennel bisque", excerpt: "4 cups stock" });
      const suppliedIds = [...llm.lastContent.matchAll(/^\[#(\d+) \|/gm)].map((match) => Number(match[1]));
      expect(new Set(suppliedIds)).toEqual(new Set(pinnedOnly ? [soup.id] : [soup.id, other.id]));
      expect(llm.lastContent).toContain("4 cups stock");
      expect(llm.lastContent).toContain("1 fennel bulb");
      for (const excluded of ["6 cups", "2 carrots", "9 cups", "spare keys", "blue tin", "Recipe clippings"]) {
        expect(llm.lastContent).not.toContain(excluded);
      }
    }

    const exported = await api.get("/api/export");
    expect(exported.status).toBe(200);
    const files = unzipSync(new Uint8Array(await exported.arrayBuffer()));
    const memories = (JSON.parse(strFromU8(files["memories.json"]!)) as {
      memories: { id: number; body: string; recipe?: EditedRecipeCard }[];
    }).memories;
    expect(memories).toHaveLength(4);
    expect(memories.find((memory) => memory.id === soup.id)).toMatchObject({
      body: ORIGINAL, recipe: EDITED, customKeywords: ["Recipe", "Weeknight"], pinned: true, tags: [],
    });
    const markdown = strFromU8(files["memories.md"]!);
    expect(markdown).toContain(ORIGINAL);
    expect(markdown).toContain("Title: Fennel bisque");
    expect(markdown).toContain("- 4 cups stock\n- 1 fennel bulb");

    // Another save replaces card-only words immediately. A second editor still has `edited` open.
    const correction = { ...EDITED, title: "Saffron bisque", ingredients: ["3 cups stock", "1 pinch saffron"] };
    const corrected = await json<RecipeResponse>(await saveCard(edited, correction));
    expect(corrected.revision).not.toBe(edited.revision);
    const conflict = await saveCard(edited, { ...EDITED, title: "Stale editor overwrite" });
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: "card_changed" });
    expect(await readCard()).toEqual(corrected);
    expect(await search("fennel", "&keyword=Recipe")).toEqual([]);
    const latest = await search("saffron", "&keyword=Recipe&pinned=1");
    expect(ids(latest)).toEqual([soup.id]);
    expect(latest[0]?.recipePreview).toMatchObject({ title: "Saffron bisque", excerpt: "Saffron bisque" });
    expect((await list("?keyword=Recipe&pinned=1"))[0]?.recipePreview?.title).toBe("Saffron bisque");
    llm.reply({ json: { answer: "Use 3 cups stock.", used_ids: [soup.id] } });
    const latestAnswer = await json<AskResponse>(await api.postJson("/api/ask/scoped", {
      question: "How much stock for saffron?", scope: { keyword: "Recipe", pinned: true },
    }));
    expect(latestAnswer.usedIds).toEqual([soup.id]);
    expect(latestAnswer.results[0]?.recipePreview?.title).toBe("Saffron bisque");
    expect(llm.lastContent).toContain("3 cups stock");
    for (const old of ["4 cups", "6 cups", "fennel"]) expect(llm.lastContent).not.toContain(old);
    expect((await json<Memory>(await api.get(`/api/memories/${soup.id}`))).body).toBe(ORIGINAL);

    // Empty pinned Recipe intersection must not fall back to the pinned Home note or outdated recipe.
    await json<Memory>(await api.patch(`/api/memories/${soup.id}`, { pinned: false }));
    expect(ids(await list("?keyword=Recipe&pinned=1"))).toEqual([]);
    const callsBeforeEmpty = llm.requests.length;
    expect(await ask(true)).toEqual({ answer: NOTHING_FOUND, message: NOTHING_FOUND, usedIds: [], results: [] });
    expect(llm.requests).toHaveLength(callsBeforeEmpty);
    await worker!.idle();
    expect(recipeCalls()).toHaveLength(3);
    expect(jobs()).toEqual(originalJobs);
    expect(context.embedder.documentCalls).toBe(documentCalls);
  });
});
