import { existsSync } from "node:fs";
import { Readable } from "node:stream";
import { ZipArchive, type ZipEntryData } from "archiver";
import type { SavedRecipeCard } from "../../shared/recipe.js";
import { ingredientGroups, recipeDetails } from "../../shared/recipePresentation.js";
import { CATEGORY_LABELS, type Memory } from "../../shared/types.js";
import type { MemoryStore } from "./memories.js";

const photoName = (memoryId: number, photoId: number) => `photos/${memoryId}-${photoId}.jpg`;

/** Finished recipe cards by memory ID. A memory without a current ready card has no entry. */
export type ExportRecipes = ReadonlyMap<number, SavedRecipeCard>;

const NO_RECIPES: ExportRecipes = new Map();

/** What one export reads: every memory, newest first, and the recipe card each one shows. */
export interface ExportSnapshot {
  memories: Memory[];
  recipes: ExportRecipes;
}

/**
 * Reads every memory and every ready recipe card in one read transaction, so the JSON and the Markdown describe the
 * same moment. Cards come from one bulk read with the same checks as showing a card. Only reads: no Smart Tag request
 * is started, finished, retried or dropped.
 */
export function exportSnapshot(store: MemoryStore): ExportSnapshot {
  return store.db.transaction(
    (): ExportSnapshot => ({ memories: store.all(), recipes: store.smartTags.readyRecipeCards() }),
  )();
}

export function exportFileName(now: number, timeZone: string): string {
  // en-CA formats dates as YYYY-MM-DD.
  const day = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return `recall-export-${day}.zip`;
}

export function exportJson(
  memories: Memory[],
  now: number,
  timeZone: string,
  recipes: ExportRecipes = NO_RECIPES,
): string {
  const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
  return JSON.stringify(
    {
      exportedAt: iso(now),
      timeZone,
      memories: memories.map((memory) => {
        const recipe = recipes.get(memory.id);
        return {
          id: memory.id,
          body: memory.body,
          category: memory.category,
          tags: memory.tags,
          pinned: memory.pinned,
          customKeywords: memory.customKeywords,
          createdAt: iso(memory.createdAt),
          updatedAt: iso(memory.updatedAt),
          outdatedAt: iso(memory.archivedAt),
          photos: memory.photos.map((photo) => ({
            file: photoName(memory.id, photo.id),
            caption: photo.caption,
            text: photo.text ?? null,
          })),
          // Just the structured card, and only on a memory that has a current one; otherwise the key is absent.
          ...(recipe ? { recipe } : {}),
        };
      }),
    },
    null,
    2,
  );
}

/** Quotes text line by line, keeping its line breaks: blank lines become a bare ">" so the quote stays in one piece. */
function blockquote(text: string): string[] {
  return text.split(/\r\n?|\n/).map((line) => (line.trim() ? `> ${line}` : ">"));
}

/**
 * Model text as literal Markdown, one string per line. Lines are trimmed and blank ones dropped. A character that could
 * start a link, image, emphasis, code, strikethrough, table cell, raw HTML or autolink is escaped wherever it is, as is
 * `&` before an entity name; one that could open a block (heading, list, quote, rule, fence or setext underline) is
 * escaped at the start of a line. Everything else, fractions and other special characters included, is kept as written.
 */
