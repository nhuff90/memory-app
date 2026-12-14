import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RecipeCard } from "../../shared/recipe.js";
import type { Memory } from "../../shared/types.js";
import { openDb } from "../src/db.js";
import { MemoryStore, type MemoryChange } from "../src/memories.js";
import { PhotoStore } from "../src/photos.js";
import {
  RECIPE_FORMAT_VERSION,
  SmartTagStore,
  type RecipeOutcome,
  type SmartTagJob,
  type SmartTagRequestResult,
} from "../src/smartTags.js";
import { fakeJpeg, makeContext, type TestContext } from "./helpers.js";

let ctx: TestContext;
let tags: SmartTagStore;
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const PANCAKES = "Pancakes\n2 cups flour\n1 egg\nWhisk, then fry in butter.";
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

function setup(): void {
  ctx = makeContext();
  cleanups.push(ctx.cleanup);
  // The test clock stays fixed unless a test moves it, so request IDs can't depend on time.
  tags = new SmartTagStore(ctx.db, () => ctx.clock.now);
}

async function memory(body = PANCAKES, customKeywords = ["Recipe"]): Promise<Memory> {
  return (await ctx.store.create({ body, customKeywords })).memory;
}

function jobRow(memoryId: number): JobRow | undefined {
  return ctx.db.prepare(`SELECT * FROM smart_tag_jobs WHERE memory_id = ?`).get(memoryId) as JobRow | undefined;
}

function jobCount(): number {
  return (ctx.db.prepare(`SELECT count(*) AS n FROM smart_tag_jobs`).get() as { n: number }).n;
}

function requested(result: SmartTagRequestResult): string {
  if (result.status !== "requested") throw new Error(`Expected a new request, got ${JSON.stringify(result)}`);
  expect(result.requestId).toMatch(/\S/);
  return result.requestId;
}

