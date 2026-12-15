import { keywordKey } from "./keywords.js";
import type { Memory } from "./types.js";

/** Advertised in `MeResponse.capabilities` by servers that turn notes tagged Recipe into recipe cards. */
export const RECIPE_CAPABILITY = "recipe-v1";

/** The normalized custom keyword that asks for a recipe card. */
export const RECIPE_KEYWORD_KEY = "recipe";

/**
 * Whether a memory's normalized custom keywords include Recipe. Only a keyword whose `keywordKey` is exactly `recipe`
 * counts, whatever its display spelling: `recipes`, `family recipe` and `#recipe` are other keywords.
 */
export function hasRecipeKeyword(customKeywords: readonly string[]): boolean {
  return customKeywords.some((keyword) => keywordKey(keyword) === RECIPE_KEYWORD_KEY);
}

/**
 * Whether a memory asks for a recipe card. Only the user's own custom keywords decide: the body, the category and
 * automatic tags never select the recipe processor.
 */
export function wantsRecipeCard(memory: Pick<Memory, "customKeywords">): boolean {
  return hasRecipeKeyword(memory.customKeywords);
}

/**
 * A structured cooking card. Generated values are verbatim excerpts. A user can subsequently correct them without
 * editing the saved note. Missing details are empty strings (or, for notes, an empty list).
 */
export interface RecipeCard {
  title: string;
  servings: string;
  prepTime: string;
  cookTime: string;
  /** In the note's order; an ingredient listed twice stays twice. At least one. */
  ingredients: string[];
  /** In cooking order. At least one. */
  steps: string[];
  /** Optional tips, substitutions or variations. Often empty. */
  notes: string[];
}

/** A heading starts at the given zero-based ingredient position and runs until the next heading. */
export interface IngredientHeading {
  start: number;
  heading: string;
}

/** Only manual edits carry explicit headings. An empty array deliberately keeps one unlabelled list. */
export interface EditedRecipeCard extends RecipeCard {
  ingredientHeadings: IngredientHeading[];
}

export type SavedRecipeCard = RecipeCard & { ingredientHeadings?: IngredientHeading[] };

export const RECIPE_SCALAR_FIELDS = ["title", "servings", "prepTime", "cookTime"] as const;
export const RECIPE_LIST_FIELDS = ["ingredients", "steps", "notes"] as const;
export const RECIPE_CARD_KEYS = [...RECIPE_SCALAR_FIELDS, ...RECIPE_LIST_FIELDS] as const;

/** Most entries any one list may have. */
export const MAX_RECIPE_LIST_ITEMS = 100;
/** Most characters of text, all fields together, a card may hold. Longer cards are rejected, never shortened. */
export const MAX_RECIPE_CARD_TEXT = 20_000;

export const RECIPE_FAILURE_REASONS = ["not_recipe", "invalid_reply", "unavailable"] as const;
/**
 * Why a memory has no card: the note isn't a recipe, the reply couldn't be used as a card, or Claude couldn't be
 * reached. Raw model output and exception text are never part of the contract.
 */
export type RecipeFailureReason = (typeof RECIPE_FAILURE_REASONS)[number];

/** A memory's recipe card. `idle` means no card has been requested. */
export type RecipeState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "ready"; card: SavedRecipeCard }
  | { status: "failed"; reason: RecipeFailureReason };

/**
 * What `GET`, `POST` and `PUT /api/memories/:id/recipe` answer: the memory's recipe card state, read together with the
 * memory's saved `updatedAt`. Send that `updatedAt` back as `expectedUpdatedAt` to ask for a card of exactly that
 * saved version of the note.
 */
export interface RecipeResponse {
  memoryId: number;
  updatedAt: number;
  state: RecipeState;
  /** Ready cards on servers supporting manual corrections. Independent of the note's timestamp. */
  revision?: string;
  /** Kept outside the strict seven-field card on the wire so older clients can still read edited recipes. */
  ingredientHeadings?: IngredientHeading[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_RECIPE_LIST_ITEMS) return null;
  const list: string[] = [];
  // Indexed so holes in a sparse array count as non-strings.
  for (let index = 0; index < value.length; index++) {
    const entry: unknown = value[index];
    if (typeof entry !== "string" || !entry.trim()) return null;
    list.push(entry);
  }
  return list;
}

