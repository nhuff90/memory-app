import { describe, expect, it } from "vitest";
import { matchesAskScope, parseAskScope, SCOPED_ASK_CAPABILITY } from "../../shared/askScope.js";
import { MAX_CUSTOM_KEYWORD_LENGTH } from "../../shared/keywords.js";
import { validateRecipeCard, type SavedRecipeCard } from "../../shared/recipe.js";
import {
  buildRecipePreview, MAX_RECIPE_PREVIEW_DETAIL, MAX_RECIPE_PREVIEW_EXCERPT,
  MAX_RECIPE_PREVIEW_TITLE, projectRecipeText,
} from "../../shared/recipeRecall.js";
import { CATEGORIES, type Memory } from "../../shared/types.js";

const source = [
  "Soupe à l’oignon 🧅", "Yield: 4–6", "Prep time: ½ hour", "Cook time: 1–2 hours",
  "Soup:", "6 cups stock", "½ tsp salt", "Topping:", "1 1/2 cups cheese", "½ tsp salt",
  "Simmer at 90°C.", "Add the topping; serve!", "Optional: crème fraîche.",
].join("\n");

function recipe(overrides: Partial<SavedRecipeCard> = {}): SavedRecipeCard {
  return {
    title: "Soupe à l’oignon 🧅", servings: "Yield: 4–6", prepTime: "Prep time: ½ hour",
    cookTime: "Cook time: 1–2 hours", ingredients: ["6 cups stock", "½ tsp salt", "1 1/2 cups cheese", "½ tsp salt"],
    steps: ["Simmer at 90°C.", "Add the topping; serve!"], notes: ["Optional: crème fraîche."],
    ...overrides,
  };
}

describe("saved recipe text", () => {
  it("projects a generated two-section card deterministically, preserving order, duplicates and Unicode", () => {
    const card = recipe();
    const result = projectRecipeText(card, source);
    expect(result).toEqual({
      originalBody: source,
      searchText: [card.title, "Yield: 4–6", "Prep time: ½ hour", "Cook time: 1–2 hours",
        "Soup", "6 cups stock", "½ tsp salt", "Topping", "1 1/2 cups cheese", "½ tsp salt",
        ...card.steps, ...card.notes].join("\n"),
      questionText: ["Saved recipe:", `Title: ${card.title}`, "Yield: 4–6", "Prep time: ½ hour",
        "Cook time: 1–2 hours", "Ingredients:", "Soup", "- 6 cups stock", "- ½ tsp salt",
        "Topping", "- 1 1/2 cups cheese", "- ½ tsp salt", "Instructions:", "1. Simmer at 90°C.",
        "2. Add the topping; serve!", "Notes:", "- Optional: crème fraîche."].join("\n"),
    });
    expect(projectRecipeText(card, source)).toEqual(result);
    expect(buildRecipePreview(card, source).edited).toBe(false);
  });

  it("uses saved corrections, including 4 cups stock when the original says 6 cups", () => {
    const card = recipe({ ingredients: ["4 cups stock", "¼ tsp salt", "1 cup cheese"],
      ingredientHeadings: [{ start: 0, heading: "Broth" }, { start: 2, heading: "Finish" }] });
    const result = projectRecipeText(card, source);
    for (const text of [result.searchText, result.questionText]) {
      expect(text).toContain("4 cups stock");
      expect(text).toContain("¼ tsp salt");
      expect(text).toContain("Broth");
      expect(text).toContain("Finish");
      expect(text).not.toContain("6 cups stock");
      expect(text).not.toContain("1 1/2 cups cheese");
      expect(text).not.toContain("Topping");
    }
    expect(result.originalBody).toContain("6 cups stock");
    expect(buildRecipePreview(card, source, "stock").excerpt).toBe("4 cups stock");
    expect(buildRecipePreview(card, source, "6 cups").excerpt).toBeUndefined();
  });

  it("never restores an empty title, removed section or headings deliberately removed by []", () => {
    const card = recipe({ title: "", servings: "", prepTime: "", cookTime: "", notes: [],
      ingredients: ["6 cups stock", "½ tsp salt"], steps: ["Simmer."], ingredientHeadings: [] });
    expect(projectRecipeText(card, source)).toEqual({
      originalBody: source, searchText: "6 cups stock\n½ tsp salt\nSimmer.",
      questionText: "Saved recipe:\nIngredients:\n- 6 cups stock\n- ½ tsp salt\nInstructions:\n1. Simmer.",
    });
    expect(buildRecipePreview(card, source)).toEqual({ title: "", yield: "", prepTime: "", cookTime: "", edited: true });
  });

  it("uses only card values if a generated card cannot be aligned to the source", () => {
    const card = recipe({ ingredients: ["4 cups stock"] });
    const result = projectRecipeText(card, "Old title\nSoup:\n6 cups stock\nSecret ingredient: pepper");
    expect(result.searchText).toContain("4 cups stock");
    expect(result.searchText).not.toContain("\nSoup\n");
    expect(result.questionText).not.toContain("pepper");
  });

  it("does not mutate frozen input cards, headings or lists", () => {
    const card = recipe({ ingredientHeadings: [{ start: 0, heading: "Soup" }] });
    Object.freeze(card.ingredientHeadings![0]);
    for (const list of [card.ingredients, card.steps, card.notes, card.ingredientHeadings]) Object.freeze(list);
    Object.freeze(card);
    const before = JSON.stringify(card);
    projectRecipeText(card, source);
    buildRecipePreview(card, source, "stock");
    expect(JSON.stringify(card)).toBe(before);
  });

  it("validates saved shape without loosening the seven-field model or recipe-v1 card", () => {
    const edited = recipe({ ingredientHeadings: [] });
    expect(validateRecipeCard(edited)).toBeNull();
    expect(() => projectRecipeText(recipe({ ingredients: [] }), source)).toThrow(TypeError);
    expect(() => projectRecipeText(recipe({ ingredientHeadings: undefined }), source)).toThrow(TypeError);
    expect(() => projectRecipeText(recipe({ ingredientHeadings: [{ start: 99, heading: "Oops" }] }), source)).toThrow(TypeError);
  });
});

