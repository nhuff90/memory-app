import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { MAX_RECIPE_LIST_ITEMS, type EditedRecipeCard, type SavedRecipeCard } from "../../../shared/recipe";
import { prepareRecipeEdit, recipeDraft, type RecipeDraft } from "../lib/recipeEdit";
import { TrashIcon } from "./icons";

const FIELD = "block w-full min-w-0 rounded-xl bg-white px-3 py-2.5 text-base leading-6 text-stone-900 ring-1 ring-stone-200 outline-none focus:ring-2 focus:ring-indigo-500 dark:bg-stone-950 dark:text-stone-100 dark:ring-stone-700";
const LABEL = "block min-w-0 text-sm font-semibold text-stone-700 dark:text-stone-200";
const HINT = "text-xs leading-relaxed text-stone-600 dark:text-stone-400";

function ListField({ label, value, onChange, placeholder }: {
  label: string; value: string; onChange: (text: string) => void; placeholder: string;
}) {
  // Let the browser grow the field without briefly shrinking the scroller on each keystroke.
  // Older browsers size to the explicit lines and can scroll wrapped text.
  return (
    <textarea
      aria-label={label}
      rows={Math.max(2, value.split("\n").length)}
      className={`${FIELD} min-h-17 field-sizing-content resize-none leading-7`}
      value={value}
      placeholder={placeholder}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

/** The native modal keeps the original memory sheet mounted but inert, including its note editor and actions. */
export function RecipeEditor({ card, body, onSave, onClose }: {
  card: SavedRecipeCard;
  body: string;
  onSave: (edit: EditedRecipeCard) => Promise<string | null>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [initial] = useState(() => recipeDraft(card, body));
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);

  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => {
    if (!dirty) return;
    const protect = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", protect);
    return () => window.removeEventListener("beforeunload", protect);
  }, [dirty]);

  const cancel = () => {
    if (!saving && (!dirty || window.confirm("Discard your recipe changes?"))) onClose();
  };
  const change = (patch: Partial<RecipeDraft>) => {
    setError(null);
    setDraft({ ...draft, ...patch });
  };
  const save = async () => {
    if (saving || !dirty) return;
    const result = prepareRecipeEdit(draft);
    if ("error" in result) return setError(result.error);
    setSaving(true);
    const message = await onSave(result.card);
    if (!message) return onClose();
    setSaving(false);
    setError(message);
  };

  const detail = (key: "title" | "servings" | "prepTime" | "cookTime", label: string, placeholder: string) => (
    <label className={LABEL}>
      {label}
      <input type="text" className={`${FIELD} mt-1 font-normal`} value={draft[key]} placeholder={placeholder}
        onChange={(event) => change({ [key]: event.target.value })} />
    </label>
  );

  return (
    <dialog
      ref={dialog}
      aria-labelledby={titleId}
      className="fixed inset-0 mx-auto mt-auto mb-0 max-h-[92dvh] w-full max-w-xl overflow-auto overscroll-contain rounded-t-3xl bg-stone-50 text-stone-900 shadow-xl backdrop:bg-black/50 sm:my-auto sm:rounded-3xl dark:bg-stone-900 dark:text-stone-100"
      onCancel={(event) => { event.preventDefault(); cancel(); }}
      onKeyDown={(event) => { if (event.key === "Escape") event.stopPropagation(); }}
      onClick={(event) => { if (event.target === event.currentTarget) cancel(); }}
    >
      <div className="sticky top-0 z-10 border-b border-stone-200 bg-stone-50 px-4 pt-3 pb-2 dark:border-stone-800 dark:bg-stone-900">
        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
          <button type="button" onClick={cancel} disabled={saving}
            className="min-h-11 justify-self-start rounded-full px-1 text-sm font-medium text-stone-700 dark:text-stone-300">
            Cancel
          </button>
          <h2 id={titleId} className="text-base font-semibold">Edit recipe</h2>
          <button type="button" onClick={() => void save()} disabled={!dirty || saving}
            className="min-h-11 justify-self-end rounded-full bg-indigo-700 px-5 text-sm font-semibold text-white hover:bg-indigo-800 disabled:opacity-50">
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
        {error && <p role="alert" className="mt-2 text-sm text-red-700 dark:text-red-300">{error}</p>}
      </div>

      <fieldset disabled={saving} className="min-w-0 space-y-5 px-4 pt-3 pb-[calc(env(safe-area-inset-bottom)+1.5rem)]">
        <p className="text-sm leading-relaxed text-stone-600 dark:text-stone-300">
          Changes apply only to this card. Your original note stays the same.
        </p>
        <div className="grid min-w-0 grid-cols-2 gap-3">
          <div className="col-span-2">{detail("title", "Title", "Recipe")}</div>
          <div className="col-span-2">{detail("servings", "Yield", "e.g. 4 servings")}</div>
          {detail("prepTime", "Prep time", "e.g. 10 min")}
          {detail("cookTime", "Cook time", "e.g. 30 min")}
        </div>

        <section>
          <h3 className="font-semibold">Ingredients</h3>
          <p className={HINT}>One per line. Section names are optional.</p>
          {draft.sections.map((section, index) => {
            const update = (patch: Partial<typeof section>) => change({
              sections: draft.sections.map((item, i) => i === index ? { ...item, ...patch } : item),
            });
            return (
              <div key={index} className="mt-3 space-y-2 rounded-2xl bg-amber-50 p-3 ring-1 ring-amber-200 dark:bg-amber-950/30 dark:ring-amber-900/60">
                <div className="flex items-center gap-1">
                  <input type="text" aria-label={`Section ${index + 1} name`} placeholder="Section name"
                    className={`${FIELD} font-semibold`} value={section.heading}
                    onChange={(event) => update({ heading: event.target.value })} />
                  {draft.sections.length > 1 && (
                    <button type="button" className="flex size-11 shrink-0 items-center justify-center text-lg text-stone-600 dark:text-stone-300"
                      aria-label={`Remove section ${index + 1}`}
                      onClick={() => {
                        if (section.lines.trim() && !window.confirm("Remove this section and its ingredients?")) return;
                        change({ sections: draft.sections.filter((_, i) => i !== index) });
                      }}>
                      <TrashIcon />
                    </button>
                  )}
                </div>
                <ListField label={`Ingredients in section ${index + 1}`} value={section.lines}
                  placeholder="Add ingredients" onChange={(lines) => update({ lines })} />
              </div>
            );
          })}
          <button type="button" className="mt-1 min-h-11 px-1 text-sm font-semibold text-indigo-700 dark:text-indigo-300"
            disabled={draft.sections.length >= MAX_RECIPE_LIST_ITEMS}
            onClick={() => change({ sections: [...draft.sections, { heading: "", lines: "" }] })}>
            + Add section
          </button>
        </section>

        <section>
          <h3 className="font-semibold">Instructions</h3>
          <p className={`${HINT} mb-2`}>One step per line. Recall adds the numbers.</p>
          <ListField label="Instructions" value={draft.steps} placeholder="Add instructions" onChange={(steps) => change({ steps })} />
        </section>
        <section>
          <h3 className="font-semibold">Notes</h3>
          <p className={`${HINT} mb-2`}>Optional, one per line.</p>
          <ListField label="Notes" value={draft.notes} placeholder="Tips or variations" onChange={(notes) => change({ notes })} />
        </section>
        <details className="rounded-xl bg-stone-100 px-3 text-sm dark:bg-stone-800">
          <summary className="cursor-pointer py-3 font-semibold">Original recipe note</summary>
          <p className="pb-3 leading-relaxed break-words whitespace-pre-wrap select-text">{body}</p>
        </details>
      </fieldset>
    </dialog>
  );
}
