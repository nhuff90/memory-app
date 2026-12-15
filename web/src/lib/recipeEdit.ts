import {
  MAX_RECIPE_CARD_TEXT,
  MAX_RECIPE_LIST_ITEMS,
  validateEditedRecipeCard,
  type EditedRecipeCard,
  type IngredientHeading,
  type SavedRecipeCard,
} from "../../../shared/recipe";
import { ingredientGroups } from "../../../shared/recipePresentation";

export interface RecipeDraft {
  title: string;
  servings: string;
  prepTime: string;
  cookTime: string;
  sections: { heading: string; lines: string }[];
  steps: string;
  notes: string;
}

/** Capture the inferred headings before a correction makes source matching impossible. */
export function recipeDraft(card: SavedRecipeCard, body: string): RecipeDraft {
  return {
    title: card.title,
    servings: card.servings,
    prepTime: card.prepTime,
    cookTime: card.cookTime,
    sections: ingredientGroups(card, body).map(({ heading, ingredients }) => ({
      heading: heading ?? "",
      lines: ingredients.join("\n"),
    })),
    steps: card.steps.join("\n"),
    notes: card.notes.join("\n"),
  };
}

const lines = (text: string) => text.split(/\r\n?|\n/).map((line) => line.trim()).filter(Boolean);

/** Preserve list order and duplicates. Offsets follow the edited list, including any inserted or removed rows. */
export function prepareRecipeEdit(draft: RecipeDraft): { card: EditedRecipeCard } | { error: string } {
  const ingredients: string[] = [];
  const ingredientHeadings: IngredientHeading[] = [];
  const tooMany = { error: `Keep each list to ${MAX_RECIPE_LIST_ITEMS} items or fewer.` };
  for (const section of draft.sections) {
    const heading = section.heading.trim();
    const entries = lines(section.lines);
    if (ingredients.length + entries.length > MAX_RECIPE_LIST_ITEMS) return tooMany;
    if (heading && !entries.length) return { error: "Add an ingredient under each heading or remove the empty section." };
    if (heading) ingredientHeadings.push({ start: ingredients.length, heading });
    ingredients.push(...entries);
  }
  const steps = lines(draft.steps);
  const notes = lines(draft.notes);
  if (!ingredients.length) return { error: "Add at least one ingredient." };
  if (!steps.length) return { error: "Add at least one instruction." };
  if (steps.length > MAX_RECIPE_LIST_ITEMS || notes.length > MAX_RECIPE_LIST_ITEMS) return tooMany;
  const card = validateEditedRecipeCard({
    title: draft.title.trim(),
    servings: draft.servings.trim(),
    prepTime: draft.prepTime.trim(),
    cookTime: draft.cookTime.trim(),
    ingredients, steps, notes, ingredientHeadings,
  });
  return card ? { card } : { error: `Keep the recipe to ${MAX_RECIPE_CARD_TEXT.toLocaleString()} characters or fewer, including headings.` };
}
