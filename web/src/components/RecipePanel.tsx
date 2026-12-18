import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { SavedRecipeCard } from "../../../shared/recipe";
import type { Memory } from "../../../shared/types";
import { RecipeEditor } from "./RecipeEditor";
import {
  ingredientGroups,
  initialRecipeView,
  isIngredientChecked,
  NO_INGREDIENT_CHECKS,
  RecipeController,
  recipeCardKey,
  recipeDetails,
  recipeFormatBlocker,
  recipePanelModel,
  toggleIngredient,
  type IngredientChecks,
  type RecipeView,
} from "../lib/recipe";

const SECONDARY_BUTTON =
  "min-h-11 rounded-full bg-white px-4 text-sm font-semibold text-indigo-800 ring-1 ring-indigo-200 hover:bg-indigo-50 disabled:opacity-50 dark:bg-stone-900 dark:text-indigo-200 dark:ring-indigo-800 dark:hover:bg-stone-800";

/**
 * The recipe section of a memory tagged Recipe, shown before the original note. Mounted only while the saved memory
 * has the Recipe keyword on a server with recipe-v1 (`recipePanelVisible`). It reads and asks for cards of the saved
 * memory only, through task 07's controller, and never touches the editor: the card, ticks, refreshes and errors live
 * here, so the note's text, keywords and photos are only ever changed by the sheet's own Save.
 */
