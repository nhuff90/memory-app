import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RecipeCard, RecipeState } from "../../shared/recipe.js";
import type { Memory } from "../../shared/types.js";
import { UsageLog } from "../src/ai.js";
import { ENRICH_PROMPT, Enricher } from "../src/enrich.js";
import type { CreateMemoryInput, MemoryChange } from "../src/memories.js";
import { RECIPE_FORMAT_VERSION, sourceDigest, type RecipeOutcome, type SmartTagJob } from "../src/smartTags.js";
import { FakeLlm } from "./fakeLlm.js";
import { client, fakeJpeg, login, makeContext, type TestContext } from "./helpers.js";

let ctx: TestContext | null = null;
let llm: FakeLlm;
let enricher: Enricher | null = null;

afterEach(async () => {
  await enricher?.idle();
  enricher?.stop();
  enricher = null;
  ctx?.cleanup();
  ctx = null;
});

const PANCAKES = "Pancakes\n2 cups flour\n1 egg\nWhisk, then fry in butter.";
const TOAST = "Toast\n2 slices bread\nToast the bread.";
const TEA = "Tea\n1 tea bag\nSteep for 3 minutes.";
const WAFFLES = "Waffles\n2 cups flour\nCook in the iron.";
const CREPES = "Crepes\n1 cup flour\nCook thin.";
const CARD: RecipeCard = {
  title: "Pancakes",
  servings: "",
  prepTime: "",
  cookTime: "",
  ingredients: ["2 cups flour", "1 egg"],
  steps: ["Whisk, then fry in butter."],
  notes: [],
};
const READY: RecipeOutcome = { status: "ready", card: CARD };
const FAILED: RecipeOutcome = { status: "failed", reason: "unavailable" };
const STATES = ["pending", "ready", "failed"] as const;
type StoredState = (typeof STATES)[number];
const SHOWN: Record<StoredState, RecipeState> = {
  pending: { status: "pending" },
  ready: { status: "ready", card: CARD },
  failed: { status: "failed", reason: "unavailable" },
};

interface JobRow {
  memory_id: number;
  kind: string;
  request_id: string;
  source_digest: string;
  format_version: number;
  state: string;
  result_json: string | null;
  failure_code: string | null;
  requested_at: number;
  finished_at: number | null;
}

/**
 * A store whose capture changes run through auto-tagging (fake LLM, whose automatic tags always include "recipe") and
 * the search index (fake embedder), as in the app.
 */
function setup(): TestContext {
  llm = new FakeLlm(() => ({ json: { category: "hobbies", tags: ["recipe", "breakfast"] } }));
  const context = makeContext({
    setup: ({ store, db }) => {
      enricher = new Enricher({ store, llm, usage: new UsageLog(db), log: () => {} });
      enricher.attach();
      return { llm };
    },
  });
  ctx = context;
  return context;
}

const c = (): TestContext => ctx!;
const smart = () => c().store.smartTags;
const photo = (label = "photo") => ({ full: fakeJpeg(label), thumb: fakeJpeg(`${label}-thumb`) });
const keywordsOf = (id: number) => c().store.require(id).customKeywords;
const idle = async () => enricher!.idle();

function jobRow(memoryId: number): JobRow | undefined {
  return c().db.prepare(`SELECT * FROM smart_tag_jobs WHERE memory_id = ?`).get(memoryId) as JobRow | undefined;
}

function jobCount(): number {
  return (c().db.prepare(`SELECT count(*) AS n FROM smart_tag_jobs`).get() as { n: number }).n;
}

function photoFiles(): number {
  const dir = join(c().dir, "photos");
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length;
}

function recordChanges(): MemoryChange[] {
  const changes: MemoryChange[] = [];
  c().store.onChange((change) => {
    changes.push(change);
  });
  return changes;
}

/** A capture as the server would save it with automatic recipe requests turned on (or off). */
function capture(input: CreateMemoryInput, requestRecipe = true) {
  return c().store.create(input, { requestRecipe });
}