describe("compact recipe previews", () => {
  it("has only display fields and removes repeated detail labels", () => {
    expect(buildRecipePreview(recipe(), source, "CHEESE")).toEqual({
      title: "Soupe à l’oignon 🧅", yield: "4–6", prepTime: "½ hour", cookTime: "1–2 hours",
      edited: false, excerpt: "1 1/2 cups cheese",
    });
    expect(buildRecipePreview(recipe(), source)).not.toHaveProperty("excerpt");
    expect(buildRecipePreview(recipe(), source, "not present")).not.toHaveProperty("excerpt");
  });

  it("bounds all strings and retains one matching excerpt even late in a long ingredient", () => {
    const card = recipe({ title: "🧅".repeat(100), servings: "Yield: " + "4–6 ".repeat(80),
      prepTime: "Prep time: " + "½ hour ".repeat(40), cookTime: "Cook time: " + "1–2 hours ".repeat(40),
      ingredients: ["fresh ".repeat(100) + "stock " + "simmered ".repeat(100), "another stock"] });
    const preview = buildRecipePreview(card, source, "stock");
    expect(preview.title.length).toBeLessThanOrEqual(MAX_RECIPE_PREVIEW_TITLE);
    for (const value of [preview.yield, preview.prepTime, preview.cookTime]) {
      expect(value.length).toBeLessThanOrEqual(MAX_RECIPE_PREVIEW_DETAIL);
    }
    expect(preview.title).toBe("🧅".repeat(59) + "…");
    expect(preview.excerpt!.length).toBeLessThanOrEqual(MAX_RECIPE_PREVIEW_EXCERPT);
    expect(preview.excerpt).toContain("stock");
    expect(preview.excerpt).not.toContain("another");
    expect(projectRecipeText(card, source).searchText).toContain(card.ingredients[0]);
  });

  it("matches Unicode and canonical equivalents without altering the source projection", () => {
    const card = recipe({ ingredients: ["İ ½ cup cre\u0300me 🧅"] });
    expect(buildRecipePreview(card, source, "CRÈME").excerpt).toBe("İ ½ cup crème 🧅");
    expect(projectRecipeText(card, source).searchText).toContain("cre\u0300me");
  });
});

