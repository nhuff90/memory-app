import { strFromU8, unzipSync } from "fflate";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecipeCard } from "../../shared/recipe.js";
import type { Memory } from "../../shared/types.js";
import type { RecipeOutcome } from "../src/smartTags.js";
import { client, fakeJpeg, login, makeContext, memoryForm, type TestContext } from "./helpers.js";

let ctx: TestContext;
afterEach(() => {
  vi.restoreAllMocks();
  ctx?.cleanup();
});

describe("GET /api/export", () => {
  it("requires login", async () => {
    ctx = makeContext();
    expect((await ctx.app.request("/api/export")).status).toBe(401);
  });

  it("downloads every memory and full-size photo as a zip", async () => {
    ctx = makeContext();
    const api = client(ctx.app, await login(ctx.app));
    const sarah = (await (await api.postForm("/api/memories", memoryForm({ body: "Sarah's kids are Emma and Jake", photos: 1 }))).json()) as Memory;
    const flashlight = (await (await api.postJson("/api/memories", { body: "flashlight in the garage" })).json()) as Memory;
    await api.patch(`/api/memories/${flashlight.id}`, { archived: true });

    const res = await api.get("/api/export?tz=America/Chicago");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="recall-export-2026-10-31.zip"');
    expect(res.headers.get("cache-control")).toBe("no-store");

    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    const photoFile = `photos/${sarah.id}-${sarah.photos[0]!.id}.jpg`;
    expect(Object.keys(files).sort()).toEqual(["memories.json", "memories.md", photoFile]);
    expect(files[photoFile]).toEqual(fakeJpeg("full-0"));

    const json = JSON.parse(strFromU8(files["memories.json"]!)) as {
      timeZone: string;
      memories: { body: string; outdatedAt: string | null; photos: { file: string }[] }[];
    };
    expect(json.timeZone).toBe("America/Chicago");
    expect(json.memories.map((memory) => memory.body)).toEqual(["flashlight in the garage", "Sarah's kids are Emma and Jake"]);
    expect(json.memories[0]!.outdatedAt).not.toBeNull();
    expect(json.memories[1]!.photos).toEqual([{ file: photoFile, caption: null, text: null }]);

    const markdown = strFromU8(files["memories.md"]!);
    expect(markdown).toContain("## October 31, 2026 at 1:00 PM");
    expect(markdown).toContain("Sarah's kids are Emma and Jake");
    expect(markdown).toContain(`![Photo](${photoFile})`);
    expect(markdown).toContain("*Outdated*");
  });

  it("keeps the text read from photos in both files, quoted in Markdown", async () => {
    ctx = makeContext();
    const api = client(ctx.app, await login(ctx.app));
    const card = (await (await api.postForm("/api/memories", memoryForm({ body: "Grandma's recipe card", photos: 2 }))).json()) as Memory;
    const [read, unread] = card.photos.map((photo) => photo.id) as [number, number];
    ctx.store.savePhotoText(read, "Saffron rice\n\n2 cups water");
    const readFile = `photos/${card.id}-${read}.jpg`;
    const unreadFile = `photos/${card.id}-${unread}.jpg`;

    const files = unzipSync(new Uint8Array(await (await api.get("/api/export")).arrayBuffer()));
    expect(Object.keys(files).sort()).toEqual(["memories.json", "memories.md", readFile, unreadFile]);
    const json = JSON.parse(strFromU8(files["memories.json"]!)) as {
      memories: { body: string; photos: { file: string; caption: string | null; text: string | null }[] }[];
    };
    expect(json.memories[0]!.photos).toEqual([
      { file: readFile, caption: null, text: "Saffron rice\n\n2 cups water" },
      { file: unreadFile, caption: null, text: null },
    ]);

    const markdown = strFromU8(files["memories.md"]!);
    expect(markdown).toContain(
      "Grandma's recipe card\n\n" +
        `![Photo](${readFile})\n\n` +
        "Text in photo:\n" +
        "> Saffron rice\n" +
        ">\n" +
        "> 2 cups water\n\n" +
        // A photo without text gets exactly the lines it always did.
        `![Photo](${unreadFile})\n\n` +
        "Pinned: no\n",
    );
    expect(markdown.match(/Text in photo:/g)).toHaveLength(1);
  });

  it("uses the server's time zone when the requested one is unknown", async () => {
    ctx = makeContext();
    const api = client(ctx.app, await login(ctx.app));
    await api.postJson("/api/memories", { body: "ipad in gym" });
    const res = await api.get("/api/export?tz=Mars/Olympus");
    const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
    expect(JSON.parse(strFromU8(files["memories.json"]!)).timeZone).toBe("America/New_York");
    expect(strFromU8(files["memories.md"]!)).toContain("at 2:00 PM");
  });
});

