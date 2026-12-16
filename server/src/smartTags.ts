import { createHash, randomUUID } from "node:crypto";
import {
  parseRecipeState,
  RECIPE_FAILURE_REASONS,
  RECIPE_KEYWORD_KEY,
  validateEditedRecipeCard,
  validateRecipeCard,
  type EditedRecipeCard,
  type RecipeCard,
  type RecipeFailureReason,
  type RecipeResponse,
  type RecipeState,
  type SavedRecipeCard,
} from "../../shared/recipe.js";
import type { DB } from "./db.js";
import { replaceRecipeIndexEntry } from "./recipeIndex.js";

/** The processors this app runs. Each is selected by exactly one normalized custom keyword. */
export const SMART_TAG_KINDS = ["recipe"] as const;
export type SmartTagKind = (typeof SMART_TAG_KINDS)[number];

/** The result format this app writes for a recipe card. Rows of any other version are never read as a card. */
export const RECIPE_FORMAT_VERSION = 1;

const FORMAT_VERSIONS: Record<SmartTagKind, number> = { recipe: RECIPE_FORMAT_VERSION };
const KEYWORDS: Record<SmartTagKind, string> = { recipe: RECIPE_KEYWORD_KEY };

/**
 * The processor a normalized custom keyword (a `keywordKey`) selects, or null. Only the exact key counts: `recipes`
 * or `family recipe` select nothing.
 */
export function smartTagKindForKeyword(key: string): SmartTagKind | null {
  return SMART_TAG_KINDS.find((kind) => KEYWORDS[kind] === key) ?? null;
}

/** Why a memory can't have work requested: it doesn't exist, is outdated, lacks the keyword, or has no saved text. */
export type SmartTagRejection = "missing" | "outdated" | "untagged" | "bodyless";

export type SmartTagRequestResult =
  /** A new attempt with a fresh request ID is now pending. */
  | { status: "requested"; requestId: string }
  /**
   * Nothing changed: the current attempt is pending or ready for this exact note, or failed for it and no retry was
   * asked for, or the row belongs to a format version this app doesn't know.
   */
  | { status: "unchanged" }
  | { status: "rejected"; reason: SmartTagRejection };

/** One pending request, as found by `pending`. It never carries the note itself. */
export interface SmartTagJob {
  memoryId: number;
  kind: SmartTagKind;
  requestId: string;
}

/** A pending request that is still current, with the saved note it reads. */
export interface SmartTagDispatch extends SmartTagJob {
  body: string;
}

/** What a finished recipe request found: a card, or a safe reason without one. */
export type RecipeOutcome = { status: "ready"; card: RecipeCard } | { status: "failed"; reason: RecipeFailureReason };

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

interface SourceRow {
  body: string;
  archived_at: number | null;
  tagged: number;
}

const idle = (): RecipeState => ({ status: "idle" });
const invalidReply = (): RecipeState => ({ status: "failed", reason: "invalid_reply" });

/** Identifies the saved note a request read. The note itself is never stored with the request. */
export function sourceDigest(body: string): string {
  return createHash("sha256").update(body, "utf8").digest("hex");
}

function assertKind(kind: string): asserts kind is SmartTagKind {
  if (!(SMART_TAG_KINDS as readonly string[]).includes(kind)) throw new TypeError(`Unknown Smart Tag kind: ${kind}`);
}

function ineligibility(
  source: SourceRow | undefined,
  options: { outdatedAllowed?: boolean } = {},
): SmartTagRejection | null {
  if (!source) return "missing";
  if (source.archived_at !== null && !options.outdatedAllowed) return "outdated";
  if (source.tagged !== 1) return "untagged";
  if (!source.body.trim()) return "bodyless";
  return null;
}

/**
 * Whether the row's memory (`source`) is still eligible and still has the note the row was requested for.
 * `outdatedAllowed` lets a memory marked outdated count, for reading a finished card only.
 */