export function RecipePanel({
  me,
  memory,
  dirty,
  busy,
  onEditOriginal,
  onEditedChange,
  onChanged,
  onReopen,
}: {
  /** The `/api/me` response. */
  me: unknown;
  /** The saved memory, never the editor's draft. */
  memory: Memory;
  /** The editor has unsaved changes. */
  dirty: boolean;
  /** Another sheet action is running. */
  busy: boolean;
  /** Moves to the original note's editor. */
  onEditOriginal: () => void;
  /** Protect saved corrections when the original note or Recipe keyword is changed. */
  onEditedChange: (edited: boolean) => void;
  /** Refresh list previews and invalidate any answer after a confirmed card change. */
  onChanged: () => void;
  /** Closes the sheet (with discard protection) so the saved note can be reopened. */
  onReopen: () => void;
}) {
  const id = useId();
  const controller = useRef<RecipeController | null>(null);
  const [view, setView] = useState<RecipeView>(initialRecipeView);
  const [checks, setChecks] = useState<IngredientChecks>(NO_INGREDIENT_CHECKS);
  const [editor, setEditor] = useState<{ card: SavedRecipeCard; revision: string } | null>(null);
  const changed = useRef(onChanged);
  useEffect(() => { changed.current = onChanged; }, [onChanged]);

  // One controller per mounted panel. Unmounting aborts the read in flight, clears the refresh timer and ignores any
  // late reply.
  useEffect(() => {
    const instance = new RecipeController({ onChanged: () => changed.current() });
    controller.current = instance;
    const unsubscribe = instance.subscribe(setView);
    return () => {
      unsubscribe();
      instance.dispose();
      if (controller.current === instance) controller.current = null;
    };
  }, []);

  // Follows the saved memory only. A new saved version aborts the old request and timer and starts over.
  useEffect(() => {
    void controller.current?.open({ memoryId: memory.id, updatedAt: memory.updatedAt, me, active: true });
  }, [memory.id, memory.updatedAt, me]);

  const model = recipePanelModel({ me, memory, view, dirty, busy });
  const card = model.card;
  const edited = card?.ingredientHeadings !== undefined;
  const revision = view.revision;
  useEffect(() => { onEditedChange(edited); }, [edited, onEditedChange]);
  const cardKey = card ? recipeCardKey(memory.id, memory.updatedAt, card) : null;
  const details = card ? recipeDetails(card) : [];
  const groups = useMemo(() => (card ? ingredientGroups(card, memory.body) : []), [card, memory.body]);

  const format = () => {
    const instance = controller.current;
    if (!instance || busy) return;
    // Checked again at the click against the controller's latest view and the saved memory, never the draft.
    if (recipeFormatBlocker({ me, memory, view: instance.getView(), dirty }) !== null) return;
    void instance.format();
  };

  const checkAgain = () => void controller.current?.refresh();

  const toggle = (index: number) => {
    if (cardKey) setChecks((previous) => toggleIngredient(previous, cardKey, index));
  };

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="mt-3 min-w-0 rounded-2xl bg-amber-50 px-4 py-3 text-stone-900 ring-1 ring-amber-200 dark:bg-amber-950/30 dark:text-stone-100 dark:ring-amber-900/60"
    >
      <div className="flex items-start justify-between gap-2">
        <h3 id={`${id}-title`} className="min-w-0 self-center text-lg leading-snug font-semibold break-words">
          {card?.title || "Recipe"}
        </h3>
        {card && revision && memory.archivedAt === null && (
          <button type="button" className={`${SECONDARY_BUTTON} shrink-0`}
            disabled={busy || dirty || view.activity !== "none" || !!view.error}
            onClick={() => setEditor({ card, revision })}>
            Edit recipe
          </button>
        )}
      </div>

      <div role="status" aria-live="polite" className="text-sm leading-relaxed">
        {model.status && (
          <p className={card ? "sr-only" : "mt-1 flex items-center gap-2 text-stone-700 dark:text-stone-300"}>
            {model.progress && (
              <span
                aria-hidden="true"
                className="inline-block size-4 shrink-0 animate-spin rounded-full border-2 border-indigo-600 border-t-transparent dark:border-indigo-300 dark:border-t-transparent"
              />
            )}
            {model.status}
          </p>
        )}
        {model.problem && <p className="mt-1 text-amber-900 dark:text-amber-200">{model.problem}</p>}
      </div>

      {card && (
        <div className="min-w-0">
          {edited && <p className="mt-1 text-xs text-stone-500 dark:text-stone-400">Edited recipe · original note below</p>}
          {details.length > 0 && (
            <dl className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm leading-relaxed">
              {details.map(([label, value]) => (
                <div key={label} className="min-w-0 break-words">
                  <dt className="inline font-semibold text-stone-600 dark:text-stone-300">{label}:</dt>{" "}
                  <dd className="inline">{value}</dd>
                </div>
              ))}
            </dl>
          )}

          <fieldset className="mt-4 min-w-0">
            <legend className="text-base font-semibold">Ingredients</legend>
            <p className="text-xs text-stone-500 dark:text-stone-400">Ticks are only for now and aren't saved.</p>
            {groups.map(({ heading, start, ingredients }) => (
              <div key={start}>
                {heading && (
                  <h4 id={`${id}-group-${start}`} className="mt-4 text-sm font-semibold break-words text-amber-900 dark:text-amber-200">
                    {heading}
                  </h4>
                )}
                <ul
                  aria-labelledby={heading ? `${id}-group-${start}` : undefined}
                  className="mt-1 divide-y divide-amber-200/70 dark:divide-amber-900/50"
                >
                  {ingredients.map((ingredient, offset) => {
                    const index = start + offset;
                    const checked = cardKey !== null && isIngredientChecked(checks, cardKey, index);
                    return (
                      <li key={index}>
                        <label className="flex min-h-11 cursor-pointer items-start gap-3 py-2">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggle(index)}
                            className="mt-0.5 size-6 shrink-0 cursor-pointer accent-indigo-700 dark:accent-indigo-400"
                          />
                          <span
                            className={`min-w-0 flex-1 text-base leading-relaxed break-words whitespace-pre-wrap ${
                              checked ? "text-stone-500 line-through dark:text-stone-400" : ""
                            }`}
                          >
                            {ingredient}
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </fieldset>

          <h4 className="mt-4 text-base font-semibold">Instructions</h4>
          <ol className="mt-1 list-decimal space-y-3 pl-7 text-base leading-relaxed marker:font-semibold marker:text-stone-500 dark:marker:text-stone-400">
            {card.steps.map((step, index) => (
              <li key={index} className="min-w-0 pl-1 break-words whitespace-pre-wrap">
                {step}
              </li>
            ))}
          </ol>

          {card.notes.length > 0 && (
            <>
              <h4 className="mt-4 text-base font-semibold">Notes</h4>
              <ul className="mt-1 list-disc space-y-2 pl-7 text-base leading-relaxed">
                {card.notes.map((note, index) => (
                  <li key={index} className="min-w-0 break-words whitespace-pre-wrap">
                    {note}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}

      {model.hints.map((hint) => (
        <p key={hint} className="mt-3 text-sm leading-relaxed text-stone-600 dark:text-stone-300">
          {hint}
        </p>
      ))}
      {edited && (
        <p className="mt-4 text-sm leading-relaxed text-stone-600 dark:text-stone-300">
          Changing the original text or removing the Recipe keyword will clear this card and your edits.
        </p>
      )}

      {(model.format || model.checkAgain || model.reopen || model.editOriginal) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {model.format && (
            <button
              type="button"
              onClick={format}
              disabled={model.format.disabled}
              className="min-h-11 rounded-full bg-indigo-700 px-5 text-sm font-semibold text-white hover:bg-indigo-800 disabled:opacity-50"
            >
              {view.activity === "formatting" ? "Formatting…" : model.format.label}
            </button>
          )}
          {model.checkAgain && (
            <button type="button" onClick={checkAgain} disabled={model.checkAgain.disabled} className={SECONDARY_BUTTON}>
              Check again
            </button>
          )}
          {model.reopen && (
            <button type="button" onClick={onReopen} disabled={busy} className={SECONDARY_BUTTON}>
              Close note
            </button>
          )}
          {model.editOriginal && (
            <button type="button" onClick={onEditOriginal} className={SECONDARY_BUTTON}>
              Edit original note
            </button>
          )}
        </div>
      )}
      {editor && (
        <RecipeEditor
          card={editor.card}
          body={memory.body}
          onSave={(edit) => controller.current?.save(editor.revision, edit) ?? Promise.resolve("Reopen this recipe to edit it.")}
          onClose={() => setEditor(null)}
        />
      )}
    </section>
  );
}
