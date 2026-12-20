import type { SavedRecipeCard } from "../../shared/recipe.js";
import { buildRecipePreview } from "../../shared/recipeRecall.js";
import { searchTerms } from "../../shared/text.js";
import type { Memory } from "../../shared/types.js";

/** Use the same snapshot for the source notes and the cards displayed alongside them. */
export function withRecipePreviews(memories: Memory[], cards: ReadonlyMap<number, SavedRecipeCard>, query = ""): Memory[] {
  return memories.map((memory) => {
    const card = cards.get(memory.id);
    if (!card) return memory;
    const preview = buildRecipePreview(card, memory.body, query);
    // Search matches individual terms too. Recompute excerpts from current facts, never cached hit text.
    if (!preview.excerpt) {
      for (const term of searchTerms(query)) {
        const excerpt = buildRecipePreview(card, memory.body, term).excerpt;
        if (excerpt) { preview.excerpt = excerpt; break; }
      }
    }
    return { ...memory, recipePreview: preview };
  });
}