function isCurrentFor(row: JobRow, source: SourceRow | undefined, options: { outdatedAllowed?: boolean } = {}): boolean {
  return ineligibility(source, options) === null && sourceDigest(source!.body) === row.source_digest;
}

function parseJson(text: string | null): unknown {
  if (text === null) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The state stored in a current, format version 1 recipe row. A stored card or reason that doesn't validate reads as
 * `failed` with `invalid_reply`, so it can be retried, and is never shown.
 */
function storedRecipeState(row: JobRow): RecipeState {
  switch (row.state) {
    case "pending":
      return { status: "pending" };
    case "ready": {
      const value = parseJson(row.result_json);
      const card = validateRecipeCard(value) ?? validateEditedRecipeCard(value);
      return card ? { status: "ready", card } : invalidReply();
    }
    case "failed":
      return parseRecipeState({ status: "failed", reason: row.failure_code }) ?? invalidReply();
    default:
      return invalidReply();
  }
}

// A replacement request and a manual correction both invalidate an open editor, even for an unchanged note.
function cardRevision(row: JobRow): string {
  return createHash("sha256").update(row.request_id).update("\0").update(row.result_json!).digest("hex");
}

/**
 * Durable Smart Tag work: one request and its result per memory and processor, in `smart_tag_jobs`. Every method is
 * synchronous on the app's connection, so it joins a transaction the caller already has open.
 *
 * A request is identified by a fresh opaque ID and the digest of the saved note it reads. Eligibility (the memory
 * exists, isn't outdated, carries the processor's keyword and has saved text) and that digest are checked again
 * before dispatch, at completion and when the state is read, so a late result never replaces newer work or shows on a
 * changed memory. A ready card stays readable after its memory is marked outdated. These writes touch only
 * `smart_tag_jobs` and its derived recipe index: never the memory, its timestamps, enrichment, keywords, receipts, photos, embeddings or the
 * keyword index.
 *
 * `MemoryStore` calls `request` from a new capture's own transaction when the server turned automatic requests on,
 * and `clear` / `cancelPending` from the transactions that change a memory's note, its keywords or its outdated state.
 */
export class SmartTagStore {
  constructor(
    readonly db: DB,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Asks for `kind` to read the memory's saved note. A request on a memory whose current attempt is pending or ready
   * for the same note is a no-op, as is one on a failed attempt unless `retry` is set; otherwise (no row, a changed
   * note, or an explicit retry of a failure) a new attempt with a fresh request ID replaces the row. A row of an
   * unknown format version is left untouched. Missing, outdated, untagged and bodyless memories are rejected.
   */
  request(memoryId: number, kind: SmartTagKind, options: { retry?: boolean } = {}): SmartTagRequestResult {
    assertKind(kind);
    return this.db.transaction((): SmartTagRequestResult => {
      const source = this.source(memoryId, kind);
      const rejection = ineligibility(source);
      if (rejection) return { status: "rejected", reason: rejection };
      const digest = sourceDigest(source!.body);
      const version = FORMAT_VERSIONS[kind];
      const row = this.row(memoryId, kind);
      if (row) {
        if (row.format_version > version) return { status: "unchanged" };
        if (row.format_version === version && row.source_digest === digest) {
          const current = storedRecipeState(row).status;
          if (current === "pending" || current === "ready" || !options.retry) return { status: "unchanged" };
        }
      }

      const requestId = randomUUID();
      const now = this.now();
      if (row) {
        this.db
          .prepare(
            `UPDATE smart_tag_jobs
             SET request_id = ?, source_digest = ?, format_version = ?, state = 'pending', result_json = NULL,
               failure_code = NULL, requested_at = ?, finished_at = NULL
             WHERE memory_id = ? AND kind = ? AND request_id = ?`,
          )
          .run(requestId, digest, version, now, memoryId, kind, row.request_id);
      } else {
        this.db
          .prepare(
            `INSERT INTO smart_tag_jobs (memory_id, kind, request_id, source_digest, format_version, state, requested_at)
             VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
          )
          .run(memoryId, kind, requestId, digest, version, now);
      }
      return { status: "requested", requestId };
    })();
  }

  /**
   * The memory's recipe card state. No row, a row of another format version, a row for an earlier version of the
   * note, or a memory that is no longer eligible all read as `idle`, except that a ready card stays readable on a
   * memory marked outdated (it still needs the keyword and the same note). Only `ready` has a card and only `failed`
   * has a reason; a stored card or reason that doesn't validate reads as `failed` with `invalid_reply`. Never writes.
   */
  recipeState(memoryId: number): RecipeState {
    return this.readRecipe(memoryId).state;
  }

  /** Read the card and its edit revision from the very same job. */
  readRecipe(memoryId: number): Pick<RecipeResponse, "state" | "revision"> {
    const row = this.row(memoryId, "recipe");
    if (!row || row.format_version !== RECIPE_FORMAT_VERSION) return { state: idle() };
    const state = storedRecipeState(row);
    if (!this.isCurrent(row, { outdatedAllowed: state.status === "ready" })) return { state: idle() };
    return state.status === "ready" ? { state, revision: cardRevision(row) } : { state };
  }

  /** Replace only a current, finished card. A retry after a lost response can safely repeat the same edit. */
  editRecipe(memoryId: number, expectedRevision: string, edit: EditedRecipeCard): boolean {
    const card = validateEditedRecipeCard(edit);
    if (!card) return false;
    const result = JSON.stringify(card);
    return this.db.transaction(() => {
      const row = this.row(memoryId, "recipe");
      if (!row || row.format_version !== RECIPE_FORMAT_VERSION || !this.isCurrent(row)) return false;
      if (storedRecipeState(row).status !== "ready") return false;
      if (row.result_json === result) return true;
      if (cardRevision(row) !== expectedRevision) return false;
      const saved = this.db.prepare(
        `UPDATE smart_tag_jobs SET result_json = ?
         WHERE memory_id = ? AND kind = 'recipe' AND state = 'ready' AND request_id = ? AND result_json = ?`,
      ).run(result, memoryId, row.request_id, row.result_json);
      if (saved.changes === 1) this.indexRecipe(memoryId);
      return saved.changes === 1;
    })();
  }

  /**
   * Every recipe card `recipeState` would show as `ready`, by memory ID, read in one query rather than one per
   * memory. Only ready rows of this app's format version count, and each passes the same checks as `recipeState`: the
   * memory still carries the Recipe keyword, has saved text and has the note the card was made from (a memory marked
   * outdated keeps its card), and the stored card validates. Pending, failed, stale, unknown-version and malformed rows
   * are left out. When IDs are supplied, only those memories are read (an empty list reads none). Run it in the
   * transaction that reads the memories for a consistent snapshot. Never writes.
   */
  readyRecipeCards(memoryIds?: readonly number[]): Map<number, SavedRecipeCard> {
    if (memoryIds?.length === 0) return new Map();
    const rows = this.db
      .prepare(
        `SELECT j.*, m.body, m.archived_at,
           EXISTS (SELECT 1 FROM memory_keywords k WHERE k.memory_id = m.id AND k.keyword = ?) AS tagged
         FROM smart_tag_jobs j JOIN memories m ON m.id = j.memory_id
         WHERE j.kind = 'recipe' AND j.format_version = ? AND j.state = 'ready'
         ${memoryIds === undefined ? "" : "AND j.memory_id IN (SELECT value FROM json_each(?))"}
         ORDER BY j.memory_id`,
      )
      .all(KEYWORDS.recipe, RECIPE_FORMAT_VERSION,
        ...(memoryIds === undefined ? [] : [JSON.stringify(memoryIds)])) as (JobRow & SourceRow)[];
    const cards = new Map<number, SavedRecipeCard>();
    for (const row of rows) {
      if (!isCurrentFor(row, row, { outdatedAllowed: true })) continue;
      const state = storedRecipeState(row);
      if (state.status === "ready") cards.set(row.memory_id, state.card);
    }
    return cards;
  }

  /**
   * Pending requests of this app's format version, oldest first, after a restart included. Reads no note text; each
   * job must pass `dispatch` before it is sent.
   */
  pending(kind: SmartTagKind, limit = 100): SmartTagJob[] {
    assertKind(kind);
    const rows = this.db
      .prepare(
        `SELECT memory_id, request_id FROM smart_tag_jobs
         WHERE state = 'pending' AND kind = ? AND format_version = ?
         ORDER BY requested_at, memory_id LIMIT ?`,
      )
      .all(kind, FORMAT_VERSIONS[kind], limit) as { memory_id: number; request_id: string }[];
    return rows.map((row) => ({ memoryId: row.memory_id, kind, requestId: row.request_id }));
  }

  /**
   * The saved note to send for a pending request, or null when it shouldn't be sent: the request was finished,
   * replaced or removed, or the memory is no longer eligible or its note changed. A request found stale is removed
   * (only that exact request), so it isn't found again.
   */
  dispatch(job: SmartTagJob): SmartTagDispatch | null {
    assertKind(job.kind);
    return this.db.transaction((): SmartTagDispatch | null => {
      const row = this.pendingRow(job);
      if (!row) return null;
      const source = this.source(job.memoryId, job.kind);
      if (ineligibility(source) !== null || sourceDigest(source!.body) !== row.source_digest) {
        this.dropPending(job);
        return null;
      }
      return { memoryId: job.memoryId, kind: job.kind, requestId: job.requestId, body: source!.body };
    })();
  }

  /**
   * Saves the outcome of one recipe request, only over the pending row that still carries its request ID, for the
   * same note, while the memory is still eligible: a conditional update, never an insert. Returns whether it was
   * saved. A stale result (removed or replaced request, retried attempt, deleted or reused memory ID, changed note,
   * memory no longer eligible) saves nothing; a still-pending stale request is removed. A card that doesn't validate
   * is saved as `failed` with `invalid_reply`. Throws a TypeError, saving nothing, for a reason outside the contract.
   */
  finish(job: SmartTagJob, outcome: RecipeOutcome): boolean {
    assertKind(job.kind);
    let result: string | null = null;
    let failure: RecipeFailureReason | null = null;
    if (outcome.status === "ready") {
      const card = validateRecipeCard(outcome.card);
      if (card) result = JSON.stringify(card);
      else failure = "invalid_reply";
    } else if (outcome.status === "failed" && (RECIPE_FAILURE_REASONS as readonly unknown[]).includes(outcome.reason)) {
      failure = outcome.reason;
    } else {
      throw new TypeError("A recipe request finishes with a card or a known failure reason.");
    }

    return this.db.transaction((): boolean => {
      const row = this.pendingRow(job);
      if (!row) return false;
      if (!this.isCurrent(row)) {
        this.dropPending(job);
        return false;
      }
      const saved = this.db
        .prepare(
          `UPDATE smart_tag_jobs SET state = ?, result_json = ?, failure_code = ?, finished_at = ?
           WHERE memory_id = ? AND kind = ? AND request_id = ? AND state = 'pending' AND format_version = ?
             AND source_digest = ?`,
        )
        .run(
          result !== null ? "ready" : "failed",
          result,
          failure,
          this.now(),
          job.memoryId,
          job.kind,
          job.requestId,
          FORMAT_VERSIONS[job.kind],
          row.source_digest,
        );
      if (saved.changes === 1 && result !== null) this.indexRecipe(job.memoryId);
      return saved.changes === 1;
    })();
  }

  /**
   * Removes a memory's work for `kind`, or for every kind this app runs: its request and any result, so a late result
   * for it is never saved. Only rows of this app's format version are removed; rows of an unknown future version (or
   * of a kind this app doesn't run) are left untouched. Runs inside the caller's transaction when there is one, and
   * commits or rolls back with it. Returns how many rows were removed. Deleting the memory removes all of its rows.
   */
  clear(memoryId: number, kind?: SmartTagKind): number {
    if (kind !== undefined) assertKind(kind);
    const kinds: readonly SmartTagKind[] = kind === undefined ? SMART_TAG_KINDS : [kind];
    const remove = this.db.prepare(`DELETE FROM smart_tag_jobs WHERE memory_id = ? AND kind = ? AND format_version = ?`);
    return this.db.transaction((): number => {
      let removed = 0;
      for (const each of kinds) removed += remove.run(memoryId, each, FORMAT_VERSIONS[each]).changes;
      return removed;
    })();
  }

  /**
   * Cancels a memory's unfinished work for every kind this app runs, so it is never sent and a late result for it is
   * never saved. Finished rows (a ready card or a failure) and rows of an unknown format version are kept. Runs inside
   * the caller's transaction when there is one. Returns how many requests were cancelled.
   */
  cancelPending(memoryId: number): number {
    const remove = this.db.prepare(
      `DELETE FROM smart_tag_jobs WHERE memory_id = ? AND kind = ? AND format_version = ? AND state = 'pending'`,
    );
    return this.db.transaction((): number => {
      let removed = 0;
      for (const kind of SMART_TAG_KINDS) removed += remove.run(memoryId, kind, FORMAT_VERSIONS[kind]).changes;
      return removed;
    })();
  }

  /** Shares the read path's version, digest, eligibility and validation checks; never scans other cards. */
  private indexRecipe(memoryId: number): void {
    const state = this.recipeState(memoryId);
    if (state.status === "ready") {
      replaceRecipeIndexEntry(this.db, memoryId, state.card, this.source(memoryId, "recipe")!.body);
    }
  }

  private row(memoryId: number, kind: SmartTagKind): JobRow | undefined {
    return this.db.prepare(`SELECT * FROM smart_tag_jobs WHERE memory_id = ? AND kind = ?`).get(memoryId, kind) as
      | JobRow
      | undefined;
  }

  private pendingRow(job: SmartTagJob): JobRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM smart_tag_jobs
         WHERE memory_id = ? AND kind = ? AND request_id = ? AND state = 'pending' AND format_version = ?`,
      )
      .get(job.memoryId, job.kind, job.requestId, FORMAT_VERSIONS[job.kind]) as JobRow | undefined;
  }

  /** Removes one stale pending request of this app's format version; any other row is left as it is. */
  private dropPending(job: SmartTagJob): void {
    this.db
      .prepare(
        `DELETE FROM smart_tag_jobs
         WHERE memory_id = ? AND kind = ? AND request_id = ? AND state = 'pending' AND format_version = ?`,
      )
      .run(job.memoryId, job.kind, job.requestId, FORMAT_VERSIONS[job.kind]);
  }

  /** The memory's saved note and what decides its eligibility for `kind`. */
  private source(memoryId: number, kind: SmartTagKind): SourceRow | undefined {
    return this.db
      .prepare(
        `SELECT m.body, m.archived_at,
           EXISTS (SELECT 1 FROM memory_keywords k WHERE k.memory_id = m.id AND k.keyword = ?) AS tagged
         FROM memories m WHERE m.id = ?`,
      )
      .get(KEYWORDS[kind], memoryId) as SourceRow | undefined;
  }

  /**
   * Whether the row's memory is still eligible and still has the note the row was requested for. `outdatedAllowed`
   * lets a memory marked outdated count, for reading a finished card only.
   */
  private isCurrent(row: JobRow, options: { outdatedAllowed?: boolean } = {}): boolean {
    const kind = row.kind as SmartTagKind;
    return isCurrentFor(row, this.source(row.memory_id, kind), options);
  }
}
