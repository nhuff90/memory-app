import { validateEditedRecipeCard, validateRecipeCard, type SavedRecipeCard } from "./recipe.js";
import { ingredientGroups, recipeDetails } from "./recipePresentation.js";

export const MAX_RECIPE_PREVIEW_TITLE = 120;
export const MAX_RECIPE_PREVIEW_DETAIL = 80;
export const MAX_RECIPE_PREVIEW_EXCERPT = 180;

/** Display-only plain text, never HTML or a source from which to reconstruct a card. Missing details are empty. */
export interface RecipePreview {
  title: string;
  yield: string;
  prepTime: string;
  cookTime: string;
  edited: boolean;
  excerpt?: string;
}

export interface RecipeText {
  /** Card facts only; callers may index the original body separately. */
  searchText: string;
  /** Labelled card facts only, with explicit instruction order. */
  questionText: string;
  /** Exact saved source, kept separate so old quantities cannot masquerade as edited card facts. */
  originalBody: string;
}

function validatedCard(value: SavedRecipeCard): SavedRecipeCard {
  const card = Object.prototype.hasOwnProperty.call(value, "ingredientHeadings")
    ? validateEditedRecipeCard(value) : validateRecipeCard(value);
  if (!card) throw new TypeError("Invalid saved recipe card.");
  return card;
}

/**
 * Call only after resolving a current ready card and its saved source. Readiness/freshness belongs to the caller;
 * this pure helper validates card shape, not jobs, timestamps or hashes. Source supplies section headings only.
 * An explicit ingredientHeadings array (even []) is authoritative; no missing card value is filled from source.
 */
export function projectRecipeText(value: SavedRecipeCard, body: string): RecipeText {
  const card = validatedCard(value);
  const search: string[] = [];
  const question = ["Saved recipe:"];
  if (card.title) {
    search.push(card.title);
    question.push(`Title: ${card.title}`);
  }
  for (const [label, detail] of recipeDetails(card)) {
    search.push(`${label}: ${detail}`);
    question.push(`${label}: ${detail}`);
  }
  question.push("Ingredients:");
  for (const group of ingredientGroups(card, body)) {
    if (group.heading !== null) {
      search.push(group.heading);
      question.push(group.heading);
    }
    search.push(...group.ingredients);
    question.push(...group.ingredients.map((ingredient) => `- ${ingredient}`));
  }
  search.push(...card.steps, ...card.notes);
  question.push("Instructions:", ...card.steps.map((step, index) => `${index + 1}. ${step}`));
  if (card.notes.length) question.push("Notes:", ...card.notes.map((note) => `- ${note}`));
  return { searchText: search.join("\n"), questionText: question.join("\n"), originalBody: body };
}

/** Bound UTF-16 length (including ellipsis) without cutting a Unicode code point in half. */
function bounded(value: string, limit: number): string {
  const text = value.replace(/\s+/gu, " ").trim();
  if (text.length <= limit) return text;
  let end = limit - 1;
  if (/[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
  return text.slice(0, end).trimEnd() + "…";
}

/** One literal, case-insensitive matching line from card facts, never from the old note. No query means no excerpt. */
function matchingExcerpt(searchText: string, query: string): string | undefined {
  const needle = query.trim().normalize("NFC").toLowerCase();
  if (!needle || needle.length > MAX_RECIPE_PREVIEW_EXCERPT) return undefined;
  for (const line of searchText.split("\n")) {
    const text = line.normalize("NFC").replace(/\s+/gu, " ").trim();
    // Map folded offsets back to the original string (e.g. İ folds to two code points).
    let folded = "";
    const offsets = new Map<number, number>();
    let offset = 0;
    for (const point of text) {
      offsets.set(folded.length, offset);
      folded += point.toLowerCase();
      offset += point.length;
    }
    for (let match = folded.indexOf(needle); match !== -1; match = folded.indexOf(needle, match + 1)) {
      const index = offsets.get(match);
      if (index === undefined) continue;
      let start = Math.max(0, index - 24);
      if (/[\uDC00-\uDFFF]/u.test(text[start]!)) start++;
      const excerpt = bounded((start ? "…" : "") + text.slice(start), MAX_RECIPE_PREVIEW_EXCERPT);
      if (excerpt.toLowerCase().includes(needle)) return excerpt;
      const atMatch = bounded(text.slice(index), MAX_RECIPE_PREVIEW_EXCERPT);
      if (atMatch.toLowerCase().includes(needle)) return atMatch;
    }
  }
  return undefined;
}

/** Same current-ready precondition as projectRecipeText. Only these display fields can leave this helper. */
export function buildRecipePreview(value: SavedRecipeCard, body: string, query = ""): RecipePreview {
  const card = validatedCard(value);
  const details = new Map(recipeDetails(card));
  const preview: RecipePreview = {
    title: bounded(card.title, MAX_RECIPE_PREVIEW_TITLE),
    yield: bounded(details.get("Yield") ?? "", MAX_RECIPE_PREVIEW_DETAIL),
    prepTime: bounded(details.get("Prep time") ?? "", MAX_RECIPE_PREVIEW_DETAIL),
    cookTime: bounded(details.get("Cook time") ?? "", MAX_RECIPE_PREVIEW_DETAIL),
    edited: Object.prototype.hasOwnProperty.call(card, "ingredientHeadings"),
  };
  if (query.trim()) {
    const excerpt = matchingExcerpt(projectRecipeText(card, body).searchText, query);
    if (excerpt !== undefined) preview.excerpt = excerpt;
  }
  return preview;
}
