import { parseAskScope, SCOPED_ASK_CAPABILITY, type AskScope } from "../../../shared/askScope";
import { keywordKey } from "../../../shared/keywords";
import {
  MAX_RECIPE_PREVIEW_DETAIL, MAX_RECIPE_PREVIEW_EXCERPT, MAX_RECIPE_PREVIEW_TITLE, type RecipePreview,
} from "../../../shared/recipeRecall";
import type { Category } from "../../../shared/types";
import { recipeDetails } from "../../../shared/recipePresentation";
import { highlightParts } from "./format";

/** Current card facts lead; an original-note match is labelled without repeating obsolete instructions. */
export function recipeListPresentation(value: unknown, body: string, query: string) {
  const preview = parseRecipePreview(value);
  if (!preview) return null;
  const title = preview.title.trim() || "Recipe";
  const details = recipeDetails({ title: preview.title, servings: preview.yield, prepTime: preview.prepTime,
    cookTime: preview.cookTime, ingredients: [], steps: [], notes: [] });
  const excerpt = query.trim() ? preview.excerpt?.trim() || null : null;
  const shown = [preview.title, ...details.map(([label, value]) => `${label}: ${value}`), excerpt ?? ""].join("\n");
  const matches = (text: string) => highlightParts(text, query).some((part) => part.match);
  return { title, details, excerpt, edited: preview.edited, shown,
    originalMatch: !excerpt && !matches(shown) && matches(body) };
}

/** A request belongs to one committed filter/refresh generation, including A → B → A navigation. */
export class RecallRequestScope {
  private current: { key: string } | null = null;

  begin(key: string) {
    const token = { key };
    this.current = token;
    return {
      isCurrent: () => this.current === token,
      cancel: () => { if (this.current === token) this.current = null; },
    };
  }

  matches(key: string): boolean { return this.current?.key === key; }

  /** A failed same-filter refresh leaves its displayed cursor usable in the new generation. */
  canPaginate(key: string, page: { cursor: string | null; loading: boolean; paging: boolean }): boolean {
    return Boolean(page.cursor) && !page.loading && !page.paging && this.matches(key);
  }

  capture(key: string) {
    const token = this.current;
    return { isCurrent: () => token !== null && token.key === key && this.current === token };
  }
}

/** A preview is optional and display-only. Keep valid fields verbatim; discard a malformed preview as a unit. */
export function parseRecipePreview(value: unknown): RecipePreview | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  const text = (value: unknown, limit: number): value is string => typeof value === "string" && value.length <= limit;
  if (!text(input.title, MAX_RECIPE_PREVIEW_TITLE)
    || !text(input.yield, MAX_RECIPE_PREVIEW_DETAIL)
    || !text(input.prepTime, MAX_RECIPE_PREVIEW_DETAIL)
    || !text(input.cookTime, MAX_RECIPE_PREVIEW_DETAIL)
    || typeof input.edited !== "boolean"
    || (input.excerpt !== undefined && !text(input.excerpt, MAX_RECIPE_PREVIEW_EXCERPT))) return undefined;
  return {
    title: input.title, yield: input.yield, prepTime: input.prepTime, cookTime: input.cookTime, edited: input.edited,
    ...(input.excerpt === undefined ? {} : { excerpt: input.excerpt as string }),
  };
}

/** Only an explicit capability in a well-formed list enables the scoped endpoint. */
export function supportsScopedAsk(me: unknown): boolean {
  const capabilities = (me as { capabilities?: unknown } | null | undefined)?.capabilities;
  if (!Array.isArray(capabilities)) return false;
  let supported = false;
  for (let index = 0; index < capabilities.length; index++) {
    if (typeof capabilities[index] !== "string") return false;
    if (capabilities[index] === SCOPED_ASK_CAPABILITY) supported = true;
  }
  return supported;
}

/** Null means Ask is available. Search remains available regardless of this explanation. */
export function recallAskBlocker(me: unknown, scope?: AskScope): string | null {
  if ((me as { aiEnabled?: unknown } | null | undefined)?.aiEnabled !== true) {
    return "Ask is unavailable because AI is off on this server.";
  }
  if (scope !== undefined && !supportsScopedAsk(me)) {
    return "This server doesn't support questions about filtered memories. Clear the filters to ask all current memories, or use search.";
  }
  return null;
}

export interface RecallFilters {
  keyword: string | null;
  /** The existing category/Pinned control is mutually exclusive. */
  selected: Category | "pinned" | null;
}

/** Only null clears a selector. Blank or invalid active values must never turn into an unfiltered Ask. */
export function scopeFromRecallFilters({ keyword, selected }: RecallFilters): AskScope | undefined {
  const scope = {
    ...(keyword === null ? {} : { keyword }),
    ...(selected === null ? {} : selected === "pinned" ? { pinned: true } : { category: selected }),
  };
  return parseAskScope(keyword === null && selected === null ? undefined : scope);
}

/** A stable identity for an answer's context, including display-only outdated visibility and data refreshes. */
export function recallContextKey(input: RecallFilters & { question: string; archived: boolean; refreshKey: number }): string {
  const scope = scopeFromRecallFilters(input);
  return JSON.stringify([
    input.question.trim(), scope?.keyword === undefined ? null : keywordKey(scope.keyword),
    scope?.category ?? null, scope?.pinned === true, input.archived, input.refreshKey,
  ]);
}
