import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditedRecipeCard, RecipeCard } from "../../shared/recipe.js";
import { projectRecipeText } from "../../shared/recipeRecall.js";
import { openDb, type DB } from "../src/db.js";
import { SmartTagStore, sourceDigest } from "../src/smartTags.js";
import { makeContext, type TestContext } from "./helpers.js";

const BODY = "Soup\nBase\n1 onion\nTopping\n1 onion\nSimmer gently.";
const CARD: RecipeCard = {
  title: "Soup", servings: "", prepTime: "", cookTime: "",
  ingredients: ["1 onion", "1 onion"], steps: ["Simmer gently."], notes: [],
};
const FENNEL: EditedRecipeCard = { ...CARD, ingredients: ["1 fennel"], ingredientHeadings: [] };
let ctx: TestContext | undefined;
const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  ctx?.cleanup();
  ctx = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(): TestContext {
  ctx = makeContext(); // No LLM, fake embedder only; AI is off.
  return ctx;
}

function matches(db: DB, query: string, includeArchived = false): number[] {
  return (db.prepare(`SELECT f.rowid AS id FROM temp.recipe_fts f JOIN memories m ON m.id = f.rowid
    WHERE recipe_fts MATCH ? AND (? OR m.archived_at IS NULL) ORDER BY f.rowid`)
    .all(query, Number(includeArchived)) as { id: number }[]).map((row) => row.id);
}

function entries(db: DB): unknown[] {
  return db.prepare(`SELECT rowid, search_text FROM temp.recipe_fts ORDER BY rowid`).all();
}

function untouched(db: DB): unknown {
  return Object.fromEntries([
    "memories", "memory_keywords", "photos", "embeddings", "capture_receipts", "ai_usage", "memories_fts",
  ].map((table) => [table, db.prepare(`SELECT * FROM ${table}`).all()]));
}

async function ready(c: TestContext) {
  const { memory } = await c.store.create({ body: BODY, customKeywords: ["Recipe", "Dinner"] });
  const request = c.store.smartTags.request(memory.id, "recipe");
  if (request.status !== "requested") throw new Error("Expected a new request");
  const job = { memoryId: memory.id, kind: "recipe" as const, requestId: request.requestId };
  expect(c.store.smartTags.finish(job, { status: "ready", card: CARD })).toBe(true);
  return { memory, job };
}