type Api = ReturnType<typeof client>;

/** Every field a memory had in `memories.json` before recipe cards, in order. */
const PREVIOUS_KEYS = ["id", "body", "category", "tags", "pinned", "customKeywords", "createdAt", "updatedAt", "outdatedAt", "photos"];

interface ExportedMemory {
  id: number;
  body: string;
  recipe?: RecipeCard;
  [key: string]: unknown;
}

const PANCAKES =
  "Grandma's pancakes, serves 4–6\n" +
  "1 ½ cups flour, ⅔ cup milk, 1/2 tsp baking soda, 1 egg & a pinch of salt\n" +
  "Whisk until smooth. Fry at 350°F, 2–3 min per side.\n" +
  "Tip: use buttermilk.";
const PANCAKE_CARD: RecipeCard = {
  title: "Grandma's pancakes",
  servings: "4–6",
  prepTime: "10 min",
  cookTime: "20 min",
  ingredients: ["1 ½ cups flour", "⅔ cup milk", "1/2 tsp baking soda", "1 egg & a pinch of salt"],
  steps: ["Whisk until smooth.", "Fry at 350°F, 2–3 min per side."],
  notes: ["Tip: use buttermilk."],
};
const STEW = "Mystery stew\nstock, salt, pepper, oil\nSimmer and stir.";
/** Model text that would change the Markdown if it were written as Markdown. */
const STEW_CARD: RecipeCard = {
  title: "# Not a heading",
  servings: "<b>4</b>",
  prepTime: "",
  cookTime: "",
  ingredients: ["[2 cups stock](https://example.com/broth)", "1. salt", "- pepper", "~1 tbsp oil~"],
  steps: [
    "<script>alert(1)</script>",
    "Simmer\n## Injected heading\n\n- injected item\n---",
    "**Stir** _well_ `now` | &amp; then serve",
  ],
  notes: [],
};
const CREPES = "Crepes\n1 cup flour\nCook thin.";
const TOAST = "Toast\n2 slices bread\nToast the bread.";
const WAFFLES = "Waffles\n2 cups flour\nCook in the iron.";
const SCONES = "Scones\n3 cups flour\nBake until golden.";
const MUFFINS = "Muffins\n2 cups flour\nBake for 20 minutes.";
const BROWNIES = "Brownies\n1 cup cocoa\nBake for 25 minutes.";
const COOKIES = "Cookies\n2 cups flour\nBake for 10 minutes.";

/** A card made of the note's first three lines: its title, one ingredient and one step. */
function cardFor(body: string): RecipeCard {
  const [title = "", ingredient = "", step = ""] = body.split("\n");
  return { title, servings: "", prepTime: "", cookTime: "", ingredients: [ingredient], steps: [step], notes: [] };
}

/** A capture tagged Recipe, saved through the API. */
async function recipeMemory(api: Api, body: string, photos = 0): Promise<Memory> {
  const form = memoryForm({ body, photos });
  form.append("customKeywords", "Recipe");
  return (await (await api.postForm("/api/memories", form)).json()) as Memory;
}

/** Asks for the memory's card, as a capture or the Format action does, and returns the pending request's ID. */
function requestRecipe(memoryId: number): string {
  const result = ctx.store.smartTags.request(memoryId, "recipe");
  if (result.status !== "requested") throw new Error(`Expected a new request, got ${JSON.stringify(result)}`);
  return result.requestId;
}

/** Asks for the memory's card and saves `outcome` for it, as the worker does. */
function finishRecipe(memoryId: number, outcome: RecipeOutcome): void {
  const requestId = requestRecipe(memoryId);
  expect(ctx.store.smartTags.finish({ memoryId, kind: "recipe", requestId }, outcome)).toBe(true);
}

async function download(api: Api, query = ""): Promise<{ files: Record<string, Uint8Array>; json: string; markdown: string }> {
  const res = await api.get(`/api/export${query}`);
  expect(res.status).toBe(200);
  const files = unzipSync(new Uint8Array(await res.arrayBuffer()));
  return { files, json: strFromU8(files["memories.json"]!), markdown: strFromU8(files["memories.md"]!) };
}

