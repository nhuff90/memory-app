import type { SavedRecipeCard } from "../../shared/recipe.js";
import { projectRecipeText } from "../../shared/recipeRecall.js";
import type { DB } from "./db.js";

/**
 * Rebuildable, connection-local card facts. rowid is the memory ID, so a save replaces rather than appends.
 * The app owns one connection; initialization reads all current cards once, even with AI disabled. Callers of
 * MATCH join memories and apply their existing outdated/other visibility filters before limiting results.
 * Search ranking and public search integration belong to the next task.
 *
 * TEMP triggers invalidate entries on the same connection, including direct SQL deletes and FK cascades.
 * They use no application functions and never enter the persistent schema. All FTS writes participate in the
 * source transaction/savepoint. Successful card writers repopulate only after the guarded job write succeeds.
 */
export function initializeRecipeIndex(db: DB, currentCards: () => Map<number, SavedRecipeCard>): void {
  db.transaction(() => {
    db.exec(`
      CREATE VIRTUAL TABLE temp.recipe_fts USING fts5(search_text, tokenize='porter unicode61');
      CREATE TEMP TRIGGER recipe_index_job_delete AFTER DELETE ON main.smart_tag_jobs
      WHEN old.kind = 'recipe' BEGIN
        DELETE FROM recipe_fts WHERE rowid = old.memory_id;
      END;
      CREATE TEMP TRIGGER recipe_index_job_update AFTER UPDATE ON main.smart_tag_jobs
      WHEN old.kind = 'recipe' BEGIN
        DELETE FROM recipe_fts WHERE rowid = old.memory_id;
      END;
      CREATE TEMP TRIGGER recipe_index_memory_delete AFTER DELETE ON main.memories BEGIN
        DELETE FROM recipe_fts WHERE rowid = old.id;
      END;
      CREATE TEMP TRIGGER recipe_index_body_update AFTER UPDATE OF body, id ON main.memories
      WHEN old.body IS NOT new.body OR old.id IS NOT new.id BEGIN
        DELETE FROM recipe_fts WHERE rowid = old.id;
      END;
      CREATE TEMP TRIGGER recipe_index_keyword_delete AFTER DELETE ON main.memory_keywords
      WHEN old.keyword = 'recipe' BEGIN
        DELETE FROM recipe_fts WHERE rowid = old.memory_id;
      END;
      CREATE TEMP TRIGGER recipe_index_keyword_update AFTER UPDATE OF keyword, memory_id ON main.memory_keywords
      WHEN old.keyword = 'recipe' AND (new.keyword IS NOT old.keyword OR new.memory_id IS NOT old.memory_id) BEGIN
        DELETE FROM recipe_fts WHERE rowid = old.memory_id;
      END;
    `);
    const source = db.prepare(`SELECT body FROM memories WHERE id = ?`);
    for (const [id, card] of currentCards()) {
      const { body } = source.get(id) as { body: string };
      replaceRecipeIndexEntry(db, id, card, body);
    }
  })();
}

/** Only call with a current, validated ready card, inside the transaction that saved/read it. */
export function replaceRecipeIndexEntry(db: DB, memoryId: number, card: SavedRecipeCard, body: string): void {
  const { searchText } = projectRecipeText(card, body);
  db.prepare(`INSERT OR REPLACE INTO temp.recipe_fts (rowid, search_text) VALUES (?, ?)`).run(memoryId, searchText);
}
