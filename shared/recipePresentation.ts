import type { RecipeCard, SavedRecipeCard } from "./recipe.js";
import { collapse, excerptIndex, sourceText } from "./recipeSource.js";

/** A verbatim excerpt can include its own label. Remove only the matching prefix when we supply that label. */
export function recipeDetails(card: RecipeCard): [label: string, value: string][] {
  const details: [string, string][] = [];
  const add = (label: string, raw: string) => {
    const prefix = new RegExp("^" + label.replace(" ", "\\s+") + "(?:\\s*[:：–—-]\\s*|\\s+(?=\\p{N}))", "iu");
    const value = raw.trim().replace(prefix, "");
    if (value) details.push([label, value]);
  };
  add("Yield", card.servings);
  add("Prep time", card.prepTime);
  add("Cook time", card.cookTime);
  return details;
}

export interface IngredientGroup {
  heading: string | null;
  /** Index of the first checkbox in the original, flat list. */
  start: number;
  ingredients: string[];
}

/** Look immediately before an ingredient, ignoring its list marker. */
function headingBefore(gap: string, title: string): { label: string; explicit: boolean } | null {
  const before = gap.replace(/(^|\s)(?:[-+*•–—]|\d+[.)]) ?$/u, "$1");
  const lastLine = before.trimEnd().split("\n").at(-1)!;
  const clause = lastLine.split(/[.;!?,|]/u).at(-1)!.trim().replace(/^ingredients?\s*[:：]\s*/i, "");
  if (!clause || clause.length > 80) return null;

  // Both "**Crust:**" and "**Crust**:" occur in pasted recipes.
  const unwrapped = clause.replace(/[:：]$/, "").replace(/^#{1,6} /, "").replace(/^(\*\*|__)(.+)\1$/, "$2");
  const label = unwrapped.replace(/[:：]$/, "").trim();
  if (!/^\p{L}/u.test(label) || /[:：]/u.test(label) || label.toLowerCase() === title.toLowerCase()) return null;
  if (/^(?:recipe|ingredients?|directions?|steps?|instructions?|method|notes?|yield|servings?|prep time|cook time)$/i.test(label)) {
    return null;
  }
  if (/[:：](?:\*\*|__)?$/u.test(clause)) return { label, explicit: true };
  if (!before.endsWith("\n") || clause !== lastLine.trim()) return null;
  if (unwrapped !== clause || /^for \p{L}/iu.test(label)) return { label, explicit: true };
  // Require corroborating sections for bare, standalone names like "Crust" and "Filling".
  return /^\p{Lu}[\p{L}\p{M}’'-]*(?: \p{Lu}[\p{L}\p{M}’'-]*){0,3}$/u.test(label) ? { label, explicit: false } : null;
}

/**
 * Recover section boundaries from the saved note for old and new cards. Match each occurrence in order, even
 * when two lines are identical. If the card can't be aligned, keep every ingredient in one unlabelled list.
 */
export function ingredientGroups(card: SavedRecipeCard, body: string): IngredientGroup[] {
  const flat = [{ heading: null, start: 0, ingredients: card.ingredients }];
  // Even a one-word correction can break excerpt matching. Manual edits keep their own section boundaries.
  if (card.ingredientHeadings) {
    const headings = card.ingredientHeadings;
    if (!headings.length) return flat;
    const sections = headings[0]!.start === 0 ? headings : [{ heading: null, start: 0 }, ...headings];
    return sections.map(({ heading, start }, index) => ({
      heading, start, ingredients: card.ingredients.slice(start, sections[index + 1]?.start),
    }));
  }
  const source = sourceText(body);
  const groups: IngredientGroup[] = [];
  // A title like "Olive oil cake" may itself contain the first ingredient.
  let cursor = excerptIndex(source, card.title) === 0 ? card.title.length : 0;
  let headingCount = 0;
  let hasExplicitHeading = false;
  for (const [index, ingredient] of card.ingredients.entries()) {
    const excerpt = collapse(ingredient);
    const at = excerptIndex(source, excerpt, cursor);
    if (at === -1) return flat;
    const heading = headingBefore(source.lines.slice(cursor, at), card.title);
    if (heading) {
      headingCount++;
      hasExplicitHeading ||= heading.explicit;
    }
    const previous = groups.at(-1);
    if (heading || !previous) groups.push({ heading: heading?.label ?? null, start: index, ingredients: [ingredient] });
    else previous.ingredients.push(ingredient);
    cursor = at + excerpt.length;
  }
  return hasExplicitHeading || headingCount >= 2 ? groups : flat;
}
