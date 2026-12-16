import type { SavedRecipeCard } from "../../shared/recipe.js";
import { projectRecipeText } from "../../shared/recipeRecall.js";
import { searchTerms } from "../../shared/text.js";
import type { DB } from "./db.js";

/**
 * Rebuildable, connection-local card facts. rowid is the memory ID, so a save replaces rather than appends.
 * The app owns one connection; initialization reads all current cards once, even with AI disabled. Callers of
 * MATCH join memories and apply their existing outdated/other visibility filters before limiting results.
 * Public search integration is opt-in through SearchIndex.
 *
 * TEMP triggers invalidate entries on the same connection, including direct SQL deletes and FK cascades.
 * They use no application functions and never enter the persistent schema. All FTS writes participate in the
 * source transaction/savepoint. Successful card writers repopulate only after the guarded job write succeeds.
 */
export function initializeRecipeIndex(db: DB, currentCards: () => Map<number, SavedRecipeCard>): void {
  db.transaction(() => {
    db.exec(`
      CREATE VIRTUAL TABLE temp.recipe_fts USING fts5(search_text, title_key UNINDEXED, tokenize='porter unicode61');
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
  db.prepare(`INSERT OR REPLACE INTO temp.recipe_fts (rowid, search_text, title_key) VALUES (?, ?, ?)`)
    .run(memoryId, searchText, searchTerms(card.title).join(" "));
}

export interface RecipeLexicalCandidate {
  id: number;
  created_at: number;
  /** Cleaned query terms matched by the card; bulk excerpt selection is deferred to the presentation caller. */
  cardTerms: string[];
  exactTitle: boolean;
}

/**
 * One lexical vote per distinct query term across both indexes. Copying source words into a generated card
 * (or repeating an ingredient) cannot add votes. Weight votes by inverse document frequency across the
 * eligible union, so rare source/card words survive the cap. Exact cleaned titles precede prefix matches.
 * All visibility constraints and relevance ranking precede the candidate cap.
 * Queries are already cleaned, bounded and escaped by SearchIndex; no card text or FTS markup leaves here.
 */
export function recipeLexicalCandidates(
  db: DB, terms: string[], queries: string[], eligible: ReadonlySet<number>, limit: number,
): RecipeLexicalCandidate[] {
  if (!terms.length || !eligible.size) return [];
  const branches = terms.flatMap((_, index) => [
    `SELECT rowid AS id, ${index} AS term, 0 AS card FROM memories_fts WHERE memories_fts MATCH ?`,
    `SELECT rowid AS id, ${index} AS term, 1 AS card FROM temp.recipe_fts WHERE recipe_fts MATCH ?`,
  ]);
  const rows = db.prepare(`WITH matches AS (${branches.join(" UNION ALL ")})
    SELECT m.id, m.created_at, term, max(card) AS card, coalesce(r.title_key = ?, 0) AS exact_title
    FROM matches JOIN memories m ON m.id = matches.id
    LEFT JOIN temp.recipe_fts r ON r.rowid = m.id
    WHERE m.id IN (SELECT value FROM json_each(?))
    GROUP BY m.id, term
    ORDER BY m.id, term`).all(...queries.flatMap((query) => [query, query]), terms.join(" "), JSON.stringify([...eligible])) as {
      id: number; created_at: number; term: number; card: number; exact_title: number;
    }[];
  const frequencies = terms.map(() => 0);
  for (const row of rows) frequencies[row.term]!++;
  const candidates = new Map<number, RecipeLexicalCandidate & { relevance: number }>();
  for (const row of rows) {
    const candidate = candidates.get(row.id) ?? {
      id: row.id, created_at: row.created_at, cardTerms: [], exactTitle: !!row.exact_title, relevance: 0,
    };
    candidate.relevance += Math.log1p(eligible.size / frequencies[row.term]!);
    if (row.card) candidate.cardTerms.push(terms[row.term]!);
    candidates.set(row.id, candidate);
  }
  return [...candidates.values()]
    .sort((a, b) => Number(b.exactTitle) - Number(a.exactTitle) || b.relevance - a.relevance
      || b.created_at - a.created_at || a.id - b.id)
    .slice(0, limit)
    .map(({ relevance: _relevance, ...candidate }) => candidate);
}