function job(memoryId: number, requestId: string): SmartTagJob {
  return { memoryId, kind: "recipe", requestId };
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("requesting a recipe card", () => {
  it("stores one pending request with a fresh ID, the note's digest and the format version, and no note text", async () => {
    setup();
    const recipe = await memory();
    expect(tags.recipeState(recipe.id)).toEqual({ status: "idle" });

    const requestId = requested(tags.request(recipe.id, "recipe"));

    const row = jobRow(recipe.id)!;
    expect(row).toEqual({
      memory_id: recipe.id,
      kind: "recipe",
      request_id: requestId,
      source_digest: sha256(PANCAKES),
      format_version: RECIPE_FORMAT_VERSION,
      state: "pending",
      result_json: null,
      failure_code: null,
      requested_at: ctx.clock.now,
      finished_at: null,
    });
    expect(RECIPE_FORMAT_VERSION).toBe(1);
    expect(Object.values(row).some((value) => typeof value === "string" && value.includes("flour"))).toBe(false);
    expect(tags.recipeState(recipe.id)).toEqual({ status: "pending" });
  });

  it("uses the normalized Recipe keyword only, whatever its spelling", async () => {
    setup();
    const shouted = await memory(PANCAKES, ["RECIPE", "Family"]);
    expect(requested(tags.request(shouted.id, "recipe"))).toBeTruthy();
    for (const keywords of [["Recipes"], ["Family recipe"], ["#recipe"], []]) {
      const other = await memory(PANCAKES, keywords);
      expect(tags.request(other.id, "recipe")).toEqual({ status: "rejected", reason: "untagged" });
    }
    // An automatic tag never selects the processor; only the user's own keyword does.
    const autoTagged = await memory(PANCAKES, []);
    expect(ctx.store.applyEnrichment(autoTagged.id, { body: PANCAKES, captions: null }, { category: "hobbies", tags: ["recipe"] }))
      .toBe(true);
    expect(tags.request(autoTagged.id, "recipe")).toEqual({ status: "rejected", reason: "untagged" });
    expect(jobCount()).toBe(1);
  });

  it("rejects missing, outdated, untagged and bodyless memories without writing anything", async () => {
    setup();
    expect(tags.request(9999, "recipe")).toEqual({ status: "rejected", reason: "missing" });

    const outdated = await memory();
    await ctx.store.update(outdated.id, { archived: true });
    expect(tags.request(outdated.id, "recipe")).toEqual({ status: "rejected", reason: "outdated" });

    const untagged = await memory(PANCAKES, ["Breakfast"]);
    expect(tags.request(untagged.id, "recipe")).toEqual({ status: "rejected", reason: "untagged" });

    const photoOnly = (
      await ctx.store.create({ body: "", customKeywords: ["Recipe"], photos: [{ full: fakeJpeg(), thumb: fakeJpeg() }] })
    ).memory;
    expect(tags.request(photoOnly.id, "recipe")).toEqual({ status: "rejected", reason: "bodyless" });

    expect(jobCount()).toBe(0);
    for (const id of [9999, outdated.id, untagged.id, photoOnly.id]) expect(tags.recipeState(id)).toEqual({ status: "idle" });
  });

  it("treats a repeated request on a matching pending or ready row as a no-op", async () => {
    setup();
    const recipe = await memory();
    const requestId = requested(tags.request(recipe.id, "recipe"));
    const pending = jobRow(recipe.id);
    ctx.clock.now += 5000;

    expect(tags.request(recipe.id, "recipe")).toEqual({ status: "unchanged" });
    expect(tags.request(recipe.id, "recipe", { retry: true })).toEqual({ status: "unchanged" });
    expect(jobRow(recipe.id)).toEqual(pending);

    expect(tags.finish(job(recipe.id, requestId), READY)).toBe(true);
    const ready = jobRow(recipe.id);
    ctx.clock.now += 5000;
    expect(tags.request(recipe.id, "recipe")).toEqual({ status: "unchanged" });
    expect(tags.request(recipe.id, "recipe", { retry: true })).toEqual({ status: "unchanged" });
    expect(jobRow(recipe.id)).toEqual(ready);
    expect(tags.recipeState(recipe.id)).toEqual({ status: "ready", card: CARD });
  });

  it("only retries a failed row when asked, with a new request ID each time even when the clock stands still", async () => {
    setup();
    const recipe = await memory();
    const first = requested(tags.request(recipe.id, "recipe"));
    expect(tags.finish(job(recipe.id, first), { status: "failed", reason: "unavailable" })).toBe(true);
    expect(tags.recipeState(recipe.id)).toEqual({ status: "failed", reason: "unavailable" });

    const failed = jobRow(recipe.id);
    expect(tags.request(recipe.id, "recipe")).toEqual({ status: "unchanged" });
    expect(jobRow(recipe.id)).toEqual(failed);

    const second = requested(tags.request(recipe.id, "recipe", { retry: true }));
    expect(second).not.toBe(first);
    expect(jobRow(recipe.id)).toMatchObject({
      request_id: second,
      state: "pending",
      result_json: null,
      failure_code: null,
      requested_at: ctx.clock.now,
      finished_at: null,
    });
    expect(tags.recipeState(recipe.id)).toEqual({ status: "pending" });

    // The earlier generation can neither succeed nor fail any more.
    expect(tags.finish(job(recipe.id, first), READY)).toBe(false);
    expect(tags.finish(job(recipe.id, first), { status: "failed", reason: "not_recipe" })).toBe(false);
    expect(tags.dispatch(job(recipe.id, first))).toBeNull();
    expect(tags.recipeState(recipe.id)).toEqual({ status: "pending" });

    expect(tags.finish(job(recipe.id, second), { status: "failed", reason: "invalid_reply" })).toBe(true);
    const third = requested(tags.request(recipe.id, "recipe", { retry: true }));
    expect(new Set([first, second, third]).size).toBe(3);
    expect(tags.finish(job(recipe.id, second), READY)).toBe(false);
    expect(tags.finish(job(recipe.id, third), READY)).toBe(true);
    expect(tags.recipeState(recipe.id)).toEqual({ status: "ready", card: CARD });
  });

  it("starts a new attempt for a changed note and never shows the old note's result", async () => {
    setup();
    const recipe = await memory();
    const first = requested(tags.request(recipe.id, "recipe"));
    expect(tags.finish(job(recipe.id, first), READY)).toBe(true);

    const edited = `${PANCAKES}\nServe warm.`;
    await ctx.store.update(recipe.id, { body: edited });
    expect(tags.recipeState(recipe.id)).toEqual({ status: "idle" });

    const second = requested(tags.request(recipe.id, "recipe"));
    expect(second).not.toBe(first);
    expect(jobRow(recipe.id)).toMatchObject({ request_id: second, source_digest: sha256(edited), state: "pending" });
    expect(tags.finish(job(recipe.id, first), READY)).toBe(false);
    expect(tags.recipeState(recipe.id)).toEqual({ status: "pending" });
  });

  it("starts a new attempt when a pending request's note was changed back and forth without invalidation", async () => {
    setup();
    const recipe = await memory();
    const first = requested(tags.request(recipe.id, "recipe"));
    await ctx.store.update(recipe.id, { body: "Waffles\n2 cups flour\nCook in the iron." });
    const second = requested(tags.request(recipe.id, "recipe"));
    await ctx.store.update(recipe.id, { body: PANCAKES });
    // Same text as the first request, but the pending row now belongs to the second one, which read other text.
    const third = requested(tags.request(recipe.id, "recipe"));
    expect(new Set([first, second, third]).size).toBe(3);
    expect(tags.finish(job(recipe.id, first), READY)).toBe(false);
    expect(tags.finish(job(recipe.id, second), READY)).toBe(false);
    expect(tags.finish(job(recipe.id, third), READY)).toBe(true);
  });
});

describe("pending work, dispatch and completion", () => {
  it("finds pending requests oldest first without their notes, and dispatches the current note", async () => {
    setup();
    const first = await memory();
    const second = await memory("Toast\n2 slices bread\nToast the bread.");
    const done = await memory("Tea\n1 tea bag\nSteep for 3 minutes.");
    const doneId = requested(tags.request(done.id, "recipe"));
    ctx.clock.now += 1;
    const secondId = requested(tags.request(second.id, "recipe"));
    ctx.clock.now += 1;
    const firstId = requested(tags.request(first.id, "recipe"));
    expect(tags.finish(job(done.id, doneId), { status: "failed", reason: "not_recipe" })).toBe(true);

    const pending = tags.pending("recipe");
    expect(pending).toEqual([job(second.id, secondId), job(first.id, firstId)]);
    expect(tags.pending("recipe", 1)).toEqual([job(second.id, secondId)]);

    expect(tags.dispatch(pending[0]!)).toEqual({ ...job(second.id, secondId), body: "Toast\n2 slices bread\nToast the bread." });
    expect(tags.dispatch(pending[1]!)).toEqual({ ...job(first.id, firstId), body: PANCAKES });
    // Dispatching doesn't claim or change anything: the work stays discoverable until it finishes.
    expect(tags.pending("recipe")).toEqual(pending);
    expect(tags.dispatch(job(done.id, doneId))).toBeNull();
    expect(jobRow(done.id)).toMatchObject({ state: "failed", failure_code: "not_recipe" });
  });

  it("rechecks eligibility and the note before dispatch, removing a request that went stale", async () => {
    setup();
    const edited = await memory();
    const editedId = requested(tags.request(edited.id, "recipe"));
    await ctx.store.update(edited.id, { body: "Pancakes\n3 cups flour\nFry." });
    expect(tags.dispatch(job(edited.id, editedId))).toBeNull();
    expect(jobRow(edited.id)).toBeUndefined();

    const archived = await memory();
    const archivedId = requested(tags.request(archived.id, "recipe"));
    await ctx.store.update(archived.id, { archived: true });
    expect(tags.dispatch(job(archived.id, archivedId))).toBeNull();
    expect(jobRow(archived.id)).toBeUndefined();

    const untagged = await memory();
    const untaggedId = requested(tags.request(untagged.id, "recipe"));
    await ctx.store.update(untagged.id, { customKeywords: ["Breakfast"] });
    expect(tags.dispatch(job(untagged.id, untaggedId))).toBeNull();
    expect(jobRow(untagged.id)).toBeUndefined();

    const wrongId = await memory();
    requested(tags.request(wrongId.id, "recipe"));
    const kept = jobRow(wrongId.id);
    expect(tags.dispatch(job(wrongId.id, "not-the-request"))).toBeNull();
    expect(jobRow(wrongId.id)).toEqual(kept);
    expect(tags.pending("recipe")).toEqual([job(wrongId.id, kept!.request_id)]);
  });

  it("saves a result only over the matching pending request, by a conditional update", async () => {
    setup();
    const recipe = await memory();
    const requestId = requested(tags.request(recipe.id, "recipe"));
    ctx.clock.now += 2000;

    expect(tags.finish(job(recipe.id, "some-other-request"), READY)).toBe(false);
    expect(tags.finish({ memoryId: recipe.id + 1, kind: "recipe", requestId }, READY)).toBe(false);
    expect(jobRow(recipe.id)).toMatchObject({ state: "pending", request_id: requestId });

    expect(tags.finish(job(recipe.id, requestId), READY)).toBe(true);
    expect(jobRow(recipe.id)).toMatchObject({
      state: "ready",
      result_json: JSON.stringify(CARD),
      failure_code: null,
      finished_at: ctx.clock.now,
    });
    // A duplicate completion of the same request, success or failure, changes nothing.
    const ready = jobRow(recipe.id);
    expect(tags.finish(job(recipe.id, requestId), { status: "failed", reason: "unavailable" })).toBe(false);
    expect(tags.finish(job(recipe.id, requestId), { status: "ready", card: { ...CARD, title: "Other" } })).toBe(false);
    expect(jobRow(recipe.id)).toEqual(ready);

    // After the request is removed, a late result never brings the row back.
    expect(tags.clear(recipe.id)).toBe(1);
    expect(tags.finish(job(recipe.id, requestId), READY)).toBe(false);
    expect(tags.finish(job(recipe.id, requestId), { status: "failed", reason: "unavailable" })).toBe(false);
    expect(jobRow(recipe.id)).toBeUndefined();
    expect(tags.recipeState(recipe.id)).toEqual({ status: "idle" });
  });

  it("saves no stale success or failure for a memory that changed while the request was out", async () => {
    setup();
    const cases: [string, (id: number) => Promise<unknown>][] = [
      ["edited", (id) => ctx.store.update(id, { body: "Crepes\n1 cup flour\nCook thin." })],
      ["archived", (id) => ctx.store.update(id, { archived: true })],
      ["untagged", (id) => ctx.store.update(id, { customKeywords: [] })],
    ];
    for (const [, change] of cases) {
      for (const outcome of [READY, { status: "failed", reason: "not_recipe" } as const]) {
        const recipe = await memory();
        const requestId = requested(tags.request(recipe.id, "recipe"));
        expect(tags.dispatch(job(recipe.id, requestId))).not.toBeNull();
        await change(recipe.id);
        expect(tags.finish(job(recipe.id, requestId), outcome)).toBe(false);
        expect(jobRow(recipe.id)).toBeUndefined();
        expect(tags.recipeState(recipe.id)).toEqual({ status: "idle" });
      }
    }
  });

  it("saves nothing for a deleted memory, even when a new memory reuses its ID", async () => {
    setup();
    const recipe = await memory();
    const oldId = requested(tags.request(recipe.id, "recipe"));
    expect(await ctx.store.delete(recipe.id)).toBe(true);
    expect(jobCount()).toBe(0);
    expect(tags.dispatch(job(recipe.id, oldId))).toBeNull();
    expect(tags.finish(job(recipe.id, oldId), READY)).toBe(false);
    expect(jobCount()).toBe(0);

    // SQLite hands the highest deleted ID out again; the same note and keyword don't make the old request current.
    const reused = await memory();
    expect(reused.id).toBe(recipe.id);
    expect(tags.finish(job(reused.id, oldId), READY)).toBe(false);
    expect(tags.recipeState(reused.id)).toEqual({ status: "idle" });
    const newId = requested(tags.request(reused.id, "recipe"));
    expect(newId).not.toBe(oldId);
    expect(tags.finish(job(reused.id, oldId), { status: "failed", reason: "unavailable" })).toBe(false);
    expect(tags.recipeState(reused.id)).toEqual({ status: "pending" });
    expect(tags.finish(job(reused.id, newId), READY)).toBe(true);
  });

  it("validates results before saving them and keeps raw errors out", async () => {
    setup();
    const recipe = await memory();
    const requestId = requested(tags.request(recipe.id, "recipe"));
    const rawError = { status: "failed", reason: "Error: 529 overloaded at api" } as unknown as RecipeOutcome;
    expect(() => tags.finish(job(recipe.id, requestId), rawError)).toThrow(TypeError);
    expect(() => tags.finish(job(recipe.id, requestId), { status: "oops" } as unknown as RecipeOutcome)).toThrow(TypeError);
    expect(jobRow(recipe.id)).toMatchObject({ state: "pending", failure_code: null, result_json: null });

    // A card that doesn't validate is never stored: it is an invalid reply, which can be retried.
    expect(tags.finish(job(recipe.id, requestId), { status: "ready", card: { ...CARD, ingredients: [] } })).toBe(true);
    expect(jobRow(recipe.id)).toMatchObject({ state: "failed", result_json: null, failure_code: "invalid_reply" });
    expect(tags.recipeState(recipe.id)).toEqual({ status: "failed", reason: "invalid_reply" });

    const retried = requested(tags.request(recipe.id, "recipe", { retry: true }));
    const extra = { ...CARD, calories: "900" } as unknown as RecipeCard;
    expect(tags.finish(job(recipe.id, retried), { status: "ready", card: extra })).toBe(true);
    expect(jobRow(recipe.id)).toMatchObject({ state: "failed", result_json: null, failure_code: "invalid_reply" });
  });
});

describe("stored states", () => {
  it("maps absence to idle, and only ready has a card and only failed a reason", async () => {
    setup();
    const recipe = await memory();
    expect(tags.recipeState(recipe.id)).toEqual({ status: "idle" });
    expect(tags.recipeState(12345)).toEqual({ status: "idle" });

    const insert = (state: string, result: string | null, failure: string | null, finished: number | null) =>
      ctx.db
        .prepare(`INSERT INTO smart_tag_jobs (memory_id, kind, request_id, source_digest, format_version, state, result_json,
            failure_code, requested_at, finished_at) VALUES (?, 'recipe', 'manual', ?, 1, ?, ?, ?, 1, ?)`)
        .run(recipe.id, sha256(PANCAKES), state, result, failure, finished);
    const card = JSON.stringify(CARD);
    expect(() => insert("ready", null, null, 2)).toThrow(/CHECK/);
    expect(() => insert("ready", card, "invalid_reply", 2)).toThrow(/CHECK/);
    expect(() => insert("failed", null, null, 2)).toThrow(/CHECK/);
    expect(() => insert("failed", card, "not_recipe", 2)).toThrow(/CHECK/);
    expect(() => insert("pending", card, null, null)).toThrow(/CHECK/);
    expect(() => insert("pending", null, "unavailable", null)).toThrow(/CHECK/);
    expect(() => insert("pending", null, null, 2)).toThrow(/CHECK/);
    expect(() => insert("running", null, null, null)).toThrow(/CHECK/);
    // A failure is a short code, never an error message.
    expect(() => insert("failed", null, "Error: overloaded", 2)).toThrow(/CHECK/);
    expect(() => insert("failed", null, "", 2)).toThrow(/CHECK/);
    expect(jobCount()).toBe(0);
    expect(() =>
      ctx.db
        .prepare(`INSERT INTO smart_tag_jobs (memory_id, kind, request_id, source_digest, format_version, state, requested_at)
          VALUES (9999, 'recipe', 'orphan', 'digest', 1, 'pending', 1)`)
        .run(),
    ).toThrow(/FOREIGN KEY/);

    insert("ready", card, null, 2);
    expect(tags.recipeState(recipe.id)).toEqual({ status: "ready", card: CARD });
  });

  it("reads a malformed stored version 1 result as an invalid reply that can be retried", async () => {
    setup();
    const malformed: [string, string | null, string | null][] = [
      ["ready", "{not json", null],
      ["ready", "null", null],
      ["ready", JSON.stringify({ title: "Pancakes" }), null],
      ["ready", JSON.stringify({ ...CARD, steps: ["   "] }), null],
      ["ready", JSON.stringify({ ...CARD, extra: "x" }), null],
      ["ready", JSON.stringify({ status: "ready", card: CARD }), null],
      ["failed", null, "exploded"],
    ];
    for (const [state, result, failure] of malformed) {
      const recipe = await memory();
      const requestId = requested(tags.request(recipe.id, "recipe"));
      ctx.db
        .prepare(`UPDATE smart_tag_jobs SET state = ?, result_json = ?, failure_code = ?, finished_at = 1 WHERE memory_id = ?`)
        .run(state, result, failure, recipe.id);
      const stored = jobRow(recipe.id);

      expect(tags.recipeState(recipe.id)).toEqual({ status: "failed", reason: "invalid_reply" });
      expect(tags.request(recipe.id, "recipe")).toEqual({ status: "unchanged" });
      expect(jobRow(recipe.id)).toEqual(stored);
      const retried = requested(tags.request(recipe.id, "recipe", { retry: true }));
      expect(retried).not.toBe(requestId);
      expect(tags.recipeState(recipe.id)).toEqual({ status: "pending" });
      expect(tags.finish(job(recipe.id, retried), READY)).toBe(true);
      expect(tags.recipeState(recipe.id)).toEqual({ status: "ready", card: CARD });
    }
  });

  it("leaves rows of an unknown future format version untouched and never shows them as ready", async () => {
    setup();
    const readyFuture = await memory();
    const readyId = requested(tags.request(readyFuture.id, "recipe"));
    expect(tags.finish(job(readyFuture.id, readyId), READY)).toBe(true);
    ctx.db
      .prepare(`UPDATE smart_tag_jobs SET format_version = 2, result_json = ? WHERE memory_id = ?`)
      .run(JSON.stringify({ version: 2, sections: [] }), readyFuture.id);
    const pendingFuture = await memory();
    const pendingId = requested(tags.request(pendingFuture.id, "recipe"));
    ctx.db.prepare(`UPDATE smart_tag_jobs SET format_version = 2 WHERE memory_id = ?`).run(pendingFuture.id);
    const before = [jobRow(readyFuture.id), jobRow(pendingFuture.id)];

    for (const id of [readyFuture.id, pendingFuture.id]) {
      expect(tags.recipeState(id)).toEqual({ status: "idle" });
      expect(tags.request(id, "recipe")).toEqual({ status: "unchanged" });
      expect(tags.request(id, "recipe", { retry: true })).toEqual({ status: "unchanged" });
    }
    expect(tags.pending("recipe")).toEqual([]);
    expect(tags.dispatch(job(pendingFuture.id, pendingId))).toBeNull();
    expect(tags.finish(job(pendingFuture.id, pendingId), READY)).toBe(false);
    expect(tags.finish(job(pendingFuture.id, pendingId), { status: "failed", reason: "unavailable" })).toBe(false);
    // A changed note leaves them alone too.
    await ctx.store.update(readyFuture.id, { body: `${PANCAKES}\nServe warm.` });
    expect(tags.request(readyFuture.id, "recipe")).toEqual({ status: "unchanged" });
    expect([jobRow(readyFuture.id), jobRow(pendingFuture.id)]).toEqual(before);

    // Clearing, for the kind or for every kind, on its own or in the caller's transaction, never removes them.
    for (const id of [readyFuture.id, pendingFuture.id]) {
      expect(tags.clear(id, "recipe")).toBe(0);
      expect(tags.clear(id)).toBe(0);
      ctx.db.transaction(() => {
        expect(tags.clear(id, "recipe")).toBe(0);
        expect(tags.clear(id)).toBe(0);
      })();
    }
    expect([jobRow(readyFuture.id), jobRow(pendingFuture.id)]).toEqual(before);
    expect(tags.request(readyFuture.id, "recipe", { retry: true })).toEqual({ status: "unchanged" });
    expect(jobRow(readyFuture.id)!.request_id).toBe(readyId);
    expect(tags.recipeState(readyFuture.id)).toEqual({ status: "idle" });

    // Deleting the memory still removes its work with it.
    expect(await ctx.store.delete(pendingFuture.id)).toBe(true);
    expect(jobRow(pendingFuture.id)).toBeUndefined();
    expect(jobRow(readyFuture.id)).toEqual(before[0]);
  });

  it("clears this app's version 1 work for one kind or every kind, leaving kinds it doesn't run in place", async () => {
    setup();
    const recipe = await memory();
    const rows = () =>
      ctx.db.prepare(`SELECT * FROM smart_tag_jobs WHERE memory_id = ? ORDER BY kind`).all(recipe.id) as JobRow[];
    ctx.db
      .prepare(`INSERT INTO smart_tag_jobs (memory_id, kind, request_id, source_digest, format_version, state, requested_at)
        VALUES (?, 'checklist', 'checklist-request', 'digest', 1, 'pending', 1)`)
      .run(recipe.id);
    const other = rows();
    expect(other).toHaveLength(1);

    for (const clear of [() => tags.clear(recipe.id, "recipe"), () => tags.clear(recipe.id)]) {
      const requestId = requested(tags.request(recipe.id, "recipe"));
      expect(rows()).toHaveLength(2);
      expect(clear()).toBe(1);
      expect(rows()).toEqual(other);
      expect(tags.finish(job(recipe.id, requestId), READY)).toBe(false);
      expect(tags.finish(job(recipe.id, requestId), { status: "failed", reason: "unavailable" })).toBe(false);
      expect(tags.recipeState(recipe.id)).toEqual({ status: "idle" });
      expect(rows()).toEqual(other);
    }
  });
});

describe("transactions and side effects", () => {
  it("requests, finishes and clears inside the caller's transaction, rolling back with it", async () => {
    setup();
    const recipe = await memory();
    const fail = new Error("caller failed");

    expect(() =>
      ctx.db.transaction(() => {
        requested(tags.request(recipe.id, "recipe"));
        throw fail;
      })(),
    ).toThrow(fail);
    expect(jobRow(recipe.id)).toBeUndefined();

    const requestId = requested(tags.request(recipe.id, "recipe"));
    expect(() =>
      ctx.db.transaction(() => {
        expect(tags.finish(job(recipe.id, requestId), READY)).toBe(true);
        throw fail;
      })(),
    ).toThrow(fail);
    expect(tags.recipeState(recipe.id)).toEqual({ status: "pending" });

    expect(() =>
      ctx.db.transaction(() => {
        expect(tags.clear(recipe.id, "recipe")).toBe(1);
        expect(jobRow(recipe.id)).toBeUndefined();
        throw fail;
      })(),
    ).toThrow(fail);
    expect(jobRow(recipe.id)).toMatchObject({ request_id: requestId, state: "pending" });

    // Committed together with the caller's own write, the clear sticks and the late result is refused.
    ctx.db.transaction(() => {
      ctx.db.prepare(`UPDATE memories SET pinned = 1 WHERE id = ?`).run(recipe.id);
      expect(tags.clear(recipe.id)).toBe(1);
    })();
    expect(jobRow(recipe.id)).toBeUndefined();
    expect(ctx.store.require(recipe.id).pinned).toBe(true);
    expect(tags.finish(job(recipe.id, requestId), READY)).toBe(false);
    expect(tags.recipeState(recipe.id)).toEqual({ status: "idle" });
    expect(tags.clear(recipe.id)).toBe(0);
  });

  it("removes a memory's work when the memory is deleted", async () => {
    setup();
    const keep = await memory();
    const remove = await memory();
    requested(tags.request(keep.id, "recipe"));
    const removedId = requested(tags.request(remove.id, "recipe"));
    expect(tags.finish(job(remove.id, removedId), READY)).toBe(true);

    expect(await ctx.store.delete(remove.id)).toBe(true);
    expect(jobRow(remove.id)).toBeUndefined();
    expect(jobRow(keep.id)).toMatchObject({ state: "pending" });
    expect(jobCount()).toBe(1);
  });

  it("job-only writes leave the memory, keywords, receipts, photos, embeddings, usage and search untouched", async () => {
    setup();
    const { memory: recipe } = await ctx.store.create({
      body: PANCAKES,
      clientId: "capture-pancakes",
      customKeywords: ["Recipe", "Family"],
      photos: [{ full: fakeJpeg("card"), thumb: fakeJpeg("card-thumb") }],
    });
    await ctx.store.saveCaption(recipe.photos[0]!.id, "A handwritten card", "Grandma's pancakes\nbuttermilk");
    ctx.store.applyEnrichment(recipe.id, { body: PANCAKES, captions: "A handwritten card" }, { category: "hobbies", tags: ["breakfast"] });
    ctx.db
      .prepare(`INSERT INTO ai_usage (at, kind, model, input_tokens, output_tokens) VALUES (?, 'caption', 'claude-haiku-5-5', 10, 5)`)
      .run(ctx.clock.now);

    const snapshot = async () => ({
      memory: ctx.store.require(recipe.id),
      row: ctx.store.getRow(recipe.id),
      keywords: ctx.db.prepare(`SELECT * FROM memory_keywords ORDER BY memory_id, keyword`).all(),
      receipts: ctx.db.prepare(`SELECT * FROM capture_receipts ORDER BY client_id`).all(),
      photos: ctx.db.prepare(`SELECT * FROM photos ORDER BY id`).all(),
      embeddings: ctx.db.prepare(`SELECT * FROM embeddings ORDER BY memory_id`).all(),
      usage: ctx.db.prepare(`SELECT * FROM ai_usage ORDER BY id`).all(),
      search: await Promise.all(
        ["pancakes", "flour", "breakfast", "family", "buttermilk", "handwritten"].map(async (term) =>
          (await ctx.search.search(term)).map((hit) => ({ id: hit.id, keywordRank: hit.keywordRank })),
        ),
      ),
    });
    const before = await snapshot();
    expect(before.embeddings).toHaveLength(1);
    expect(before.search.every((hits) => hits.some((hit) => hit.id === recipe.id))).toBe(true);
    const embedded = ctx.embedder.documentCalls;
    const changes: MemoryChange[] = [];
    ctx.store.onChange((change) => {
      changes.push(change);
    });

    ctx.clock.now += 60_000;
    const first = requested(tags.request(recipe.id, "recipe"));
    expect(tags.request(recipe.id, "recipe")).toEqual({ status: "unchanged" });
    expect(tags.dispatch(job(recipe.id, first))).toMatchObject({ body: PANCAKES });
    ctx.clock.now += 60_000;
    expect(tags.finish(job(recipe.id, first), { status: "failed", reason: "unavailable" })).toBe(true);
    const second = requested(tags.request(recipe.id, "recipe", { retry: true }));
    expect(tags.finish(job(recipe.id, second), READY)).toBe(true);
    expect(tags.recipeState(recipe.id)).toEqual({ status: "ready", card: CARD });
    expect(tags.pending("recipe")).toEqual([]);
    expect(tags.clear(recipe.id)).toBe(1);
    requested(tags.request(recipe.id, "recipe"));

    expect(await snapshot()).toEqual(before);
    expect(ctx.embedder.documentCalls).toBe(embedded);
    expect(changes).toEqual([]);
  });
});

describe("restarts", () => {
  it("finds unfinished work again after a restart and can still finish it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-smart-tags-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "recall.db");
    const photos = new PhotoStore(join(dir, "photos"));
    const now = () => 1_800_000_000_000;

    const before = openDb(file);
    let sent!: SmartTagJob;
    let waiting!: SmartTagJob;
    try {
      const store = new MemoryStore(before, photos, now, () => {});
      const { memory: first } = await store.create({ body: PANCAKES, customKeywords: ["Recipe"] });
      const { memory: second } = await store.create({ body: "Toast\n2 slices bread\nToast the bread.", customKeywords: ["Recipe"] });
      const smart = new SmartTagStore(before, now);
      sent = job(first.id, requested(smart.request(first.id, "recipe")));
      waiting = job(second.id, requested(smart.request(second.id, "recipe")));
      // The first request was handed to the processor when the process stopped; neither one finished.
      expect(smart.dispatch(sent)).toMatchObject({ body: PANCAKES });
    } finally { before.close(); }

    const after = openDb(file);
    try {
      const smart = new SmartTagStore(after, now);
      expect(smart.pending("recipe")).toEqual([sent, waiting]);
      expect(smart.recipeState(sent.memoryId)).toEqual({ status: "pending" });
      expect(smart.dispatch(sent)).toMatchObject({ body: PANCAKES });
      expect(smart.finish(sent, READY)).toBe(true);
      expect(smart.recipeState(sent.memoryId)).toEqual({ status: "ready", card: CARD });
    } finally { after.close(); }

    const again = openDb(file);
    try {
      const smart = new SmartTagStore(again, now);
      expect(smart.recipeState(sent.memoryId)).toEqual({ status: "ready", card: CARD });
      expect(smart.pending("recipe")).toEqual([waiting]);
    } finally { again.close(); }
  });
});