describe("optional strict Ask scopes", () => {
  const memory = { archivedAt: null, customKeywords: [" DÎNER "], category: "hobbies", pinned: true } as const;
  const candidate = (overrides: Partial<Pick<Memory, "archivedAt" | "customKeywords" | "category" | "pinned">> = {}) =>
    ({ ...memory, customKeywords: [...memory.customKeywords], ...overrides });

  it("reserves the capability and keeps missing scope as all current memories", () => {
    expect(SCOPED_ASK_CAPABILITY).toBe("scoped-ask-v1");
    expect(parseAskScope(undefined)).toBeUndefined();
    expect(matchesAskScope(candidate({ pinned: false, category: null, customKeywords: [] }))).toBe(true);
    expect(matchesAskScope(candidate({ archivedAt: 0 }))).toBe(false);
  });

  it("accepts every category and all seven selector combinations, trimming the display label", () => {
    for (const category of CATEGORIES) expect(parseAskScope({ category })).toEqual({ category });
    for (const scope of [
      { keyword: "Dîner" }, { category: "hobbies" }, { pinned: true },
      { keyword: "Dîner", category: "hobbies" }, { keyword: "Dîner", pinned: true },
      { category: "hobbies", pinned: true }, { keyword: "Dîner", category: "hobbies", pinned: true },
    ]) {
      expect(parseAskScope(scope)).toEqual(scope);
      expect(matchesAskScope(candidate(), parseAskScope(scope))).toBe(true);
    }
    const input = Object.freeze({ keyword: "  Dîner  ", pinned: true });
    expect(parseAskScope(input)).toEqual({ keyword: "Dîner", pinned: true });
    expect(input.keyword).toBe("  Dîner  ");
    expect(parseAskScope({ keyword: "a".repeat(MAX_CUSTOM_KEYWORD_LENGTH) })).toBeDefined();
  });

  it("intersects selectors by keywordKey identity and always excludes outdated memories", () => {
    const scope = parseAskScope({ keyword: "dîner", category: "hobbies", pinned: true });
    expect(matchesAskScope(candidate(), scope)).toBe(true);
    for (const change of [
      { customKeywords: ["Dîner party"] }, { customKeywords: [] }, { category: "work" as const },
      { category: null }, { pinned: false }, { archivedAt: 123 },
    ]) expect(matchesAskScope(candidate(change), scope)).toBe(false);
    const bodyOnly = { ...candidate({ customKeywords: [] }), body: "Dîner", tags: ["Dîner"] };
    expect(matchesAskScope(bodyOnly, parseAskScope({ keyword: "Dîner" }))).toBe(false);
  });

  it.each([
    null, false, 1, "Dîner", [], {}, new Date(), { keyword: "" }, { keyword: "  " },
    { keyword: "a,b" }, { keyword: "a," }, { keyword: "a".repeat(MAX_CUSTOM_KEYWORD_LENGTH + 1) },
    { keyword: ["Dîner"] }, { keyword: 1 }, { keyword: undefined }, { keyword: null },
    { category: "food" }, { category: " hobbies " }, { category: null }, { category: undefined },
    { pinned: false }, { pinned: "true" }, { pinned: 1 }, { pinned: null }, { pinned: undefined },
    { keyword: "Dîner", showOutdated: true }, { pinned: true, archivedAt: null },
    { pinned: true, extra: undefined }, { pinned: true, [Symbol("unknown")]: 1 },
    Object.create({ pinned: true }),
  ])("rejects malformed scope %j without broadening to all memories", (scope) => {
    expect(() => parseAskScope(scope)).toThrow(TypeError);
  });
});