describe("connection-local recipe index", () => {
  it("indexes task 01 facts, including duplicate ingredients, and replaces manual corrections without source or AI changes", async () => {
    const c = setup();
    const { memory } = await ready(c);
    const smart = c.store.smartTags;
    expect(entries(c.db)).toEqual([{ rowid: memory.id, search_text: projectRecipeText(CARD, BODY).searchText }]);
    expect((entries(c.db)[0] as { search_text: string }).search_text.match(/1 onion/g)).toHaveLength(2);
    expect(matches(c.db, "onions")).toEqual([memory.id]); // Same porter tokenizer as memories_fts.
    const before = untouched(c.db);
    const embeds = c.embedder.documentCalls;
    const revision = smart.readRecipe(memory.id).revision!;
    expect(smart.editRecipe(memory.id, revision, FENNEL)).toBe(true);
    expect(smart.editRecipe(memory.id, revision, FENNEL)).toBe(true); // Lost-response retry.
    expect(matches(c.db, "fennel")).toEqual([memory.id]);
    expect(matches(c.db, "onion")).toEqual([]);
    expect(entries(c.db)).toEqual([{ rowid: memory.id, search_text: projectRecipeText(FENNEL, BODY).searchText }]);
    expect(smart.editRecipe(memory.id, revision, { ...FENNEL, ingredients: ["1 carrot"] })).toBe(false);
    expect(matches(c.db, "fennel")).toEqual([memory.id]);
    expect(smart.editRecipe(memory.id, smart.readRecipe(memory.id).revision!, { ...FENNEL, ingredients: ["1 carrot"] })).toBe(true);
    expect(matches(c.db, "fennel")).toEqual([]);
    expect(matches(c.db, "carrot")).toEqual([memory.id]);
    expect(untouched(c.db)).toEqual(before);
    expect(c.embedder.documentCalls).toBe(embeds);
    expect(c.store.require(memory.id).updatedAt).toBe(memory.updatedAt);
    expect(c.db.prepare(`SELECT * FROM ai_usage`).all()).toEqual([]);
  });

  it("rebuilds fresh and populated v7 files using only existing valid current generated and edited cards", () => {
    const dir = mkdtempSync(join(tmpdir(), "recall-recipe-index-"));
    dirs.push(dir);
    const file = join(dir, "recall.db");
    const fresh = openDb(file);
    try {
      expect(entries(fresh)).toEqual([]);
    } finally { fresh.close(); }
    // An external SQLite connection has no TEMP objects or application functions in its triggers.
    const old = new Database(file);
    let before: unknown;
    let jobs: unknown[];
    try {
      expect(old.pragma("user_version", { simple: true })).toBe(7);
      expect(old.prepare(`SELECT name FROM sqlite_master WHERE name LIKE 'recipe_%'`).all()).toEqual([]);
      const insert = old.prepare(`INSERT INTO smart_tag_jobs
        (memory_id, kind, request_id, source_digest, format_version, state, result_json, failure_code, requested_at, finished_at)
        VALUES (?, 'recipe', ?, ?, ?, ?, ?, ?, 1, ?)`);
      for (let id = 1; id <= 10; id++) {
        old.prepare(`INSERT INTO memories (id, body, created_at, updated_at, archived_at) VALUES (?, ?, 1, 2, ?)`)
          .run(id, id === 10 ? " " : BODY, id === 3 ? 3 : null);
        if (id !== 4) old.prepare(`INSERT INTO memory_keywords VALUES (?, 'recipe', 'Recipe', 1)`).run(id);
        const state = id === 8 ? "pending" : id === 9 ? "failed" : "ready";
        insert.run(id, `private-request-${id}`, id === 5 ? "stale-digest" : sourceDigest(id === 10 ? " " : BODY),
          id === 6 ? 999 : 1, state,
          state !== "ready" ? null : id === 7 ? '{"invalid":true}' : JSON.stringify(id === 2 ? FENNEL : CARD),
          state === "failed" ? "unavailable" : null, state === "pending" ? null : 2);
      }
      old.prepare(`INSERT INTO embeddings VALUES (1, 'fake', ?)`).run(Buffer.from([1, 2, 3, 4]));
      old.prepare(`INSERT INTO ai_usage (at, kind, model, input_tokens, output_tokens) VALUES (1, 'enrich', 'fake', 20, 10)`).run();
      before = untouched(old);
      jobs = old.prepare(`SELECT * FROM smart_tag_jobs`).all();
    } finally { old.close(); }
    for (let pass = 0; pass < 2; pass++) {
      const db = openDb(file);
      try {
        expect(matches(db, "soup", true)).toEqual([1, 2, 3]);
        expect(matches(db, "soup")).toEqual([1, 2]);
        expect(matches(db, "fennel")).toEqual([2]);
        expect(entries(db)).toHaveLength(3);
        expect(untouched(db)).toEqual(before);
        expect(db.prepare(`SELECT * FROM smart_tag_jobs`).all()).toEqual(jobs);
        expect(db.pragma("user_version", { simple: true })).toBe(7);
        // Querying and constructing another store never rebuild or scan all cards.
        const scan = vi.spyOn(SmartTagStore.prototype, "readyRecipeCards");
        new SmartTagStore(db);
        matches(db, "soup");
        expect(scan).not.toHaveBeenCalled();
        scan.mockRestore();
      } finally { db.close(); }
    }
  });

  it("initializes a genuinely new database without app data or persisted recipe schema", () => {
    const db = openDb(":memory:");
    try {
      expect(entries(db)).toEqual([]);
      expect(db.prepare(`SELECT name FROM main.sqlite_master WHERE name LIKE 'recipe_%'`).all()).toEqual([]);
      expect(db.prepare(`SELECT * FROM smart_tag_jobs`).all()).toEqual([]);
      expect(db.prepare(`SELECT * FROM ai_usage`).all()).toEqual([]);
    } finally { db.close(); }
  });

  it("keeps cards through unrelated keywords, case respelling, pinning, archive and restore", async () => {
    const c = setup();
    const { memory } = await ready(c);
    const before = entries(c.db);
    await c.store.update(memory.id, { pinned: true, customKeywords: ["RECIPE", "Family"] });
    await c.store.renameKeyword("recipe", "Recipe");
    await c.store.renameKeyword("Family", "Relatives");
    expect(entries(c.db)).toEqual(before);
    await c.store.update(memory.id, { archived: true });
    expect(entries(c.db)).toEqual(before);
    expect(matches(c.db, "soup")).toEqual([]);
    expect(matches(c.db, "soup", true)).toEqual([memory.id]);
    await c.store.update(memory.id, { archived: false });
    expect(matches(c.db, "soup")).toEqual([memory.id]);
  });

  it.each(["body", "remove", "rename", "merge", "reset", "delete"])("clears on %s and rejects late results", async (change) => {
    const c = setup();
    const { memory, job } = await ready(c);
    switch (change) {
      case "body": await c.store.update(memory.id, { body: `${BODY}\nNew source` }); break;
      case "remove": await c.store.update(memory.id, { customKeywords: ["Dinner"] }); break;
      case "rename": await c.store.renameKeyword("Recipe", "Cooking"); break;
      case "merge": await c.store.renameKeyword("Recipe", "Dinner"); break;
      case "reset": c.store.smartTags.clear(memory.id); break;
      case "delete": await c.store.delete(memory.id); break;
    }
    expect(entries(c.db)).toEqual([]);
    expect(c.store.smartTags.finish(job, { status: "ready", card: CARD })).toBe(false);
    expect(entries(c.db)).toEqual([]);
  });

  it.each([
    "UPDATE smart_tag_jobs SET format_version = 999",
    "UPDATE smart_tag_jobs SET result_json = '{}'",
    "UPDATE smart_tag_jobs SET source_digest = 'stale'",
    "UPDATE smart_tag_jobs SET state = 'failed', result_json = NULL, failure_code = 'unavailable'",
    "UPDATE smart_tag_jobs SET state = 'pending', result_json = NULL, finished_at = NULL",
    "UPDATE memories SET body = 'changed directly'",
    "DELETE FROM memory_keywords WHERE keyword = 'recipe'",
    "UPDATE memory_keywords SET keyword = 'cooking' WHERE keyword = 'recipe'",
    "DELETE FROM memories",
    "DELETE FROM smart_tag_jobs",
  ])("invalidates direct SQL transitions transactionally: %s", async (sql) => {
    const c = setup();
    await ready(c);
    const before = entries(c.db);
    expect(() => c.db.transaction(() => {
      c.db.exec(sql);
      expect(entries(c.db)).toEqual([]);
      throw new Error("rollback");
    })()).toThrow("rollback");
    expect(entries(c.db)).toEqual(before);
    c.db.exec(sql);
    expect(matches(c.db, "soup", true)).toEqual([]);
    expect(entries(c.db)).toEqual([]);
  });

  it("rolls back completion and correction together with their search text, including a failed SQL write", async () => {
    const c = setup();
    const { memory } = await ready(c);
    const smart = c.store.smartTags;
    const before = entries(c.db);
    const original = smart.readRecipe(memory.id);
    expect(() => c.db.transaction(() => {
      expect(smart.editRecipe(memory.id, original.revision!, FENNEL)).toBe(true);
      expect(matches(c.db, "fennel")).toEqual([memory.id]);
      throw new Error("rollback");
    })()).toThrow("rollback");
    expect(smart.readRecipe(memory.id)).toEqual(original);
    expect(entries(c.db)).toEqual(before);
    c.db.exec(`CREATE TEMP TRIGGER fail_card AFTER UPDATE ON main.smart_tag_jobs
      BEGIN SELECT RAISE(ABORT, 'save failed'); END`);
    expect(() => smart.editRecipe(memory.id, original.revision!, FENNEL)).toThrow("save failed");
    expect(smart.readRecipe(memory.id)).toEqual(original);
    expect(entries(c.db)).toEqual(before);
    c.db.exec(`DROP TRIGGER fail_card`);
    smart.clear(memory.id);
    const request = smart.request(memory.id, "recipe");
    if (request.status !== "requested") throw new Error("Expected pending");
    const job = { memoryId: memory.id, kind: "recipe" as const, requestId: request.requestId };
    expect(() => c.db.transaction(() => {
      expect(smart.finish(job, { status: "ready", card: CARD })).toBe(true);
      expect(matches(c.db, "soup")).toEqual([memory.id]);
      throw new Error("rollback");
    })()).toThrow("rollback");
    expect(smart.recipeState(memory.id)).toEqual({ status: "pending" });
    expect(entries(c.db)).toEqual([]);
    expect(smart.finish(job, { status: "failed", reason: "unavailable" })).toBe(true);
    expect(entries(c.db)).toEqual([]);
  });

  it("rejects stale completion after source changes and after cascade deletion with ID reuse", async () => {
    const c = setup();
    const { memory } = await ready(c);
    const smart = c.store.smartTags;
    smart.clear(memory.id);
    const request = smart.request(memory.id, "recipe");
    if (request.status !== "requested") throw new Error("Expected pending");
    const job = { memoryId: memory.id, kind: "recipe" as const, requestId: request.requestId };
    c.db.prepare(`UPDATE memories SET body = 'new source' WHERE id = ?`).run(memory.id);
    expect(smart.finish(job, { status: "ready", card: CARD })).toBe(false);
    expect(entries(c.db)).toEqual([]);
    c.db.prepare(`DELETE FROM memories WHERE id = ?`).run(memory.id);
    c.db.prepare(`INSERT INTO memories (id, body, created_at, updated_at) VALUES (?, ?, 1, 1)`).run(memory.id, BODY);
    c.db.prepare(`INSERT INTO memory_keywords VALUES (?, 'recipe', 'Recipe', 1)`).run(memory.id);
    const next = smart.request(memory.id, "recipe");
    if (next.status !== "requested") throw new Error("Expected new request");
    expect(smart.finish(job, { status: "ready", card: CARD })).toBe(false);
    expect(entries(c.db)).toEqual([]);
    expect(smart.finish({ ...job, requestId: next.requestId }, { status: "ready", card: CARD })).toBe(true);
    expect(matches(c.db, "soup")).toEqual([memory.id]);
  });
});