describe("recipe cards in the export", () => {
  it("labels times once and restores the note's ingredient headings without changing the original or JSON card", async () => {
    ctx = makeContext();
    const api = client(ctx.app, await login(ctx.app));
    const body = [
      "Pie. Prep time: 20 minutes. Cook time: 35–40 minutes.",
      "Crust: 1 cup flour, 1 egg.",
      "Filling & *extras*: 3 apples, 1 egg.",
      "Bake until golden.",
    ].join("\n");
    const card: RecipeCard = {
      title: "Pie",
      servings: "",
      prepTime: "Prep time: 20 minutes",
      cookTime: "Cook time: 35–40 minutes",
      ingredients: ["1 cup flour", "1 egg", "3 apples", "1 egg"],
      steps: ["Bake until golden."],
      notes: [],
    };
    const memory = await recipeMemory(api, body);
    finishRecipe(memory.id, { status: "ready", card });
    const { json, markdown } = await download(api);
    expect(JSON.parse(json).memories[0]).toMatchObject({ body, recipe: card });
    expect(markdown).toContain(body);
    expect(markdown.split("### Formatted recipe\n\n")[1]).toBe(
      "Title: Pie\n\nPrep time: 20 minutes\n\nCook time: 35–40 minutes\n\nIngredients:\n\n" +
      "**Crust**\n\n- 1 cup flour\n- 1 egg\n\n**Filling & \\*extras\\***\n\n- 3 apples\n- 1 egg\n\n" +
      "Steps:\n\n1. Bake until golden.\n",
    );
    expect(ctx.store.smartTags.recipeState(memory.id)).toEqual({ status: "ready", card });
  });

  it("adds current cards to both files after the untouched note, from one read-only snapshot", async () => {
    ctx = makeContext();
    const api = client(ctx.app, await login(ctx.app));
    const ordinary = (await (await api.postJson("/api/memories", { body: "flashlight in the garage" })).json()) as Memory;
    const pancakes = await recipeMemory(api, PANCAKES, 1);
    finishRecipe(pancakes.id, { status: "ready", card: PANCAKE_CARD });
    const stew = await recipeMemory(api, STEW);
    finishRecipe(stew.id, { status: "ready", card: STEW_CARD });
    // A finished card stays with a memory marked outdated.
    const crepes = await recipeMemory(api, CREPES);
    const crepeCard = { ...cardFor(CREPES), servings: "8 crepes" };
    finishRecipe(crepes.id, { status: "ready", card: crepeCard });
    expect((await api.patch(`/api/memories/${crepes.id}`, { archived: true })).status).toBe(200);
    const pending = await recipeMemory(api, TOAST);
    requestRecipe(pending.id);
    const failed = await recipeMemory(api, "Call the plumber about the sink");
    finishRecipe(failed.id, { status: "failed", reason: "not_recipe" });
    // Editing the note invalidates its card.
    const edited = await recipeMemory(api, WAFFLES);
    finishRecipe(edited.id, { status: "ready", card: cardFor(WAFFLES) });
    expect((await api.patch(`/api/memories/${edited.id}`, { body: `${WAFFLES}\nServe with berries.` })).status).toBe(200);
    // Rows left behind without invalidation are still checked: a changed note, a lost keyword, an incomplete card and
    // an unknown format version are never exported.
    const stale = await recipeMemory(api, SCONES);
    finishRecipe(stale.id, { status: "ready", card: cardFor(SCONES) });
    ctx.db.prepare(`UPDATE memories SET body = ? WHERE id = ?`).run("Scones, but a different note", stale.id);
    const untagged = await recipeMemory(api, MUFFINS);
    finishRecipe(untagged.id, { status: "ready", card: cardFor(MUFFINS) });
    ctx.db.prepare(`DELETE FROM memory_keywords WHERE memory_id = ?`).run(untagged.id);
    const incomplete = await recipeMemory(api, BROWNIES);
    finishRecipe(incomplete.id, { status: "ready", card: cardFor(BROWNIES) });
    const withoutSteps = JSON.stringify({ ...cardFor(BROWNIES), steps: undefined });
    ctx.db.prepare(`UPDATE smart_tag_jobs SET result_json = ? WHERE memory_id = ?`).run(withoutSteps, incomplete.id);
    const future = await recipeMemory(api, COOKIES);
    finishRecipe(future.id, { status: "ready", card: cardFor(COOKIES) });
    ctx.db.prepare(`UPDATE smart_tag_jobs SET format_version = 2 WHERE memory_id = ?`).run(future.id);

    // The bulk read agrees with the card each memory shows.
    const cards = ctx.store.smartTags.readyRecipeCards();
    for (const memory of ctx.store.all()) {
      const state = ctx.store.smartTags.recipeState(memory.id);
      expect(cards.get(memory.id)).toEqual(state.status === "ready" ? state.card : undefined);
    }
    expect([...cards.keys()].sort((a, b) => a - b)).toEqual([pancakes.id, stew.id, crepes.id]);

    const jobsBefore = ctx.db.prepare(`SELECT * FROM smart_tag_jobs ORDER BY memory_id`).all();
    const memoriesBefore = ctx.db.prepare(`SELECT * FROM memories ORDER BY id`).all();
    const order = ctx.store.all().map((memory) => memory.id);
    const prepare = ctx.db.prepare.bind(ctx.db);
    const reads: { sql: string; inTransaction: boolean }[] = [];
    vi.spyOn(ctx.db, "prepare").mockImplementation(((sql: string) => {
      reads.push({ sql, inTransaction: ctx.db.inTransaction });
      return prepare(sql);
    }) as never);
    const { files, json, markdown } = await download(api, "?tz=America/Chicago");
    vi.restoreAllMocks();

    // One bulk read of cards, in the same read transaction as the memories, and nothing written or dispatched.
    const jobReads = reads.filter((read) => read.sql.includes("smart_tag_jobs"));
    expect(jobReads).toHaveLength(1);
    expect(jobReads[0]!.inTransaction).toBe(true);
    expect(reads.find((read) => read.sql.includes("FROM memories ORDER BY"))!.inTransaction).toBe(true);
    expect(ctx.db.prepare(`SELECT * FROM smart_tag_jobs ORDER BY memory_id`).all()).toEqual(jobsBefore);
    expect(ctx.db.prepare(`SELECT * FROM memories ORDER BY id`).all()).toEqual(memoriesBefore);
    expect(ctx.store.smartTags.pending("recipe").map((job) => job.memoryId)).toEqual([pending.id]);

    // The photo is still there, byte for byte.
    const photoFile = `photos/${pancakes.id}-${pancakes.photos[0]!.id}.jpg`;
    expect(Object.keys(files).sort()).toEqual(["memories.json", "memories.md", photoFile]);
    expect(files[photoFile]).toEqual(fakeJpeg("full-0"));

    // JSON: just the card, only on memories with a current one; every other field and the order as before.
    const exported = (JSON.parse(json) as { memories: ExportedMemory[] }).memories;
    expect(exported.map((memory) => memory.id)).toEqual(order);
    const withCards = exported.filter((memory) => "recipe" in memory);
    expect(Object.fromEntries(withCards.map((memory) => [memory.id, memory.recipe]))).toEqual({
      [pancakes.id]: PANCAKE_CARD,
      [stew.id]: STEW_CARD,
      [crepes.id]: crepeCard,
    });
    for (const memory of exported) {
      expect(Object.keys(memory)).toEqual(memory.recipe ? [...PREVIOUS_KEYS, "recipe"] : PREVIOUS_KEYS);
    }
    const byId = new Map(exported.map((memory) => [memory.id, memory]));
    expect(byId.get(pancakes.id)!.body).toBe(PANCAKES);
    expect(byId.get(pancakes.id)!.photos).toEqual([{ file: photoFile, caption: null, text: null }]);
    expect(byId.get(crepes.id)!.outdatedAt).not.toBeNull();
    expect(byId.get(ordinary.id)!.customKeywords).toEqual([]);
    expect(byId.get(edited.id)!.body).toBe(`${WAFFLES}\nServe with berries.`);

    // No envelope, request, failure or queue detail in either file.
    const rows = jobsBefore as { request_id: string; source_digest: string }[];
    for (const text of [json, markdown]) {
      for (const row of rows) {
        expect(text).not.toContain(row.request_id);
        expect(text).not.toContain(row.source_digest);
      }
      for (const word of ["status", "pending", "not_recipe", "invalid_reply", "requestId", "format_version", "isRecipe"]) {
        expect(text).not.toContain(word);
      }
    }

    // Markdown agrees with the JSON: the same memories in the same order, with a card section exactly where the JSON has
    // a card, each after the memory's raw note and details.
    const sections = markdown.split("\n---\n\n").slice(1);
    expect(sections).toHaveLength(exported.length);
    exported.forEach((memory, index) => {
      expect(sections[index]).toContain(`\n\n${memory.body}\n\n`);
      expect(sections[index]!.includes("### Formatted recipe")).toBe(memory.recipe !== undefined);
    });
    const heading = "## October 31, 2026 at 1:00 PM";
    expect(sections[order.indexOf(pancakes.id)]).toBe(
      [
        heading,
        "",
        PANCAKES,
        "",
        `![Photo](${photoFile})`,
        "",
        "Pinned: no",
        "",
        "Custom keywords: Recipe",
        "",
        "### Formatted recipe",
        "",
        "Title: Grandma's pancakes",
        "",
        "Yield: 4–6",
        "",
        "Prep time: 10 min",
        "",
        "Cook time: 20 min",
        "",
        "Ingredients:",
        "",
        "- 1 ½ cups flour",
        "- ⅔ cup milk",
        "- 1/2 tsp baking soda",
        "- 1 egg & a pinch of salt",
        "",
        "Steps:",
        "",
        "1. Whisk until smooth.",
        "2. Fry at 350°F, 2–3 min per side.",
        "",
        "Notes:",
        "",
        "- Tip: use buttermilk.",
        "",
      ].join("\n"),
    );
    // Model text stays literal: no link, HTML, emphasis, heading, list or rule of its own. Empty details are left out.
    expect(sections[order.indexOf(stew.id)]).toBe(
      [
        heading,
        "",
        STEW,
        "",
        "Pinned: no",
        "",
        "Custom keywords: Recipe",
        "",
        "### Formatted recipe",
        "",
        "Title: \\# Not a heading",
        "",
        "Yield: \\<b\\>4\\</b\\>",
        "",
        "Ingredients:",
        "",
        "- \\[2 cups stock\\](https://example.com/broth)",
        "- 1\\. salt",
        "- \\- pepper",
        "- \\~1 tbsp oil\\~",
        "",
        "Steps:",
        "",
        "1. \\<script\\>alert(1)\\</script\\>",
        "2. Simmer",
        "   \\## Injected heading",
        "   \\- injected item",
        "   \\---",
        "3. \\*\\*Stir\\*\\* \\_well\\_ \\`now\\` \\| \\&amp; then serve",
        "",
      ].join("\n"),
    );
    expect(sections[order.indexOf(crepes.id)]).toContain(
      "*Outdated*\n\n### Formatted recipe\n\nTitle: Crepes\n\nYield: 8 crepes\n\nIngredients:\n\n- 1 cup flour\n\n" +
        "Steps:\n\n1. Cook thin.\n",
    );
    expect(sections[order.indexOf(crepes.id)]).not.toMatch(/Prep time|Cook time|Notes:/);
    const headings = markdown.split("\n").filter((line) => /^\s*#/.test(line));
    expect(new Set(headings)).toEqual(new Set(["# Recall export", heading, "### Formatted recipe"]));
  });

  it("writes the previous layout exactly when no memory has a current card", async () => {
    ctx = makeContext();
    const api = client(ctx.app, await login(ctx.app));
    const failed = await recipeMemory(api, "Call the plumber");
    finishRecipe(failed.id, { status: "failed", reason: "unavailable" });
    const pending = await recipeMemory(api, TOAST);
    requestRecipe(pending.id);
    const stale = await recipeMemory(api, SCONES);
    finishRecipe(stale.id, { status: "ready", card: cardFor(SCONES) });
    ctx.db.prepare(`UPDATE memories SET body = ? WHERE id = ?`).run("Scones, but a different note", stale.id);
    expect(ctx.store.smartTags.readyRecipeCards().size).toBe(0);

    const { json, markdown } = await download(api);
    const at = "2026-10-31T18:00:00.000Z";
    const entry = (id: number, body: string) => ({
      id,
      body,
      category: null,
      tags: [],
      pinned: false,
      customKeywords: ["Recipe"],
      createdAt: at,
      updatedAt: at,
      outdatedAt: null,
      photos: [],
    });
    expect(json).toBe(
      JSON.stringify(
        {
          exportedAt: at,
          timeZone: "America/New_York",
          memories: [entry(stale.id, "Scones, but a different note"), entry(pending.id, TOAST), entry(failed.id, "Call the plumber")],
        },
        null,
        2,
      ),
    );
    const section = (body: string) => ["---", "", "## October 31, 2026 at 2:00 PM", "", body, "", "Pinned: no", "", "Custom keywords: Recipe", ""];
    expect(markdown).toBe(
      [
        "# Recall export",
        "",
        "Exported October 31, 2026 at 2:00 PM (America/New_York): 3 memories, 0 photos. Newest first.",
        "",
        ...section("Scones, but a different note"),
        ...section(TOAST),
        ...section("Call the plumber"),
      ].join("\n"),
    );
  });
});
