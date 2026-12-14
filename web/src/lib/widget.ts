export const WIDGET_HASH = { remember: "#add", recall: "#search" } as const;

export function widgetTab(hash: string): keyof typeof WIDGET_HASH | null {
  if (hash === WIDGET_HASH.remember) return "remember";
  if (hash === WIDGET_HASH.recall) return "recall";
  return null;
}