function literalLines(text: string): string[] {
  return text
    .split(/\r\n?|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) =>
      line
        .replace(/[\\`*_[\]<>~|]/g, "\\$&")
        .replace(/&(?=#?[0-9A-Za-z]+;)/g, "\\&")
        .replace(/^[#+=-]/, "\\$&")
        .replace(/^(\d+)([.)])(?=\s|$)/, "$1\\$2"),
    );
}

/**
 * A finished recipe card as its own section: the details it has, bulleted ingredients, numbered steps and any notes,
 * in that order. A value spanning lines continues inside its own line or list item.
 */
function recipeSection(card: SavedRecipeCard, body: string): string[] {
  const lines = ["### Formatted recipe", ""];
  const details: [string, string][] = [["Title", card.title], ...recipeDetails(card)];
  for (const [label, value] of details) {
    const text = literalLines(value);
    if (text.length) lines.push(`${label}: ${text.join("\n")}`, "");
  }
  const list = (heading: string | null, entries: string[], marker: (index: number) => string) => {
    if (entries.length === 0) return;
    if (heading) lines.push(`${heading}:`, "");
    entries.forEach((entry, index) => {
      const prefix = marker(index);
      const [first = "", ...rest] = literalLines(entry);
      lines.push(`${prefix}${first}`, ...rest.map((line) => `${" ".repeat(prefix.length)}${line}`));
    });
    lines.push("");
  };
  lines.push("Ingredients:", "");
  for (const group of ingredientGroups(card, body)) {
    if (group.heading) lines.push(`**${literalLines(group.heading).join(" ")}**`, "");
    list(null, group.ingredients, () => "- ");
  }
  list("Steps", card.steps, (index) => `${index + 1}. `);
  list("Notes", card.notes, () => "- ");
  return lines;
}

export function exportMarkdown(
  memories: Memory[],
  now: number,
  timeZone: string,
  recipes: ExportRecipes = NO_RECIPES,
): string {
  const format = new Intl.DateTimeFormat("en-US", { timeZone, dateStyle: "long", timeStyle: "short" });
  const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
  const photos = memories.reduce((total, memory) => total + memory.photos.length, 0);
  const lines = [
    "# Recall export",
    "",
    `Exported ${format.format(now)} (${timeZone}): ${count(memories.length, "memory", "memories")}, ${count(photos, "photo", "photos")}. Newest first.`,
    "",
  ];
  for (const memory of memories) {
    lines.push("---", "", `## ${format.format(memory.createdAt)}`, "");
    if (memory.body) lines.push(memory.body, "");
    for (const photo of memory.photos) {
      lines.push(`![${photo.caption ?? "Photo"}](${photoName(memory.id, photo.id)})`, "");
      if (photo.text?.trim()) lines.push("Text in photo:", ...blockquote(photo.text), "");
    }
    lines.push(`Pinned: ${memory.pinned ? "yes" : "no"}`, "");
    if (memory.customKeywords.length) lines.push(`Custom keywords: ${memory.customKeywords.join(", ")}`, "");
    const details = [
      memory.archivedAt !== null ? "Outdated" : null,
      memory.category ? CATEGORY_LABELS[memory.category] : null,
      memory.tags.length ? `Tags: ${memory.tags.join(", ")}` : null,
    ].filter((detail) => detail !== null);
    if (details.length) lines.push(`*${details.join(" · ")}*`, "");
    // After everything the memory already showed, so the original note and its details read exactly as before.
    const recipe = recipes.get(memory.id);
    if (recipe) lines.push(...recipeSection(recipe, memory.body));
  }
  return lines.join("\n");
}

/** Streams a zip of every memory (JSON for machines, Markdown for people) plus full-size photos. */
export function exportZip(
  store: MemoryStore,
  now: number,
  timeZone: string,
  log: (message: string, error?: unknown) => void,
): ReadableStream<Uint8Array> {
  const { memories, recipes } = exportSnapshot(store);
  const archive = new ZipArchive({ zlib: { level: 6 } });
  archive.on("warning", (error) => log("Export warning", error));
  archive.on("error", (error) => log("Export failed", error));
  archive.append(exportJson(memories, now, timeZone, recipes), { name: "memories.json" });
  archive.append(exportMarkdown(memories, now, timeZone, recipes), { name: "memories.md" });
  for (const memory of memories) {
    for (const photo of memory.photos) {
      const file = store.photoPath(photo.id, "full");
      const path = file ? store.photos.resolve(file) : null;
      if (!path || !existsSync(path)) continue;
      // JPEGs are already compressed, so they are stored as-is.
      const entry: ZipEntryData = { name: photoName(memory.id, photo.id), store: true };
      archive.file(path, entry);
    }
  }
  void archive.finalize();
  return Readable.toWeb(archive) as ReadableStream<Uint8Array>;
}
