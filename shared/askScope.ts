import { keywordKey, MAX_CUSTOM_KEYWORD_LENGTH } from "./keywords.js";
import { isCategory, type Category, type Memory } from "./types.js";

/** Advertises the session-only /api/ask/scoped route; aiEnabled still controls Ask availability. */
export const SCOPED_ASK_CAPABILITY = "scoped-ask-v1";

/** Selectors intersect. Outdated visibility is a browsing option, never an Ask selector. */
export type AskScope =
  | { keyword: string; category?: Category; pinned?: true }
  | { keyword?: string; category: Category; pinned?: true }
  | { keyword?: string; category?: Category; pinned: true };

/** Missing means all current memories. Invalid supplied scopes throw, never silently broaden a question. */
export function parseAskScope(value: unknown): AskScope | undefined {
  if (value === undefined) return undefined;
  const invalid = (): never => { throw new TypeError("Invalid Ask scope."); };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return invalid();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return invalid();
  const keys = Reflect.ownKeys(value);
  if (!keys.length || keys.some((key) => key !== "keyword" && key !== "category" && key !== "pinned")) return invalid();
  const input = value as Record<string, unknown>;
  const scope: { keyword?: string; category?: Category; pinned?: true } = {};
  if (keys.includes("keyword")) {
    if (typeof input.keyword !== "string") return invalid();
    const keyword = input.keyword.trim();
    if (!keyword || keyword.includes(",") || keyword.length > MAX_CUSTOM_KEYWORD_LENGTH) return invalid();
    scope.keyword = keyword;
  }
  if (keys.includes("category")) {
    if (!isCategory(input.category)) return invalid();
    scope.category = input.category;
  }
  if (keys.includes("pinned")) {
    if (input.pinned !== true) return invalid();
    scope.pinned = true;
  }
  return scope as AskScope;
}

/** Apply a parsed scope to current memories only; custom keywords never match body text or automatic tags. */
export function matchesAskScope(
  memory: Pick<Memory, "archivedAt" | "customKeywords" | "category" | "pinned">,
  scope?: AskScope,
): boolean {
  return memory.archivedAt === null
    && (scope?.keyword === undefined || memory.customKeywords.some((label) => keywordKey(label) === keywordKey(scope.keyword!)))
    && (scope?.category === undefined || memory.category === scope.category)
    && (scope?.pinned === undefined || memory.pinned);
}
