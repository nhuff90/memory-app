import type { Category, KeywordRenameResult, KeywordUsage, Memory, Photo, ReconcileResponse } from "../../shared/types.js";
import { keywordKey, keywordsError, normalizeKeywords } from "../../shared/keywords.js";
import { hasRecipeKeyword } from "../../shared/recipe.js";
import { isCategory } from "../../shared/types.js";
import type { DB } from "./db.js";
import { badRequest, notFound, tooLarge } from "./errors.js";
import {
  isJpeg,
  MAX_PHOTO_BYTES,
  MAX_PHOTOS_PER_REQUEST,
  MAX_THUMB_BYTES,
  type PhotoStore,
  type StoredPhotoFiles,
} from "./photos.js";
import { smartTagKindForKeyword, SmartTagStore } from "./smartTags.js";

export const MAX_BODY_LENGTH = 10_000;
const EARLIEST_CREATED_AT = Date.UTC(2000, 0, 1);
const CLOCK_SKEW_MS = 10 * 60 * 1000;

export interface PhotoUpload {
  full: Uint8Array;
  thumb: Uint8Array;
}

export interface CreateMemoryInput {
  body: string;
  clientId?: string | null;
  createdAt?: number | null;
  photos?: PhotoUpload[];
  /** Saved in the same transaction as the body and photos. Older clients omit it: no keywords. */
  customKeywords?: string[];
}

/** How the server handles a capture. Never read from the client's payload. */
export interface CreateMemoryOptions {
  /**
   * Off by default. When on, a new memory with saved text and the Recipe custom keyword gets one pending recipe
   * request, committed in the same transaction as the memory, its keywords and its receipt. A retried `clientId`
   * never gets one.
   */
  requestRecipe?: boolean;
}

export interface UpdateMemoryInput {
  body?: string;
  pinned?: boolean;
  customKeywords?: string[];
  archived?: boolean;
  /** A category picked by hand, which auto-tagging then leaves alone. */
  category?: Category;
}

export interface Enrichment {
  category: Category;
  tags: string[];
}

export interface ListOptions {
  pinned?: boolean;
  cursor?: string | null;
  limit?: number;
  category?: Category | null;
  includeArchived?: boolean;
  withPhotosOnly?: boolean;
  /** Exact whole custom keyword, matched by normalized identity. */
  keyword?: string | null;
}

/** SQL fragment matching memories (aliased `alias`) carrying the normalized keyword bound to the placeholder. */
export function keywordClause(alias: string): string {
  return `EXISTS (SELECT 1 FROM memory_keywords k WHERE k.memory_id = ${alias}.id AND k.keyword = ?)`;
}

function parseKeywords(values: readonly string[]): string[] {
  try {
    return normalizeKeywords(values);
  } catch (error) {
    throw badRequest((error as Error).message);
  }
}

export type MemoryChange =
  | { kind: "created"; id: number; photoIds: number[] }
  | { kind: "updated"; id: number; bodyChanged: boolean }
  | { kind: "photos-added"; id: number; photoIds: number[] }
  | { kind: "photo-removed"; id: number; photoId: number; captionsChanged: boolean }
  | { kind: "captioned"; id: number }
  | { kind: "deleted"; id: number };

export type ChangeListener = (change: MemoryChange) => void | Promise<void>;

export interface MemoryRow {
  pinned: number;
  custom_keywords: string;
  id: number;
  client_id: string | null;
  body: string;
  category: string | null;
  tags: string | null;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
  enriched_at: number | null;
  category_set_by_user: number;
  /** Every photo caption, joined with "; ". */
  captions: string | null;
  /** Every photo's text in photo id order, joined with a blank line; NULL when no photo has text. Keyword index only. */
  photo_text: string | null;
}

interface PhotoRow {
  id: number;
  memory_id: number;
  file: string;
  thumb: string;
  created_at: number;
  caption: string | null;
  captioned_at: number | null;
  /** The text read from the photo, line breaks kept; NULL when none was read. */
  extracted_text: string | null;
  /** When a text reading finished, even one that found no text; NULL when never read. */
  text_read_at: number | null;
}

export function normalizeBody(body: string): string {
  return body.replace(/\r\n?/g, "\n").trim();
}