/**
 * A copy of the card when `value` is exactly a valid `RecipeCard`, otherwise null. Requires all seven keys and no
 * others, string details that are empty or nonblank, lists of nonblank strings of at most 100 entries, at least one
 * ingredient and one step, and at most 20,000 characters of text in all. Nothing is trimmed or truncated.
 */
export function validateRecipeCard(value: unknown): RecipeCard | null {
  if (!isPlainObject(value) || !hasExactKeys(value, RECIPE_CARD_KEYS)) return null;
  const scalars: string[] = [];
  for (const field of RECIPE_SCALAR_FIELDS) {
    const entry = value[field];
    if (typeof entry !== "string" || (entry !== "" && !entry.trim())) return null;
    scalars.push(entry);
  }
  const ingredients = stringList(value.ingredients);
  const steps = stringList(value.steps);
  const notes = stringList(value.notes);
  if (!ingredients || !steps || !notes || ingredients.length === 0 || steps.length === 0) return null;
  const [title, servings, prepTime, cookTime] = scalars as [string, string, string, string];
  const card: RecipeCard = { title, servings, prepTime, cookTime, ingredients, steps, notes };
  if (recipeCardTextLength(card) > MAX_RECIPE_CARD_TEXT) return null;
  return card;
}

export function isRecipeCard(value: unknown): value is RecipeCard {
  return validateRecipeCard(value) !== null;
}

/** Separate from model validation. An edit can introduce new text, but must keep a valid card and ordered sections. */
export function validateEditedRecipeCard(value: unknown): EditedRecipeCard | null {
  if (!isPlainObject(value)) return null;
  const { ingredientHeadings, ...fields } = value;
  const card = validateRecipeCard(fields);
  if (!card || !Array.isArray(ingredientHeadings) || ingredientHeadings.length > card.ingredients.length) return null;
  const headings: IngredientHeading[] = [];
  let length = recipeCardTextLength(card);
  for (const item of ingredientHeadings) {
    if (!isPlainObject(item) || !hasExactKeys(item, ["start", "heading"])) return null;
    const { start, heading } = item;
    if (typeof start !== "number" || !Number.isInteger(start) || start <= (headings.at(-1)?.start ?? -1) || start >= card.ingredients.length) return null;
    if (typeof heading !== "string" || !heading.trim() || /[\r\n]/.test(heading)) return null;
    length += heading.length;
    if (length > MAX_RECIPE_CARD_TEXT) return null;
    headings.push({ start, heading });
  }
  return { ...card, ingredientHeadings: headings };
}

/** Characters of text across every field of the card. */
export function recipeCardTextLength(card: RecipeCard): number {
  let total = 0;
  for (const field of RECIPE_SCALAR_FIELDS) total += card[field].length;
  for (const field of RECIPE_LIST_FIELDS) for (const entry of card[field]) total += entry.length;
  return total;
}

function isFailureReason(value: unknown): value is RecipeFailureReason {
  return typeof value === "string" && (RECIPE_FAILURE_REASONS as readonly string[]).includes(value);
}

/** A copy of the state when `value` is exactly a valid `RecipeState` (no extra fields), otherwise null. */
export function parseRecipeState(value: unknown): RecipeState | null {
  if (!isPlainObject(value)) return null;
  const status = value.status;
  switch (status) {
    case "idle":
    case "pending":
      return hasExactKeys(value, ["status"]) ? { status } : null;
    case "ready": {
      if (!hasExactKeys(value, ["status", "card"])) return null;
      const card = validateRecipeCard(value.card);
      return card ? { status: "ready", card } : null;
    }
    case "failed": {
      const reason = value.reason;
      return hasExactKeys(value, ["status", "reason"]) && isFailureReason(reason) ? { status: "failed", reason } : null;
    }
    default:
      return null;
  }
}