function jobOf(memoryId: number): SmartTagJob {
  const row = jobRow(memoryId);
  if (!row) throw new Error(`Memory ${memoryId} has no recipe request`);
  return { memoryId, kind: "recipe", requestId: row.request_id };
}

/** A capture queued by the server, then left pending or finished as a card or a failure. */
async function recipeIn(
  state: StoredState,
  body = PANCAKES,
  customKeywords = ["Recipe", "Family"],
): Promise<{ memory: Memory; job: SmartTagJob; row: JobRow }> {
  const { memory } = await capture({ body, customKeywords });
  const job = jobOf(memory.id);
  if (state === "ready") expect(smart().finish(job, READY)).toBe(true);
  if (state === "failed") expect(smart().finish(job, FAILED)).toBe(true);
  expect(smart().recipeState(memory.id)).toEqual(SHOWN[state]);
  return { memory, job, row: jobRow(memory.id)! };
}

/** A late result for a request that is no longer current saves nothing, success or failure. */
function expectStale(job: SmartTagJob): void {
  expect(smart().dispatch(job)).toBeNull();
  expect(smart().finish(job, READY)).toBe(false);
  expect(smart().finish(job, FAILED)).toBe(false);
}

describe("queueing a recipe on capture", () => {
  it("is off unless the server turns it on, and a client's payload can't turn it on", async () => {
    setup();
    const quiet = await c().store.create({ body: PANCAKES, customKeywords: ["Recipe"] });
    expect(quiet.created).toBe(true);
    expect(await capture({ body: TOAST, customKeywords: ["Recipe"] }, false)).toMatchObject({ created: true });

    const api = client(c().app, await login(c().app));
    const json = await api.postJson("/api/memories", {
      body: TEA,
      clientId: "client-recipe-0001",
      customKeywords: ["Recipe"],
      requestRecipe: true,
    });
    expect(json.status).toBe(201);
    expect(((await json.json()) as Memory).customKeywords).toEqual(["Recipe"]);
    await idle();
    expect(jobCount()).toBe(0);
  });

  it("commits one pending request with the new memory, its keywords and its receipt, and changes nothing else", async () => {
    const context = setup();
    const changes = recordChanges();
    const { memory, created } = await capture({
      body: `  ${PANCAKES.replaceAll("\n", "\r\n")}\r\n`,
      clientId: "capture-recipe-01",
      customKeywords: ["Family", " RECIPE ", "recipe"],
      photos: [photo()],
    });
    expect(created).toBe(true);
    expect(memory).toMatchObject({ body: PANCAKES, customKeywords: ["Family", "RECIPE"] });

    const row = jobRow(memory.id)!;
    expect(row).toEqual({
      memory_id: memory.id,
      kind: "recipe",
      request_id: expect.stringMatching(/\S/) as unknown as string,
      source_digest: sourceDigest(PANCAKES),
      format_version: RECIPE_FORMAT_VERSION,
      state: "pending",
      result_json: null,
      failure_code: null,
      requested_at: context.clock.now,
      finished_at: null,
    });
    expect(jobCount()).toBe(1);
    expect(smart().recipeState(memory.id)).toEqual({ status: "pending" });
    expect(smart().pending("recipe")).toEqual([jobOf(memory.id)]);
    expect(context.db.prepare(`SELECT memory_id, custom_keywords FROM capture_receipts WHERE client_id = ?`).get("capture-recipe-01"))
      .toEqual({ memory_id: memory.id, custom_keywords: JSON.stringify(["Family", "RECIPE"]) });
    expect(context.db.prepare(`SELECT keyword, label FROM memory_keywords WHERE memory_id = ? ORDER BY keyword`).all(memory.id))
      .toEqual([{ keyword: "family", label: "Family" }, { keyword: "recipe", label: "RECIPE" }]);
    // The same change event as any capture: the request adds none.
    expect(changes).toEqual([{ kind: "created", id: memory.id, photoIds: [memory.photos[0]!.id] }]);

    // The save response is the one a capture without the option gets (auto-tags arrive in the background either way).
    const saved = ({ id: _id, tags: _tags, category: _category, enrichedAt: _enrichedAt, ...rest }: Memory) => rest;
    await idle();
    const plain = (await c().store.create({ body: TOAST, customKeywords: ["Family", "RECIPE"] })).memory;
    await idle();
    const queued = (await capture({ body: TOAST, customKeywords: ["Family", "RECIPE"] })).memory;
    expect(saved(queued)).toEqual(saved(plain));
    expect(saved(queued)).toMatchObject({ body: TOAST, customKeywords: ["Family", "RECIPE"], photos: [] });
    expect(jobRow(plain.id)).toBeUndefined();
    expect(jobRow(queued.id)).toMatchObject({ state: "pending", source_digest: sourceDigest(TOAST) });
  });

  it("queues only saved text with the Recipe keyword, alongside any other keywords and photos", async () => {
    setup();
    const cases: [string, CreateMemoryInput, boolean][] = [
      ["a note", { body: PANCAKES, customKeywords: ["Recipe"] }, true],
      ["a note with other keywords", { body: TOAST, customKeywords: ["Breakfast", "recipe", "Family"] }, true],
      ["a note with photos", { body: TEA, customKeywords: ["Recipe"], photos: [photo("a"), photo("b")] }, true],
      ["a photo by itself", { body: "", customKeywords: ["Recipe"], photos: [photo()] }, false],
      ["a photo with blank text", { body: " \r\n\t ", customKeywords: ["Recipe"], photos: [photo()] }, false],
      ["the word in the note", { body: "Grandma's recipe for pancakes\n2 cups flour", customKeywords: ["Breakfast"] }, false],
      ["no keywords", { body: PANCAKES }, false],
      ["Recipes", { body: PANCAKES, customKeywords: ["Recipes"] }, false],
      ["Family recipe", { body: PANCAKES, customKeywords: ["Family recipe"] }, false],
      ["#recipe", { body: PANCAKES, customKeywords: ["#recipe"] }, false],
    ];
    const ids = new Map<string, number>();
    for (const [name, input, qualifies] of cases) {
      const { memory } = await capture(input);
      ids.set(name, memory.id);
      expect(jobRow(memory.id) !== undefined, name).toBe(qualifies);
    }
    expect(jobCount()).toBe(3);

    // A caption or photo text on a Recipe photo, and automatic "recipe" tags on every memory, never qualify later.
    for (const name of ["a photo by itself", "a photo with blank text"]) {
      const photoOnly = c().store.require(ids.get(name)!);
      await c().store.saveCaption(photoOnly.photos[0]!.id, "A recipe card for pancakes", "Pancakes\n2 cups flour");
    }
    await idle();
    enricher!.sweep();
    await idle();
    for (const [name, , qualifies] of cases) {
      expect(c().store.require(ids.get(name)!).tags, name).toContain("recipe");
      expect(jobRow(ids.get(name)!) !== undefined, name).toBe(qualifies);
    }
    expect(jobCount()).toBe(3);
  });

  it("rolls the request back with the memory, its receipt, keywords and photos", async () => {
    const context = setup();
    const changes = recordChanges();
    context.db.exec(`CREATE TRIGGER fail_job AFTER INSERT ON smart_tag_jobs BEGIN SELECT RAISE(ABORT, 'job write failed'); END`);
    const input: CreateMemoryInput = {
      body: PANCAKES,
      clientId: "capture-rollback",
      customKeywords: ["Recipe", "Family"],
      photos: [photo()],
    };
    await expect(capture(input)).rejects.toThrow(/job write failed/);
    for (const table of ["memories", "capture_receipts", "memory_keywords", "photos", "smart_tag_jobs"]) {
      expect((context.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n, table).toBe(0);
    }
    expect(photoFiles()).toBe(0);
    expect(changes).toEqual([]);

    // Nothing was kept, so sending the same capture again saves it once, with its request.
    context.db.exec(`DROP TRIGGER fail_job`);
    const saved = await capture(input);
    expect(saved.created).toBe(true);
    expect(jobRow(saved.memory.id)).toMatchObject({ state: "pending", source_digest: sourceDigest(PANCAKES) });
    expect(photoFiles()).toBe(2);
  });

  it("never creates, replaces or retries a request for a retried clientId, whatever the retry carries", async () => {
    const context = setup();
    // An earlier capture made while processing was off stays without a request.
    const off = await capture({ body: PANCAKES, clientId: "capture-off-0001", customKeywords: ["Recipe"] }, false);
    const retriedOff = await capture({ body: PANCAKES, clientId: "capture-off-0001", customKeywords: ["Recipe"] });
    expect(retriedOff.created).toBe(false);
    expect(retriedOff.memory.id).toBe(off.memory.id);
    expect(jobCount()).toBe(0);

    for (const state of STATES) {
      const clientId = `capture-${state}-0001`;
      const first = await capture({ body: PANCAKES, clientId, customKeywords: ["Recipe"] });
      const job = jobOf(first.memory.id);
      if (state === "ready") smart().finish(job, READY);
      if (state === "failed") smart().finish(job, FAILED);
      const row = jobRow(first.memory.id);
      const retries: CreateMemoryInput[] = [
        { body: PANCAKES, customKeywords: ["Recipe"] },
        { body: WAFFLES, customKeywords: ["Recipe", "Dinner"], photos: [photo()] },
        { body: PANCAKES, customKeywords: [] },
      ];
      for (const retry of retries) {
        context.clock.now += 1000;
        const again = await capture({ ...retry, clientId });
        expect(again.created).toBe(false);
        expect(again.memory).toMatchObject({ id: first.memory.id, body: PANCAKES, customKeywords: ["Recipe"] });
        expect(jobRow(first.memory.id)).toEqual(row);
      }
      expect(smart().recipeState(first.memory.id)).toEqual(SHOWN[state]);
    }
    expect(jobCount()).toBe(3);

    // The same holds when the first copy lands while the retry's photos are being written.
    const save = context.photos.save.bind(context.photos);
    let raced = false;
    context.photos.save = async (full, thumb, now) => {
      if (!raced) {
        raced = true;
        await capture({ body: TOAST, clientId: "capture-race-0001", customKeywords: ["Breakfast"] }, false);
      }
      return save(full, thumb, now);
    };
    const race = await capture({ body: PANCAKES, clientId: "capture-race-0001", customKeywords: ["Recipe"], photos: [photo()] });
    expect(race.created).toBe(false);
    expect(race.memory).toMatchObject({ body: TOAST, customKeywords: ["Breakfast"], photos: [] });
    expect(jobRow(race.memory.id)).toBeUndefined();
    expect(jobCount()).toBe(3);
  });
});

describe("clearing work when its source changes", () => {
  it("clears a pending, failed or ready recipe on a real change to the saved note, and never brings it back", async () => {
    setup();
    for (const state of STATES) {
      const { memory, job, row } = await recipeIn(state);
      // Line endings and surrounding space normalize to the same note: nothing changes.
      await c().store.update(memory.id, { body: `\r\n${PANCAKES.replaceAll("\n", "\r\n")}  ` });
      expect(jobRow(memory.id)).toEqual(row);

      await c().store.update(memory.id, { body: `${PANCAKES}\nServe warm.` });
      expect(jobRow(memory.id)).toBeUndefined();
      expect(smart().recipeState(memory.id)).toEqual({ status: "idle" });
      expectStale(job);

      // Restoring the original text restores nothing and queues nothing; the late result is still refused.
      await c().store.update(memory.id, { body: PANCAKES });
      expect(jobRow(memory.id)).toBeUndefined();
      expectStale(job);
      expect(smart().recipeState(memory.id)).toEqual({ status: "idle" });
    }
    expect(jobCount()).toBe(0);
  });

  it("clears the work in the same transaction as the edit, so a failed clear keeps the edit from saving", async () => {
    const context = setup();
    const ready = await recipeIn("ready");
    const pending = await recipeIn("pending", TOAST);
    const before = () => ({
      memories: context.db.prepare(`SELECT * FROM memories ORDER BY id`).all(),
      keywords: context.db.prepare(`SELECT * FROM memory_keywords ORDER BY memory_id, keyword`).all(),
      jobs: context.db.prepare(`SELECT * FROM smart_tag_jobs ORDER BY memory_id`).all(),
    });
    await idle();
    const saved = before();
    context.db.exec(`CREATE TRIGGER fail_clear BEFORE DELETE ON smart_tag_jobs BEGIN SELECT RAISE(ABORT, 'clear failed'); END`);

    await expect(c().store.update(ready.memory.id, { body: WAFFLES })).rejects.toThrow(/clear failed/);
    await expect(c().store.update(ready.memory.id, { customKeywords: ["Family"] })).rejects.toThrow(/clear failed/);
    await expect(c().store.renameKeyword("recipe", "Cooking")).rejects.toThrow(/clear failed/);
    await expect(c().store.renameKeyword("recipe", "Family")).rejects.toThrow(/clear failed/);
    await expect(c().store.update(pending.memory.id, { archived: true })).rejects.toThrow(/clear failed/);
    expect(before()).toEqual(saved);

    context.db.exec(`DROP TRIGGER fail_clear`);
    await c().store.update(ready.memory.id, { body: WAFFLES });
    expect(jobRow(ready.memory.id)).toBeUndefined();
    expect(jobRow(pending.memory.id)).toEqual(pending.row);
  });

  it("clears the request or card when the Recipe keyword is removed, and retagging queues nothing", async () => {
    setup();
    for (const state of STATES) {
      const { memory, job } = await recipeIn(state);
      await c().store.update(memory.id, { customKeywords: ["Family"] });
      expect(jobRow(memory.id)).toBeUndefined();
      expectStale(job);

      await c().store.update(memory.id, { customKeywords: ["Family", "Recipe"] });
      expect(keywordsOf(memory.id)).toEqual(["Family", "Recipe"]);
      expect(jobRow(memory.id)).toBeUndefined();
      expect(smart().recipeState(memory.id)).toEqual({ status: "idle" });
      expectStale(job);
    }
    expect(jobCount()).toBe(0);
  });

  it("keeps the request or card through respelling, reordering, unrelated keyword, pin, category and photo changes", async () => {
    const context = setup();
    for (const state of STATES) {
      const { memory, job, row } = await recipeIn(state, PANCAKES, ["Recipe", "Family"]);
      const id = memory.id;
      const photoId = () => c().store.require(id).photos[0]!.id;
      const edits: [string, () => Promise<unknown>][] = [
        ["respell", () => c().store.update(id, { customKeywords: ["RECIPE", "Family"] })],
        ["reorder", () => c().store.update(id, { customKeywords: ["Family", "RECIPE"] })],
        ["add another keyword", () => c().store.update(id, { customKeywords: ["Family", "RECIPE", "Dinner"] })],
        ["rename another keyword", () => c().store.renameKeyword("Family", "Relatives")],
        ["merge another keyword", () => c().store.renameKeyword("Dinner", "Relatives")],
        ["respell Recipe everywhere", () => c().store.renameKeyword("recipe", "Recipe")],
        ["remove another keyword", () => c().store.update(id, { customKeywords: ["recipe"] })],
        ["pin", () => c().store.update(id, { pinned: true })],
        ["unpin", () => c().store.update(id, { pinned: false })],
        ["category", () => c().store.update(id, { category: "work" })],
        ["same note", () => c().store.update(id, { body: PANCAKES })],
        ["add a photo", () => c().store.addPhotos(id, [photo("added")])],
        ["caption and photo text", () => c().store.saveCaption(photoId(), "A recipe card", "Pancakes\n2 cups flour")],
        ["remove the photo", () => c().store.removePhoto(photoId())],
      ];
      for (const [name, edit] of edits) {
        context.clock.now += 1000;
        await edit();
        await idle();
        expect(jobRow(id), name).toEqual(row);
        expect(smart().recipeState(id), name).toEqual(SHOWN[state]);
      }
      expect(keywordsOf(id)).toEqual(["recipe"]);
      if (state === "pending") {
        expect(smart().finish(job, READY)).toBe(true);
        expect(smart().recipeState(id)).toEqual({ status: "ready", card: CARD });
      }
    }
  });

  it("cancels pending work when marked outdated, keeps a finished card readable, and restoring queues nothing", async () => {
    setup();
    const pending = await recipeIn("pending", PANCAKES);
    const ready = await recipeIn("ready", TOAST);
    const failed = await recipeIn("failed", TEA);
    for (const each of [pending, ready, failed]) await c().store.update(each.memory.id, { archived: true });

    expect(jobRow(pending.memory.id)).toBeUndefined();
    expect(smart().recipeState(pending.memory.id)).toEqual({ status: "idle" });
    expect(smart().pending("recipe")).toEqual([]);
    expectStale(pending.job);
    expect(jobRow(ready.memory.id)).toEqual(ready.row);
    expect(smart().recipeState(ready.memory.id)).toEqual({ status: "ready", card: CARD });
    expect(jobRow(failed.memory.id)).toEqual(failed.row);
    expect(smart().recipeState(failed.memory.id)).toEqual({ status: "idle" });
    // Marking it outdated again changes nothing.
    await c().store.update(ready.memory.id, { archived: true });
    expect(jobRow(ready.memory.id)).toEqual(ready.row);

    for (const each of [pending, ready, failed]) await c().store.update(each.memory.id, { archived: false });
    expect(jobRow(pending.memory.id)).toBeUndefined();
    expectStale(pending.job);
    expect(smart().recipeState(pending.memory.id)).toEqual({ status: "idle" });
    expect(jobRow(ready.memory.id)).toEqual(ready.row);
    expect(smart().recipeState(ready.memory.id)).toEqual({ status: "ready", card: CARD });
    expect(jobRow(failed.memory.id)).toEqual(failed.row);
    expect(smart().recipeState(failed.memory.id)).toEqual({ status: "failed", reason: "unavailable" });
    expect(smart().pending("recipe")).toEqual([]);
    expect(jobCount()).toBe(2);
  });

  it("removes the request with a deleted memory and ignores its late completion", async () => {
    setup();
    for (const state of STATES) {
      const { memory, job } = await recipeIn(state);
      expect(await c().store.delete(memory.id)).toBe(true);
      expect(jobRow(memory.id)).toBeUndefined();
      expectStale(job);
    }
    expect(jobCount()).toBe(0);
  });
});

describe("renaming and merging keywords", () => {
  it("clears work on every recall, outdated ones included, when Recipe is renamed away, and renaming back queues nothing", async () => {
    setup();
    const pending = await recipeIn("pending", PANCAKES, ["Recipe"]);
    const ready = await recipeIn("ready", TOAST, ["recipe", "Breakfast"]);
    const outdated = await recipeIn("ready", TEA, ["RECIPE"]);
    await c().store.update(outdated.memory.id, { archived: true });
    expect(jobRow(outdated.memory.id)).toEqual(outdated.row);

    expect(await c().store.renameKeyword("Recipe", "Cooking")).toMatchObject({ status: "renamed", key: "cooking" });
    expect(jobCount()).toBe(0);
    for (const each of [pending, ready, outdated]) {
      expect(keywordsOf(each.memory.id)).toContain("Cooking");
      expectStale(each.job);
    }

    expect(await c().store.renameKeyword("Cooking", "Recipe")).toMatchObject({ status: "renamed", key: "recipe" });
    expect(jobCount()).toBe(0);
    for (const each of [pending, ready, outdated]) {
      expect(keywordsOf(each.memory.id)).toContain("Recipe");
      expect(smart().recipeState(each.memory.id)).toEqual({ status: "idle" });
      expectStale(each.job);
    }
  });

  it("merging Recipe into another keyword clears its work; merging another keyword into Recipe keeps it and queues nothing", async () => {
    setup();
    const both = await recipeIn("ready", PANCAKES, ["Recipe", "Dinner"]);
    const only = await recipeIn("pending", TOAST, ["Recipe"]);
    expect(await c().store.renameKeyword("recipe", "Dinner")).toMatchObject({ status: "merged", key: "dinner" });
    for (const each of [both, only]) {
      expect(keywordsOf(each.memory.id)).toEqual(["Dinner"]);
      expect(jobRow(each.memory.id)).toBeUndefined();
      expectStale(each.job);
    }

    const keeps = await recipeIn("ready", WAFFLES, ["Supper", "Recipe"]);
    const keepsPending = await recipeIn("pending", CREPES, ["recipe", "Supper"]);
    const joins = (await capture({ body: TEA, customKeywords: ["Supper"] })).memory;
    expect(jobRow(joins.id)).toBeUndefined();
    expect(await c().store.renameKeyword("Supper", "Recipe")).toMatchObject({ status: "merged", key: "recipe" });
    expect(keywordsOf(keeps.memory.id)).toEqual(["Recipe"]);
    expect(keywordsOf(keepsPending.memory.id)).toEqual(["Recipe"]);
    expect(keywordsOf(joins.id)).toEqual(["Recipe"]);
    expect(jobRow(keeps.memory.id)).toEqual(keeps.row);
    expect(smart().recipeState(keeps.memory.id)).toEqual({ status: "ready", card: CARD });
    expect(jobRow(keepsPending.memory.id)).toEqual(keepsPending.row);
    expect(jobRow(joins.id)).toBeUndefined();
    expect(smart().recipeState(joins.id)).toEqual({ status: "idle" });
    expect(smart().finish(keepsPending.job, READY)).toBe(true);
    expect(jobCount()).toBe(2);
  });
});

describe("starting work only on capture", () => {
  it("updates, keyword additions, renames into Recipe and held-capture reconciliation never queue or retry work", async () => {
    const context = setup();
    const api = client(context.app, await login(context.app));

    const plain = (await capture({ body: PANCAKES }, false)).memory;
    await c().store.update(plain.id, { customKeywords: ["Recipe"] });
    await c().store.update(plain.id, { body: `${PANCAKES}\nServe warm.` });
    const patched = await api.patch(`/api/memories/${plain.id}`, { customKeywords: ["Recipe", "Breakfast"], body: PANCAKES });
    expect(patched.status).toBe(200);
    expect(keywordsOf(plain.id)).toEqual(["Recipe", "Breakfast"]);

    const renamed = (await capture({ body: TOAST, customKeywords: ["Cooking"] })).memory;
    // A merge, since the first memory already carries Recipe.
    expect(await c().store.renameKeyword("Cooking", "Recipe")).toMatchObject({ status: "merged", key: "recipe" });
    expect(keywordsOf(renamed.id)).toEqual(["Recipe"]);

    // A capture an older server saved without its keywords, recovered from the device with Recipe.
    const held = Number(
      context.db
        .prepare(`INSERT INTO memories (client_id, body, created_at, updated_at) VALUES (?, ?, ?, ?)`)
        .run("held-capture-0001", TEA, context.clock.now, context.clock.now).lastInsertRowid,
    );
    const reconciled = await api.postJson("/api/memories/reconcile", {
      clientId: "held-capture-0001",
      customKeywords: ["Recipe"],
      expectedUpdatedAt: context.clock.now,
    });
    expect(reconciled.status).toBe(200);
    expect(await reconciled.json()).toMatchObject({ status: "reconciled", memory: { id: held, customKeywords: ["Recipe"] } });
    await idle();
    expect(jobCount()).toBe(0);

    // A failed request stays failed through edits that keep the note and the keyword.
    const failed = await recipeIn("failed", WAFFLES);
    await c().store.update(failed.memory.id, { customKeywords: ["Recipe", "Family", "Retry"], pinned: true });
    await api.patch(`/api/memories/${failed.memory.id}`, { body: WAFFLES, category: "hobbies" });
    expect(jobRow(failed.memory.id)).toEqual(failed.row);
    expect(jobCount()).toBe(1);
  });

  it("keyword-only edits leave auto-tagging and embeddings alone; a body edit during a pending request uses them as before", async () => {
    const context = setup();
    const changes = recordChanges();
    const cost = async (work: () => Promise<unknown>) => {
      const calls = llm.requests.length;
      const embeds = context.embedder.documentCalls;
      await work();
      await idle();
      return { llm: llm.requests.length - calls, embeds: context.embedder.documentCalls - embeds };
    };

    // Queueing adds no AI request and no embedding to a capture: it costs what a capture without the option costs.
    const plainCost = await cost(() => capture({ body: TEA, customKeywords: ["Recipe"] }, false));
    expect(plainCost).toEqual({ llm: 1, embeds: 1 });
    let queued!: Awaited<ReturnType<typeof recipeIn>>;
    expect(await cost(async () => (queued = await recipeIn("pending", PANCAKES, ["Recipe", "Family"])))).toEqual(plainCost);
    const id = queued.memory.id;
    expect(c().store.require(id).enrichedAt).not.toBeNull();

    changes.length = 0;
    const keywordOnly = await cost(async () => {
      await c().store.update(id, { customKeywords: ["Family"] });
      await c().store.update(id, { customKeywords: ["Family", "Recipe"] });
      await c().store.update(id, { customKeywords: ["family", "RECIPE"] });
      await c().store.renameKeyword("Family", "Relatives");
      await c().store.renameKeyword("Recipe", "Cooking");
      await c().store.renameKeyword("Cooking", "Recipe");
    });
    expect(keywordOnly).toEqual({ llm: 0, embeds: 0 });
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.every((change) => change.kind === "updated" && !change.bodyChanged)).toBe(true);
    expect(c().store.require(id).enrichedAt).not.toBeNull();
    expect(jobRow(id)).toBeUndefined();

    // Finishing a request is a job-only write: no change event, no AI request, no embedding.
    const waffles = await recipeIn("pending", WAFFLES, ["Recipe"]);
    await idle();
    changes.length = 0;
    expect(
      await cost(async () => {
        expect(smart().dispatch(waffles.job)).toMatchObject({ body: WAFFLES });
        expect(smart().finish(waffles.job, READY)).toBe(true);
      }),
    ).toEqual({ llm: 0, embeds: 0 });
    expect(changes).toEqual([]);

    // A body edit while a request is pending drops it and still re-tags and re-embeds the note, once.
    const crepes = await recipeIn("pending", CREPES, ["Recipe"]);
    await idle();
    changes.length = 0;
    expect(await cost(() => c().store.update(crepes.memory.id, { body: `${CREPES}\nServe with jam.` }))).toEqual({
      llm: 1,
      embeds: 1,
    });
    expect(changes).toEqual([{ kind: "updated", id: crepes.memory.id, bodyChanged: true }]);
    expect(jobRow(crepes.memory.id)).toBeUndefined();
    expectStale(crepes.job);
    expect(c().store.require(crepes.memory.id).enrichedAt).not.toBeNull();

    // Every AI request made here was auto-tagging; nothing in this task formats a recipe.
    expect(llm.requests.length).toBeGreaterThan(0);
    expect(llm.requests.every((request) => request.system === ENRICH_PROMPT)).toBe(true);
  });
});