export function parseTags(tags: string | null): string[] {
  if (!tags) return [];
  return tags
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function clampCreatedAt(createdAt: number | null | undefined, now: number): number {
  if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return now;
  if (createdAt < EARLIEST_CREATED_AT || createdAt > now + CLOCK_SKEW_MS) return now;
  return Math.round(createdAt);
}

function validatePhotos(photos: PhotoUpload[]): void {
  if (photos.length > MAX_PHOTOS_PER_REQUEST) {
    throw badRequest(`Add up to ${MAX_PHOTOS_PER_REQUEST} photos at a time.`);
  }
  for (const photo of photos) {
    if (!isJpeg(photo.full) || !isJpeg(photo.thumb)) throw badRequest("Photos must be JPEG images.");
    if (photo.full.byteLength > MAX_PHOTO_BYTES || photo.thumb.byteLength > MAX_THUMB_BYTES) {
      throw tooLarge("That photo is too large.");
    }
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === "SQLITE_CONSTRAINT_UNIQUE"
  );
}

function parseCursor(cursor: string): [number, number] {
  const match = /^(\d+)_(\d+)$/.exec(cursor);
  if (!match) throw badRequest("That page link is invalid.");
  return [Number(match[1]), Number(match[2])];
}

/** Owns memory rows and their photo files. Listeners run after every change (search indexing, AI tagging). */
export class MemoryStore {
  private readonly listeners: ChangeListener[] = [];
  /**
   * Smart Tag requests and results. A new capture may queue one; edits only ever clear or cancel them, in the same
   * transaction as the edit, and never start or restart work.
   */
  readonly smartTags: SmartTagStore;

  constructor(
    readonly db: DB,
    readonly photos: PhotoStore,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string, error?: unknown) => void = console.error,
  ) {
    this.smartTags = new SmartTagStore(db, now);
  }

  onChange(listener: ChangeListener): void {
    this.listeners.push(listener);
  }

  /**
   * Saves a new capture. `options` come from the server, never from the client's payload. A retry of a `clientId`
   * that already arrived returns that memory as it is: nothing is created, replaced or requested.
   */
  async create(
    input: CreateMemoryInput,
    options: CreateMemoryOptions = {},
  ): Promise<{ memory: Memory; created: boolean }> {
    const body = normalizeBody(input.body);
    const uploads = input.photos ?? [];
    if (body.length > MAX_BODY_LENGTH) throw badRequest(`Keep memories under ${MAX_BODY_LENGTH} characters.`);
    if (!body && uploads.length === 0) throw badRequest("Type something or add a photo first.");
    validatePhotos(uploads);
    // Validated before anything is stored: an invalid keyword list saves nothing at all.
    const keywords = parseKeywords(input.customKeywords ?? []);

    const clientId = input.clientId ?? null;
    if (clientId) {
      // A retry of a capture that already arrived: return it unchanged, never a second copy or a second count.
      const existing = this.findByClientId(clientId);
      if (existing) return { memory: existing, created: false };
    }

    const now = this.now();
    const createdAt = clampCreatedAt(input.createdAt, now);
    const stored: StoredPhotoFiles[] = [];
    let inserted: { id: number; photoIds: number[] };
    try {
      for (const upload of uploads) stored.push(await this.photos.save(upload.full, upload.thumb));
      inserted = this.db.transaction(() => {
        const result = this.db
          .prepare(
            `INSERT INTO memories (client_id, body, custom_keywords, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(clientId, body, keywords.join(", "), createdAt, now);
        const id = Number(result.lastInsertRowid);
        this.syncKeywordRows(id, keywords, now);
        if (clientId) {
          this.db
            .prepare(`INSERT INTO capture_receipts (client_id, memory_id, custom_keywords, received_at) VALUES (?, ?, ?, ?)`)
            .run(clientId, id, JSON.stringify(keywords), now);
        }
        const photoIds = this.insertPhotoRows(id, stored, now);
        // Only saved text the user tagged Recipe qualifies: a photo by itself, a caption, an automatic tag or the word
        // in the note never does. Committed or rolled back together with everything above.
        if (options.requestRecipe && body && hasRecipeKeyword(keywords)) this.smartTags.request(id, "recipe");
        return { id, photoIds };
      })();
    } catch (error) {
      await this.photos.remove(stored.flatMap((files) => [files.file, files.thumb]));
      if (clientId && isUniqueViolation(error)) {
        const existing = this.findByClientId(clientId);
        if (existing) return { memory: existing, created: false };
      }
      throw error;
    }

    await this.emit({ kind: "created", id: inserted.id, photoIds: inserted.photoIds });
    return { memory: this.require(inserted.id), created: true };
  }

  get(id: number): Memory | null {
    const row = this.getRow(id);
    return row ? this.hydrate([row])[0]! : null;
  }

  require(id: number): Memory {
    const memory = this.get(id);
    if (!memory) throw notFound();
    return memory;
  }

  getRow(id: number): MemoryRow | null {
    return (this.db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id) as MemoryRow | undefined) ?? null;
  }

  /** Returns memories in the order of `ids`, skipping any that no longer exist. */
  getMany(ids: number[]): Memory[] {
    if (ids.length === 0) return [];
    const rows = this.db
      .prepare(`SELECT * FROM memories WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as MemoryRow[];
    const byId = new Map(this.hydrate(rows).map((memory) => [memory.id, memory]));
    return ids.map((id) => byId.get(id)).filter((memory): memory is Memory => memory !== undefined);
  }

  list(options: ListOptions = {}): { memories: Memory[]; nextCursor: string | null } {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 30), 1), 200);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (!options.includeArchived) where.push("archived_at IS NULL");
    if (options.pinned) where.push("pinned = 1");
    if (options.category) {
      where.push("category = ?");
      params.push(options.category);
    }
    if (options.withPhotosOnly) where.push("EXISTS (SELECT 1 FROM photos p WHERE p.memory_id = memories.id)");
    const key = options.keyword ? keywordKey(options.keyword) : "";
    if (key) {
      where.push(keywordClause("memories"));
      params.push(key);
    }
    if (options.cursor) {
      const [createdAt, id] = parseCursor(options.cursor);
      where.push("(created_at < ? OR (created_at = ? AND id < ?))");
      params.push(createdAt, createdAt, id);
    }
    const sql = `SELECT * FROM memories ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY created_at DESC, id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit + 1) as MemoryRow[];
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      memories: this.hydrate(page),
      nextCursor: rows.length > limit && last ? `${last.created_at}_${last.id}` : null,
    };
  }

  async update(id: number, input: UpdateMemoryInput): Promise<Memory> {
    const current = this.getRow(id);
    if (!current) throw notFound();
    const sets: string[] = [];
    const params: (string | number | null)[] = [];
    let bodyChanged = false;
    let keywords: string[] | null = null;

    if (input.customKeywords !== undefined) {
      keywords = parseKeywords(input.customKeywords);
      const stored = keywords.join(", ");
      if (stored !== current.custom_keywords) {
        sets.push("custom_keywords = ?");
        params.push(stored);
      } else {
        keywords = null;
      }
    }
    if (input.pinned !== undefined && Number(input.pinned) !== current.pinned) {
      sets.push("pinned = ?");
      params.push(Number(input.pinned));
    }

    if (input.body !== undefined) {
      const body = normalizeBody(input.body);
      if (body.length > MAX_BODY_LENGTH) throw badRequest(`Keep memories under ${MAX_BODY_LENGTH} characters.`);
      if (!body && this.photoCount(id) === 0) throw badRequest("A memory needs some text or a photo.");
      if (body !== current.body) {
        // New text needs new tags.
        sets.push("body = ?", "enriched_at = NULL");
        params.push(body);
        bodyChanged = true;
      }
    }
    if (input.archived !== undefined) {
      sets.push("archived_at = ?");
      params.push(input.archived ? (current.archived_at ?? this.now()) : null);
    }
    if (input.category !== undefined && (input.category !== current.category || current.category_set_by_user !== 1)) {
      sets.push("category = ?", "category_set_by_user = 1");
      params.push(input.category);
    }
    if (sets.length === 0) return this.require(id);

    const now = this.now();
    sets.push("updated_at = ?");
    params.push(now);
    this.db.transaction(() => {
      this.db.prepare(`UPDATE memories SET ${sets.join(", ")} WHERE id = ?`).run(...params, id);
      // Losing a processor's keyword clears its work here. Nothing in an update ever starts or restarts work.
      if (keywords) this.syncKeywordRows(id, keywords, now);
      // Every processor reads the note: new text drops each request and result made from the old text.
      if (bodyChanged) this.smartTags.clear(id);
      // An outdated memory gets no new results; a finished card stays readable.
      if (input.archived === true) this.smartTags.cancelPending(id);
    })();
    await this.emit({ kind: "updated", id, bodyChanged });
    return this.require(id);
  }

  /**
   * Reconciles a capture held on a device by its original clientId.
   * - No recall with that clientId: `missing` (the device may upload it).
   * - A recall this server saved with its keywords (receipt): `already-saved`; differences are later edits.
   * - A recall an older server created without the keywords (no receipt): nobody recorded what happened to its
   *   keywords since, so a held keyword that is absent now may have been removed on purpose. The missing keywords
   *   are only added when the recall is provably untouched since that capture (`expectedUpdatedAt` equals the
   *   `updatedAt` the device received in the create's 201 response, and it still has no keywords; a retry's 200
   *   response is never such proof), or when the user explicitly chose `add` after seeing the
   *   current keywords (`expectedUpdatedAt` from that `conflict` answer, so a newer edit is never overwritten).
   *   Otherwise nothing changes and the answer is `conflict`, with the current recall and the missing keywords.
   *   `keep` records the user's choice to keep the recall as it is.
   */
  async reconcile(
    clientId: string,
    customKeywords: string[],
    options: { expectedUpdatedAt?: number | null; resolution?: "add" | "keep" | null } = {},
  ): Promise<ReconcileResponse> {
    const held = parseKeywords(customKeywords);
    const row = this.db.prepare(`SELECT * FROM memories WHERE client_id = ?`).get(clientId) as MemoryRow | undefined;
    if (!row) return { status: "missing", memory: null };
    const receipt = this.db.prepare(`SELECT 1 FROM capture_receipts WHERE client_id = ?`).get(clientId);
    if (receipt) return { status: "already-saved", memory: this.require(row.id) };

    const current = parseTags(row.custom_keywords);
    const currentKeys = new Set(current.map(keywordKey));
    const missing = held.filter((keyword) => !currentKeys.has(keywordKey(keyword)));
    const writeReceipt = () =>
      this.db
        .prepare(`INSERT INTO capture_receipts (client_id, memory_id, custom_keywords, received_at) VALUES (?, ?, ?, ?)`)
        .run(clientId, row.id, JSON.stringify(held), this.now());
    if (missing.length === 0 || options.resolution === "keep") {
      writeReceipt();
      return { status: missing.length === 0 ? "reconciled" : "kept", memory: this.require(row.id) };
    }
    const sameVersion = typeof options.expectedUpdatedAt === "number" && options.expectedUpdatedAt === row.updated_at;
    // Without an explicit "add", the recall must also still look exactly as the older server created it: that server
    // never stored keywords, so any keyword now present proves later keyword edits (and a removal may be among them).
    const untouched = sameVersion && (options.resolution === "add" || current.length === 0);
    if (!untouched) return { status: "conflict", memory: this.require(row.id), missingKeywords: missing };

    let merged: string[];
    try {
      merged = normalizeKeywords([...current, ...held]);
    } catch (error) {
      throw badRequest(
        `This memory already has ${current.length} keyword${current.length === 1 ? "" : "s"}. ${(error as Error).message} Remove some, then try again.`,
      );
    }
    const now = this.now();
    this.db.transaction(() => {
      // Guarded by updated_at too, so an edit landing between the check and this write is never overwritten.
      const result = this.db
        .prepare(`UPDATE memories SET custom_keywords = ?, updated_at = ? WHERE id = ? AND updated_at = ?`)
        .run(merged.join(", "), now, row.id, row.updated_at);
      if (result.changes === 0) throw badRequest("This memory just changed. Try recovering again.");
      this.syncKeywordRows(row.id, merged, now);
      writeReceipt();
    })();
    await this.emit({ kind: "updated", id: row.id, bodyChanged: false });
    return { status: "reconciled", memory: this.require(row.id) };
  }

  /**
   * Every custom keyword with its active usage count (once per recall, outdated recalls excluded) and last genuine
   * assignment time. Keywords found only on outdated recalls are listed with a count of 0, for typed matches only.
   */
  keywordVocabulary(): KeywordUsage[] {
    const rows = this.db
      .prepare(
        `SELECT k.keyword AS key, k.label, k.assigned_at, m.archived_at
         FROM memory_keywords k JOIN memories m ON m.id = k.memory_id`,
      )
      .all() as { key: string; label: string; assigned_at: number | null; archived_at: number | null }[];
    const byKey = new Map<string, { count: number; last: number | null; labels: Map<string, number>; anyLabel: string }>();
    for (const row of rows) {
      const entry = byKey.get(row.key) ?? { count: 0, last: null, labels: new Map(), anyLabel: row.label };
      if (row.archived_at === null) {
        entry.count++;
        if (row.assigned_at !== null) entry.last = Math.max(entry.last ?? 0, row.assigned_at);
        entry.labels.set(row.label, (entry.labels.get(row.label) ?? 0) + 1);
      }
      if (row.label < entry.anyLabel) entry.anyLabel = row.label;
      byKey.set(row.key, entry);
    }
    return [...byKey.entries()]
      .map(([key, entry]) => {
        // The most used spelling among active recalls; alphabetical on ties so it never flickers.
        const labels = [...entry.labels.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        return { keyword: labels[0]?.[0] ?? entry.anyLabel, key, count: entry.count, lastAssignedAt: entry.last };
      })
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  /**
   * Renames one custom keyword on every recall that carries it, outdated ones included, in one transaction. Renaming
   * to a keyword that already exists merges the two; a recall that had both keeps the target at its own position.
   * `to` becomes the display spelling on every recall carrying the resulting keyword. Assignment times are kept (a
   * rename is not a new assignment): where a recall had both, the later non-null time wins. Only recalls whose saved
   * keyword list text changes get a new `updated_at` and a change event; nothing is enriched or re-embedded. A recall
   * that loses a Smart Tag processor's keyword loses that processor's request and result in the same transaction;
   * nothing is ever requested.
   */
  async renameKeyword(from: string, to: string): Promise<KeywordRenameResult> {
    const fromKey = keywordKey(from);
    const label = to.trim();
    if (!label) throw badRequest("Type the new keyword.");
    if (label.includes(",")) throw badRequest("A keyword can't contain a comma.");
    const invalid = keywordsError([label]);
    if (invalid) throw badRequest(invalid);
    const toKey = keywordKey(label);

    const now = this.now();
    const result = this.db.transaction(() => {
      const assignments = this.db
        .prepare(
          `SELECT memory_id, keyword, assigned_at FROM memory_keywords WHERE keyword IN (?, ?) ORDER BY memory_id`,
        )
        .all(fromKey, toKey) as { memory_id: number; keyword: string; assigned_at: number | null }[];
      const byMemory = new Map<number, { from?: number | null; to?: number | null }>();
      for (const row of assignments) {
        const entry = byMemory.get(row.memory_id) ?? {};
        if (row.keyword === fromKey) entry.from = row.assigned_at;
        if (row.keyword === toKey) entry.to = row.assigned_at;
        byMemory.set(row.memory_id, entry);
      }
      if (!fromKey || ![...byMemory.values()].some((entry) => entry.from !== undefined)) {
        throw notFound("No memory has that keyword.");
      }
      const merging = toKey !== fromKey && [...byMemory.values()].some((entry) => entry.to !== undefined);

      const selectRow = this.db.prepare(`SELECT custom_keywords FROM memories WHERE id = ?`);
      const saveList = this.db.prepare(`UPDATE memories SET custom_keywords = ?, updated_at = ? WHERE id = ?`);
      const relabel = this.db.prepare(
        `UPDATE memory_keywords SET label = ? WHERE memory_id = ? AND keyword = ? AND label IS NOT ?`,
      );
      const rekey = this.db.prepare(
        `UPDATE memory_keywords SET keyword = ?, label = ? WHERE memory_id = ? AND keyword = ?`,
      );
      const combine = this.db.prepare(
        `UPDATE memory_keywords SET label = ?, assigned_at = ? WHERE memory_id = ? AND keyword = ?`,
      );
      const remove = this.db.prepare(`DELETE FROM memory_keywords WHERE memory_id = ? AND keyword = ?`);
      // Renamed or merged away, the old keyword's processor loses its keyword on every recall that had it. A respelling
      // keeps the key, and renaming or merging into a processor's keyword never requests anything.
      const lostKind = toKey !== fromKey ? smartTagKindForKeyword(fromKey) : null;

      const changed: number[] = [];
      let relabeled = 0;
      for (const [memoryId, entry] of byMemory) {
        const row = selectRow.get(memoryId) as { custom_keywords: string } | undefined;
        if (!row) continue;
        const hasTarget = toKey !== fromKey && entry.to !== undefined;
        const next: string[] = [];
        for (const keyword of parseTags(row.custom_keywords)) {
          const key = keywordKey(keyword);
          if (key === fromKey && hasTarget) continue; // merged into the target, which keeps its own position
          next.push(key === fromKey || key === toKey ? label : keyword);
        }
        const text = next.join(", ");
        if (text !== row.custom_keywords) {
          saveList.run(text, now, memoryId);
          changed.push(memoryId);
        }

        if (toKey === fromKey || entry.from === undefined) {
          relabeled += relabel.run(label, memoryId, toKey, label).changes;
        } else if (hasTarget) {
          const times = [entry.from, entry.to].filter((time): time is number => time !== null && time !== undefined);
          combine.run(label, times.length > 0 ? Math.max(...times) : null, memoryId, toKey);
          remove.run(memoryId, fromKey);
          relabeled++;
        } else {
          rekey.run(toKey, label, memoryId, fromKey);
          relabeled++;
        }
        if (lostKind && entry.from !== undefined) this.smartTags.clear(memoryId, lostKind);
      }

      const status: KeywordRenameResult["status"] =
        toKey !== fromKey ? (merging ? "merged" : "renamed") : changed.length > 0 || relabeled > 0 ? "respelled" : "unchanged";
      return { status, changed };
    })();

    for (const id of result.changed) await this.emit({ kind: "updated", id, bodyChanged: false });
    return { status: result.status, keyword: label, key: toKey, affected: result.changed.length };
  }

  /** Memories still waiting for auto-tagging, newest first. */
  unenriched(limit = 1000): number[] {
    const rows = this.db
      .prepare(`SELECT id FROM memories WHERE enriched_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(limit) as { id: number }[];
    return rows.map((row) => row.id);
  }

  /**
   * Saves auto-tags, unless the text or photo captions changed since they were read (the change queues a fresh
   * run). A category picked by hand is kept. Returns whether anything was saved.
   */
  applyEnrichment(id: number, seen: { body: string; captions: string | null }, enrichment: Enrichment): boolean {
    const result = this.db
      .prepare(
        `UPDATE memories
         SET tags = ?, category = CASE WHEN category_set_by_user = 1 THEN category ELSE ? END, enriched_at = ?
         WHERE id = ? AND body = ? AND captions IS ?`,
      )
      .run(
        enrichment.tags.length > 0 ? enrichment.tags.join(", ") : null,
        enrichment.category,
        this.now(),
        id,
        seen.body,
        seen.captions,
      );
    return result.changes > 0;
  }

  /** Memories with photos that haven't been described yet, newest first. */
  uncaptioned(limit = 1000): number[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM memories m
         WHERE EXISTS (SELECT 1 FROM photos p WHERE p.memory_id = m.id AND p.captioned_at IS NULL)
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as { id: number }[];
    return rows.map((row) => row.id);
  }

  uncaptionedPhotos(memoryId: number): number[] {
    const rows = this.db
      .prepare(`SELECT id FROM photos WHERE memory_id = ? AND captioned_at IS NULL ORDER BY id`)
      .all(memoryId) as { id: number }[];
    return rows.map((row) => row.id);
  }

  /**
   * Memories, outdated ones included, with a photo that was described before photo text existed and whose text has
   * never been read, newest first.
   */
  photosWithoutText(limit = 1000): number[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM memories m
         WHERE EXISTS (
           SELECT 1 FROM photos p WHERE p.memory_id = m.id AND p.captioned_at IS NOT NULL AND p.text_read_at IS NULL
         )
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(limit) as { id: number }[];
    return rows.map((row) => row.id);
  }

  /** This memory's described photos whose text has never been read, in id order. */
  photosWithoutTextIn(memoryId: number): number[] {
    const rows = this.db
      .prepare(
        `SELECT id FROM photos WHERE memory_id = ? AND captioned_at IS NOT NULL AND text_read_at IS NULL ORDER BY id`,
      )
      .all(memoryId) as { id: number }[];
    return rows.map((row) => row.id);
  }

  /** How many described photos, across every memory, still have text that has never been read. */
  countPhotosWithoutText(): number {
    const row = this.db
      .prepare(`SELECT count(*) AS n FROM photos WHERE captioned_at IS NOT NULL AND text_read_at IS NULL`)
      .get() as { n: number };
    return row.n;
  }

  /**
   * Saves the text read from an already described photo, or null when there was none or it couldn't be read, and
   * marks the reading done so the photo isn't sent again. Only the text changes: the caption, the memory's captions,
   * tags, `enriched_at` and `updated_at` stay as they are, and no change is emitted, so nothing is re-tagged or
   * re-embedded. Does nothing when the photo no longer exists.
   */
  savePhotoText(photoId: number, text: string | null): void {
    const photo = this.db.prepare(`SELECT memory_id FROM photos WHERE id = ?`).get(photoId) as
      | Pick<PhotoRow, "memory_id">
      | undefined;
    if (!photo) return;
    this.db.transaction(() => {
      this.db
        .prepare(`UPDATE photos SET extracted_text = ?, text_read_at = ? WHERE id = ?`)
        .run(text, this.now(), photoId);
      this.refreshPhotoText(photo.memory_id);
    })();
  }

  /**
   * Records what Claude saw in a photo, or null when it couldn't say, so the photo isn't sent again.
   * A new caption makes the memory findable by it and queues fresh tags.
   *
   * `text` is the text read from the photo. Omitted (`undefined`), the photo's text is left as it is. A string or null
   * is saved in the same transaction and marks the reading done (`text_read_at`), even when there was no text. Text
   * only feeds the keyword index: a change to it alone never resets tags, never re-embeds and emits no change.
   */
  async saveCaption(photoId: number, caption: string | null, text?: string | null): Promise<void> {
    const photo = this.db.prepare(`SELECT memory_id FROM photos WHERE id = ?`).get(photoId) as
      | Pick<PhotoRow, "memory_id">
      | undefined;
    if (!photo) return;
    const changed = this.db.transaction(() => {
      const now = this.now();
      this.db.prepare(`UPDATE photos SET caption = ?, captioned_at = ? WHERE id = ?`).run(caption, now, photoId);
      if (text !== undefined) {
        this.db.prepare(`UPDATE photos SET extracted_text = ?, text_read_at = ? WHERE id = ?`).run(text, now, photoId);
        this.refreshPhotoText(photo.memory_id);
      }
      return this.refreshCaptions(photo.memory_id);
    })();
    if (changed) await this.emit({ kind: "captioned", id: photo.memory_id });
  }

  /** Marks a memory as done without new tags, so it isn't retried forever. */
  markEnriched(id: number): void {
    this.db.prepare(`UPDATE memories SET enriched_at = ? WHERE id = ?`).run(this.now(), id);
  }

  async delete(id: number): Promise<boolean> {
    const photoRows = this.photoRows(id);
    const result = this.db.prepare(`DELETE FROM memories WHERE id = ?`).run(id);
    if (result.changes === 0) return false;
    await this.photos.remove(photoRows.flatMap((photo) => [photo.file, photo.thumb]));
    await this.emit({ kind: "deleted", id });
    return true;
  }

  async addPhotos(id: number, uploads: PhotoUpload[]): Promise<Memory> {
    if (!this.getRow(id)) throw notFound();
    if (uploads.length === 0) throw badRequest("Choose a photo to add.");
    validatePhotos(uploads);
    const stored: StoredPhotoFiles[] = [];
    let photoIds: number[];
    try {
      for (const upload of uploads) stored.push(await this.photos.save(upload.full, upload.thumb));
      const now = this.now();
      photoIds = this.db.transaction(() => {
        const ids = this.insertPhotoRows(id, stored, now);
        this.db.prepare(`UPDATE memories SET updated_at = ? WHERE id = ?`).run(now, id);
        return ids;
      })();
    } catch (error) {
      await this.photos.remove(stored.flatMap((files) => [files.file, files.thumb]));
      throw error;
    }
    await this.emit({ kind: "photos-added", id, photoIds });
    return this.require(id);
  }

  async removePhoto(photoId: number): Promise<Memory> {
    const photo = this.db.prepare(`SELECT * FROM photos WHERE id = ?`).get(photoId) as PhotoRow | undefined;
    if (!photo) throw notFound("That photo no longer exists.");
    const memory = this.getRow(photo.memory_id);
    if (memory && !memory.body && this.photoCount(memory.id) === 1) {
      throw badRequest("This memory is only a photo. Add some text first, or delete the memory instead.");
    }
    const captionsChanged = this.db.transaction(() => {
      this.db.prepare(`DELETE FROM photos WHERE id = ?`).run(photoId);
      this.db.prepare(`UPDATE memories SET updated_at = ? WHERE id = ?`).run(this.now(), photo.memory_id);
      this.refreshPhotoText(photo.memory_id);
      return this.refreshCaptions(photo.memory_id);
    })();
    await this.photos.remove([photo.file, photo.thumb]);
    await this.emit({ kind: "photo-removed", id: photo.memory_id, photoId, captionsChanged });
    return this.require(photo.memory_id);
  }

  photoPath(photoId: number, size: "full" | "thumb"): string | null {
    const photo = this.db.prepare(`SELECT file, thumb FROM photos WHERE id = ?`).get(photoId) as
      | Pick<PhotoRow, "file" | "thumb">
      | undefined;
    if (!photo) return null;
    return size === "thumb" ? photo.thumb : photo.file;
  }

  /** Every memory, newest first, including outdated ones. */
  all(): Memory[] {
    const rows = this.db.prepare(`SELECT * FROM memories ORDER BY created_at DESC, id DESC`).all() as MemoryRow[];
    return this.hydrate(rows);
  }

  counts(): { memories: number; photos: number } {
    const row = this.db
      .prepare(`SELECT (SELECT count(*) FROM memories) AS memories, (SELECT count(*) FROM photos) AS photos`)
      .get() as { memories: number; photos: number };
    return { memories: row.memories, photos: row.photos };
  }

  hydrate(rows: MemoryRow[]): Memory[] {
    if (rows.length === 0) return [];
    const photoRows = this.db
      .prepare(`SELECT * FROM photos WHERE memory_id IN (SELECT value FROM json_each(?)) ORDER BY id`)
      .all(JSON.stringify(rows.map((row) => row.id))) as PhotoRow[];
    const photosByMemory = new Map<number, Photo[]>();
    for (const photo of photoRows) {
      const list = photosByMemory.get(photo.memory_id) ?? [];
      list.push({ id: photo.id, caption: photo.caption, text: photo.extracted_text, createdAt: photo.created_at });
      photosByMemory.set(photo.memory_id, list);
    }
    return rows.map((row) => ({
      id: row.id,
      body: row.body,
      pinned: row.pinned === 1,
      customKeywords: parseTags(row.custom_keywords),
      category: isCategory(row.category) ? row.category : null,
      categorySetByUser: row.category_set_by_user === 1,
      tags: parseTags(row.tags),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at,
      enrichedAt: row.enriched_at,
      photos: photosByMemory.get(row.id) ?? [],
    }));
  }

  private findByClientId(clientId: string): Memory | null {
    const row = this.db.prepare(`SELECT * FROM memories WHERE client_id = ?`).get(clientId) as MemoryRow | undefined;
    return row ? this.hydrate([row])[0]! : null;
  }

  /**
   * Keeps the keyword assignment rows equal to the saved list. Only keywords new to this recall get a fresh
   * assignment time; kept keywords keep theirs (a respelling is not a new assignment), removed ones are dropped.
   * Removing a keyword that selects a Smart Tag processor clears that processor's request and result; adding one
   * never requests anything. Must run inside the transaction that writes `custom_keywords`.
   */
  private syncKeywordRows(memoryId: number, keywords: string[], now: number): void {
    const existing = new Map(
      (this.db.prepare(`SELECT keyword, label FROM memory_keywords WHERE memory_id = ?`).all(memoryId) as {
        keyword: string;
        label: string;
      }[]).map((row) => [row.keyword, row.label]),
    );
    const next = new Map(keywords.map((keyword) => [keywordKey(keyword), keyword]));
    const remove = this.db.prepare(`DELETE FROM memory_keywords WHERE memory_id = ? AND keyword = ?`);
    const relabel = this.db.prepare(`UPDATE memory_keywords SET label = ? WHERE memory_id = ? AND keyword = ?`);
    const insert = this.db.prepare(
      `INSERT INTO memory_keywords (memory_id, keyword, label, assigned_at) VALUES (?, ?, ?, ?)`,
    );
    for (const key of existing.keys()) {
      if (next.has(key)) continue;
      remove.run(memoryId, key);
      const kind = smartTagKindForKeyword(key);
      if (kind) this.smartTags.clear(memoryId, kind);
    }
    for (const [key, label] of next) {
      const previous = existing.get(key);
      if (previous === undefined) insert.run(memoryId, key, label, now);
      else if (previous !== label) relabel.run(label, memoryId, key);
    }
  }

  private insertPhotoRows(memoryId: number, stored: StoredPhotoFiles[], createdAt: number): number[] {
    const insert = this.db.prepare(`INSERT INTO photos (memory_id, file, thumb, created_at) VALUES (?, ?, ?, ?)`);
    return stored.map((files) => Number(insert.run(memoryId, files.file, files.thumb, createdAt).lastInsertRowid));
  }

  private photoRows(memoryId: number): PhotoRow[] {
    return this.db.prepare(`SELECT * FROM photos WHERE memory_id = ?`).all(memoryId) as PhotoRow[];
  }

  /** Copies the photo captions onto the memory row, clearing its tags' done mark if they changed. */
  private refreshCaptions(memoryId: number): boolean {
    const rows = this.db
      .prepare(`SELECT caption FROM photos WHERE memory_id = ? AND caption IS NOT NULL ORDER BY id`)
      .all(memoryId) as { caption: string }[];
    const captions = rows.length > 0 ? rows.map((row) => row.caption).join("; ") : null;
    const result = this.db
      .prepare(`UPDATE memories SET captions = ?, enriched_at = NULL WHERE id = ? AND captions IS NOT ?`)
      .run(captions, memoryId, captions);
    return result.changes > 0;
  }

  /**
   * Copies the photos' text onto the memory row for the keyword index: in photo id order, joined with a blank line,
   * NULL when no photo has text. Leaves tags, `enriched_at`, `updated_at` and embeddings alone.
   */
  private refreshPhotoText(memoryId: number): void {
    const rows = this.db
      .prepare(`SELECT extracted_text FROM photos WHERE memory_id = ? AND extracted_text IS NOT NULL ORDER BY id`)
      .all(memoryId) as { extracted_text: string }[];
    const texts = rows.map((row) => row.extracted_text).filter((text) => text.trim() !== "");
    const photoText = texts.length > 0 ? texts.join("\n\n") : null;
    this.db
      .prepare(`UPDATE memories SET photo_text = ? WHERE id = ? AND photo_text IS NOT ?`)
      .run(photoText, memoryId, photoText);
  }

  private photoCount(memoryId: number): number {
    const row = this.db.prepare(`SELECT count(*) AS n FROM photos WHERE memory_id = ?`).get(memoryId) as { n: number };
    return row.n;
  }

  private async emit(change: MemoryChange): Promise<void> {
    for (const listener of this.listeners) {
      try {
        await listener(change);
      } catch (error) {
        this.log(`Change listener failed for memory ${change.id}`, error);
      }
    }
  }
}
