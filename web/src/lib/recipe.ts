import {
  hasRecipeKeyword,
  parseRecipeState,
  RECIPE_CAPABILITY,
  RECIPE_FAILURE_REASONS,
  validateEditedRecipeCard,
  type EditedRecipeCard,
  type RecipeCard,
  type SavedRecipeCard,
  type RecipeFailureReason,
  type RecipeResponse,
  type RecipeState,
} from "../../../shared/recipe";
import { keywordsError, MAX_CUSTOM_KEYWORDS } from "../../../shared/keywords";
import type { Memory } from "../../../shared/types";
import { ApiError, formatRecipe, getRecipe, saveRecipe } from "../api";
import { applyKeywordInput, type PillInput } from "./keywords";
import { supportsScopedAsk } from "./intelligentRecall";

export { ingredientGroups, recipeDetails } from "../../../shared/recipePresentation";

/** How long to wait after a pending answer before reading the status again. */
export const RECIPE_REFRESH_INTERVAL_MS = 3_000;
/** Automatic status reads per pending card. After that only the user's own refresh reads it again. */
export const MAX_AUTOMATIC_RECIPE_REFRESHES = 20;

/**
 * Whether a `/api/me` response advertises recipe cards. Older servers do not, and neither do malformed capabilities:
 * anything but an array of strings (a non-string or missing entry included) is unsupported.
 */
export function supportsRecipes(me: unknown): boolean {
  const capabilities = (me as { capabilities?: unknown } | null | undefined)?.capabilities;
  if (!Array.isArray(capabilities)) return false;
  let listed = false;
  // Indexed so holes in a sparse array count as malformed entries.
  for (let index = 0; index < capabilities.length; index++) {
    const capability: unknown = capabilities[index];
    if (typeof capability !== "string") return false;
    if (capability === RECIPE_CAPABILITY) listed = true;
  }
  return listed;
}

/** Whether Claude is on, so new cards can be made. Only an explicit `aiEnabled: true` counts. */
function aiEnabled(me: unknown): boolean {
  return (me as { aiEnabled?: unknown } | null | undefined)?.aiEnabled === true;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The reply when it is a valid recipe response for `memoryId`, otherwise null. Requires an object whose `memoryId` is
 * that memory, whose `updatedAt` is a saved timestamp (a nonnegative safe integer), and whose `state` is exactly one of
 * the shared states, cards checked by the shared card validator. Unknown statuses, invalid cards and unknown failure
 * reasons are rejected, never repaired or read as idle. Extra envelope fields from a newer server are ignored.
 */
export function parseRecipeResponse(value: unknown, memoryId: number): RecipeResponse | null {
  if (!isObject(value) || value.memoryId !== memoryId) return null;
  const updatedAt = value.updatedAt;
  if (typeof updatedAt !== "number" || !Number.isSafeInteger(updatedAt) || updatedAt < 0) return null;
  const state = parseRecipeState(value.state);
  if (state?.status === "ready" && value.revision !== undefined) {
    if (typeof value.revision !== "string" || !/^[a-f0-9]{64}$/.test(value.revision)) return null;
    if (value.ingredientHeadings !== undefined) {
      const card = validateEditedRecipeCard({ ...state.card, ingredientHeadings: value.ingredientHeadings });
      if (!card) return null;
      state.card = card;
    }
    return { memoryId, updatedAt, state, revision: value.revision };
  }
  return state ? { memoryId, updatedAt, state } : null;
}

/**
 * A Format recipe reply when it is valid for `memoryId`: 202 with a pending state, or 200 with a ready card. Any other
 * status, or a status that disagrees with the state, is null.
 */
export function parseFormatReply(reply: { status: number; data: unknown }, memoryId: number): RecipeResponse | null {
  const response = parseRecipeResponse(reply.data, memoryId);
  if (!response) return null;
  if (reply.status === 202 && response.state.status === "pending") return response;
  if (reply.status === 200 && response.state.status === "ready") return response;
  return null;
}

const FAILURE_MESSAGES: Record<RecipeFailureReason, string> = {
  not_recipe: "This note doesn't have enough recipe text for a card yet. Add the ingredients and steps, save, then format it again.",
  invalid_reply: "Recall couldn't verify the formatted card against your note. You can try again without editing it.",
  unavailable: "Recipe formatting was temporarily unavailable. Try formatting it again in a little while.",
};

/** What to show for a failed card. A reason this app doesn't know gets a generic message, never the raw value. */
export function recipeFailureMessage(reason: unknown): string {
  return typeof reason === "string" && (RECIPE_FAILURE_REASONS as readonly string[]).includes(reason)
    ? FAILURE_MESSAGES[reason as RecipeFailureReason]
    : "Recall couldn't format this recipe.";
}

export type RecipeProblem =
  | "offline"
  | "signed_out"
  | "changed"
  | "not_found"
  | "outdated"
  | "untagged"
  | "empty_note"
  | "unavailable"
  | "bad_response"
  | "error";

export interface RecipeError {
  problem: RecipeProblem;
  message: string;
  /**
   * What the sheet may offer: `read` checks the status again with a GET (never a Format request), `reopen` reloads the
   * saved note, `none` offers nothing (signed out, or the memory is gone).
   */
  action: "read" | "reopen" | "none";
}

const RECIPE_ERRORS: Record<RecipeProblem, RecipeError> = {
  offline: { problem: "offline", message: "Can't reach Recall right now. Check your connection, then check again.", action: "read" },
  signed_out: { problem: "signed_out", message: "You've been signed out. Sign in again to see this recipe.", action: "none" },
  changed: {
    problem: "changed",
    message: "This note changed since you opened it. Reopen the saved note to see its recipe.",
    action: "reopen",
  },
  not_found: { problem: "not_found", message: "This memory no longer exists.", action: "none" },
  outdated: { problem: "outdated", message: "This memory is marked outdated. Restore it to format the recipe.", action: "read" },
  untagged: { problem: "untagged", message: "Add the Recipe keyword and save to format this note as a recipe.", action: "read" },
  empty_note: { problem: "empty_note", message: "This memory has no text to format as a recipe.", action: "read" },
  unavailable: {
    problem: "unavailable",
    message: "Recipe formatting isn't available right now. Check again in a little while.",
    action: "read",
  },
  bad_response: {
    problem: "bad_response",
    message: "Recall sent a recipe reply this app doesn't understand. Check again, or reload the app.",
    action: "read",
  },
  error: { problem: "error", message: "Couldn't load the recipe. Check again in a moment.", action: "read" },
};

/**
 * What to show when a recipe request fails, in this app's own words: server text is never shown. Nothing here asks
 * to format again; a version conflict asks to reopen the saved note.
 */
export function recipeError(error: unknown): RecipeError {
  if (!(error instanceof ApiError)) return RECIPE_ERRORS.error;
  switch (error.status) {
    case 0:
      return RECIPE_ERRORS.offline;
    case 401:
      return RECIPE_ERRORS.signed_out;
    case 404:
      return RECIPE_ERRORS.not_found;
    case 409:
      switch (error.code) {
        case "changed":
          return RECIPE_ERRORS.changed;
        case "outdated":
          return RECIPE_ERRORS.outdated;
        case "untagged":
          return RECIPE_ERRORS.untagged;
        case "empty_note":
          return RECIPE_ERRORS.empty_note;
        default:
          return RECIPE_ERRORS.error;
      }
    case 429:
    case 502:
    case 503:
    case 504:
      return RECIPE_ERRORS.unavailable;
    default:
      return RECIPE_ERRORS.error;
  }
}

/** Why Format recipe isn't offered, in the order it is checked. */
export type RecipeFormatBlocker =
  /** The server doesn't advertise recipe-v1. */
  | "unsupported"
  /** Claude is off: ready cards can still be read, but no new work is asked for. */
  | "ai_off"
  /** The memory is marked outdated. */
  | "outdated"
  /** The saved custom keywords don't include Recipe. */
  | "untagged"
  /** The saved note is blank. */
  | "empty_note"
  /** The editor has unsaved changes: the card would be of a different text than the one on screen. */
  | "unsaved_changes"
  /** A recipe request is already running. */
  | "busy"
  /** The card state for this saved version isn't known: not read yet, or the last request failed. */
  | "unknown_state"
  /** A card is already pending or ready. */
  | "not_needed";

export interface RecipeFormatInput {
  /** The `/api/me` response. */
  me: unknown;
  /** The saved memory on screen (not the editor's draft). */
  memory: Pick<Memory, "id" | "updatedAt" | "body" | "customKeywords" | "archivedAt">;
  /** The recipe controller's view. */
  view: Pick<RecipeView, "memoryId" | "updatedAt" | "state" | "activity" | "error">;
  /** Whether the editor has unsaved changes. */
  dirty: boolean;
}

/**
 * Why Format recipe can't be offered for this saved memory now, or null when it can: the server supports recipes,
 * Claude is on, the saved memory is active with the Recipe keyword and a nonblank body, the editor is clean, nothing
 * else is running, and the last read of exactly this saved version answered idle or failed without an error since.
 */
export function recipeFormatBlocker({ me, memory, view, dirty }: RecipeFormatInput): RecipeFormatBlocker | null {
  if (!supportsRecipes(me)) return "unsupported";
  if (!aiEnabled(me)) return "ai_off";
  if (typeof memory.archivedAt === "number") return "outdated";
  if (!Array.isArray(memory.customKeywords) || !hasRecipeKeyword(memory.customKeywords)) return "untagged";
  if (typeof memory.body !== "string" || !memory.body.trim()) return "empty_note";
  if (dirty) return "unsaved_changes";
  if (view.activity !== "none") return "busy";
  if (view.memoryId !== memory.id || view.updatedAt !== memory.updatedAt || view.error || !view.state) return "unknown_state";
  if (view.state.status !== "idle" && view.state.status !== "failed") return "not_needed";
  return null;
}

/** Whether Format recipe can be offered now. See `recipeFormatBlocker`. */
export function canFormatRecipe(input: RecipeFormatInput): boolean {
  return recipeFormatBlocker(input) === null;
}

/** The requests the controller makes. Defaults to the session API. */
export interface RecipeClient {
  read(memoryId: number, signal: AbortSignal): Promise<unknown>;
  format(memoryId: number, expectedUpdatedAt: number, signal: AbortSignal): Promise<{ status: number; data: unknown }>;
  save: typeof saveRecipe;
}

/** Timers for automatic refreshes. Defaults to the global `setTimeout`. */
export interface RecipeScheduler {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const apiClient: RecipeClient = {
  read: (memoryId, signal) => getRecipe(memoryId, signal),
  format: (memoryId, expectedUpdatedAt, signal) => formatRecipe(memoryId, expectedUpdatedAt, signal),
  save: saveRecipe,
};

const globalScheduler: RecipeScheduler = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** What the recipe section is looking at. */
export interface RecipeContext {
  /** The saved memory on screen. */
  memoryId: number;
  /** Its saved version. Replies for any other version are never shown. */
  updatedAt: number;
  /** The `/api/me` response: nothing is requested unless it advertises recipe-v1; refreshing also needs Claude on. */
  me: unknown;
  /** Whether the recipe section is on screen. Nothing is requested while it isn't. */
  active: boolean;
}

export interface RecipeView {
  /** The memory and saved version everything below belongs to; null before the first `open`. */
  memoryId: number | null;
  updatedAt: number | null;
  /**
   * The last valid state read for exactly this saved version, or null when not known yet. Cleared by an invalid reply
   * or one for another version; kept, with `error` set, when a request couldn't complete.
   */
  state: RecipeState | null;
  /** Only editable, ready cards have a revision. Old servers still support reading. */
  revision?: string;
  /** The request in flight. Only one runs at a time. */
  activity: "none" | "reading" | "formatting" | "saving";
  /** Why the last request failed. Until a read succeeds, Format recipe isn't offered. */
  error: RecipeError | null;
  /** Automatic status reads made since the card became pending. */
  automaticRefreshes: number;
  /** An automatic status read is scheduled. */
  refreshScheduled: boolean;
  /** Still pending after the last automatic read: only the user's refresh (a read, never new work) checks again. */
  refreshLimitReached: boolean;
}

function freshView(memoryId: number | null, updatedAt: number | null): RecipeView {
  return {
    memoryId,
    updatedAt,
    state: null,
    activity: "none",
    error: null,
    automaticRefreshes: 0,
    refreshScheduled: false,
    refreshLimitReached: false,
  };
}

interface ActiveContext {
  memoryId: number;
  updatedAt: number;
  /** On screen and the server supports recipes. */
  active: boolean;
  aiEnabled: boolean;
}

export interface RecipeControllerOptions {
  /** A confirmed card change, never the initial GET or an unconfirmed save. */
  onChanged?: () => void;
  client?: RecipeClient;
  scheduler?: RecipeScheduler;
  intervalMs?: number;
  maxAutomaticRefreshes?: number;
}

/**
 * The recipe section's requests for one saved memory at a time. Reads the card state when the section is shown;
 * while a card is pending (and Claude is on), reads it again about every 3 seconds, one read at a time, up to 20
 * times. Format recipe sends one POST and is never retried automatically. When the memory, its saved version or
 * visibility changes, the request in flight is aborted, the timer is cleared and any late reply is ignored, so a
 * previous memory's or an older request's reply never replaces a newer one.
 */
export class RecipeController {
  private readonly onChanged: () => void;
  private lastReadyCard: string | null = null;
  private readonly client: RecipeClient;
  private readonly scheduler: RecipeScheduler;
  private readonly intervalMs: number;
  private readonly maxAutomaticRefreshes: number;
  private readonly listeners = new Set<(view: RecipeView) => void>();
  private context: ActiveContext | null = null;
  private view: RecipeView = freshView(null, null);
  /**
   * The status of the last valid reply for the saved version on screen, or null before one. Unlike `view.state`, an
   * invalid reply doesn't clear it, so recovering from one never looks like new work and never resets the refresh budget.
   */
  private lastValidStatus: RecipeState["status"] | null = null;
  /** Bumped whenever the request context changes; replies and timers from an older context are ignored. */
  private generation = 0;
  /** Bumped for every request; only the latest request's reply is applied. */
  private sequence = 0;
  private inflight: AbortController | null = null;
  private timer: { handle: unknown } | null = null;
  private disposed = false;

  constructor(options: RecipeControllerOptions = {}) {
    this.onChanged = options.onChanged ?? (() => {});
    this.client = options.client ?? apiClient;
    this.scheduler = options.scheduler ?? globalScheduler;
    this.intervalMs = options.intervalMs ?? RECIPE_REFRESH_INTERVAL_MS;
    this.maxAutomaticRefreshes = options.maxAutomaticRefreshes ?? MAX_AUTOMATIC_RECIPE_REFRESHES;
  }

  getView(): RecipeView {
    return this.view;
  }

  subscribe(listener: (view: RecipeView) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Shows the recipe for this saved memory. A different memory or saved version starts over from nothing; showing
   * the section again reads the status again. Resolves once that read settles.
   */
  open(next: RecipeContext): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const context: ActiveContext = {
      memoryId: next.memoryId,
      updatedAt: next.updatedAt,
      active: next.active && supportsRecipes(next.me),
      aiEnabled: aiEnabled(next.me),
    };
    const previous = this.context;
    const sameVersion = previous !== null && previous.memoryId === context.memoryId && previous.updatedAt === context.updatedAt;
    this.context = context;
    if (sameVersion && previous.active === context.active) {
      if (previous.aiEnabled !== context.aiEnabled) {
        // Only Claude's availability changed: start or stop refreshing, and leave any request in flight alone.
        this.clearTimer();
        this.update({ refreshScheduled: false });
        this.scheduleRefresh();
      }
      return Promise.resolve();
    }
    this.cancel();
    if (!sameVersion) {
      this.lastValidStatus = null;
      this.lastReadyCard = null;
    }
    this.update(sameVersion ? { activity: "none", refreshScheduled: false } : freshView(context.memoryId, context.updatedAt));
    return context.active ? this.read(false) : Promise.resolve();
  }

  /**
   * Reads the status again now, for the user's refresh or a failed read's retry. Never asks for new work. Ignored while
   * hidden or while another request is running.
   */
  refresh(): Promise<void> {
    if (!this.canRequest()) return Promise.resolve();
    this.clearTimer();
    return this.read(false);
  }

  /**
   * Format recipe: one POST asking for a card of the saved version on screen. Only while shown, with Claude on, nothing
   * else running, no unresolved error, and the card idle or failed; the caller checks the saved memory and the editor
   * with `recipeFormatBlocker` first. A failure is never retried automatically.
   */
  format(): Promise<void> {
    const context = this.context;
    if (!context || !this.canRequest() || !context.aiEnabled || this.view.error) return Promise.resolve();
    const status = this.view.state?.status;
    if (status !== "idle" && status !== "failed") return Promise.resolve();
    this.clearTimer();
    const { signal, isCurrent } = this.begin("formatting", {});
    return this.send(() => this.client.format(context.memoryId, context.updatedAt, signal)).then(
      (reply) => {
        if (isCurrent()) this.accept(parseFormatReply(reply, context.memoryId), context, true);
      },
      (error: unknown) => {
        if (isCurrent()) this.fail(recipeError(error));
      },
    );
  }

  /** Save the revision the editor opened. Errors belong to its draft, leaving the displayed card intact. */
  async save(revision: string, card: EditedRecipeCard): Promise<string | null> {
    const context = this.context;
    const changed = "This recipe changed elsewhere. Copy your corrections, then cancel and reopen the memory.";
    if (!context || !this.canRequest() || this.view.state?.status !== "ready" || this.view.revision !== revision) return changed;
    // Compare canonical cards so field order cannot make a successful save look like a failure.
    const edit = validateEditedRecipeCard(card);
    if (!edit) return "Check the ingredients and instructions before saving.";
    const { signal, isCurrent } = this.begin("saving", {});
    try {
      const data = await this.client.save(context.memoryId, context.updatedAt, revision, edit, signal);
      if (!isCurrent()) return changed;
      const response = parseRecipeResponse(data, context.memoryId);
      if (response?.updatedAt !== context.updatedAt || response.state.status !== "ready" || !response.revision ||
          JSON.stringify(response.state.card) !== JSON.stringify(edit)) {
        return "Couldn't confirm the saved recipe. Your changes are still here. Try saving again.";
      }
      this.accept(response, context, false);
      return null;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 409 || error.status === 404)) return changed;
      return "Couldn't save the recipe. Your changes are still here. Check your connection and try again.";
    } finally {
      if (isCurrent() && this.view.activity === "saving") {
        this.inflight = null;
        this.update({ activity: "none" });
      }
    }
  }

  /** Stops everything for good: aborts the request in flight, clears the timer and ignores any late reply. */
  dispose(): void {
    this.cancel();
    this.disposed = true;
    this.listeners.clear();
  }

  private canRequest(): boolean {
    return !this.disposed && this.context?.active === true && this.inflight === null;
  }

  private read(automatic: boolean): Promise<void> {
    const context = this.context!;
    const { signal, isCurrent } = this.begin("reading", automatic ? { automaticRefreshes: this.view.automaticRefreshes + 1 } : {});
    return this.send(() => this.client.read(context.memoryId, signal)).then(
      (data) => {
        if (isCurrent()) this.accept(parseRecipeResponse(data, context.memoryId), context, false);
      },
      (error: unknown) => {
        if (isCurrent()) this.fail(recipeError(error));
      },
    );
  }

  /** Runs a request, turning a synchronous throw into a rejection. */
  private send<T>(request: () => Promise<T>): Promise<T> {
    try {
      return request();
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private begin(activity: "reading" | "formatting" | "saving", patch: Partial<RecipeView>): { signal: AbortSignal; isCurrent: () => boolean } {
    this.inflight?.abort();
    const controller = new AbortController();
    this.inflight = controller;
    const generation = this.generation;
    const sequence = ++this.sequence;
    this.update({ ...patch, activity, error: null, refreshScheduled: false });
    return {
      signal: controller.signal,
      isCurrent: () => !this.disposed && generation === this.generation && sequence === this.sequence,
    };
  }

  private accept(response: RecipeResponse | null, context: ActiveContext, formatted: boolean): void {
    this.inflight = null;
    if (!response) return this.fail(RECIPE_ERRORS.bad_response, true);
    // A reply for another saved version: the note changed elsewhere (or the reply is stale). Never shown.
    if (response.updatedAt !== context.updatedAt) return this.fail(RECIPE_ERRORS.changed, true);
    const pending = response.state.status === "pending";
    const readyCard = response.state.status === "ready" ? JSON.stringify(response.state.card) : null;
    const changed = readyCard !== null && (
      formatted || (this.lastValidStatus !== null && this.lastValidStatus !== "ready") ||
      (this.lastReadyCard !== null && this.lastReadyCard !== readyCard)
    );
    if (readyCard !== null) this.lastReadyCard = readyCard;
    // Only new work gets a fresh set of automatic refreshes: one just asked for, or a card whose last valid state for
    // this saved version wasn't pending. A new saved version starts at zero in `open`. Pending again after an invalid
    // reply or a failed request is the same work, so the budget it used stays used.
    const restart = pending && (formatted || (this.lastValidStatus !== null && this.lastValidStatus !== "pending"));
    const automaticRefreshes = restart ? 0 : this.view.automaticRefreshes;
    this.lastValidStatus = response.state.status;
    this.update({
      state: response.state,
      revision: response.revision,
      activity: "none",
      error: null,
      automaticRefreshes,
      refreshLimitReached: pending && automaticRefreshes >= this.maxAutomaticRefreshes,
    });
    this.scheduleRefresh();
    if (changed) this.onChanged();
  }

  /**
   * Shows a failed request and stops refreshing. The last valid state stays on screen unless the reply was invalid or
   * the saved version changed, in which case it no longer describes the note.
   */
  private fail(error: RecipeError, invalidReply = false): void {
    this.inflight = null;
    this.clearTimer();
    const clearState = invalidReply || error.problem === "changed";
    this.update({ ...(clearState ? { state: null, revision: undefined } : {}), activity: "none", error, refreshScheduled: false });
  }

  /** Schedules the next automatic read while a card is pending, shown, Claude is on and the limit isn't reached. */
  private scheduleRefresh(): void {
    const context = this.context;
    if (this.disposed || !context?.active || !context.aiEnabled || this.inflight || this.timer) return;
    const view = this.view;
    if (view.state?.status !== "pending" || view.error || view.automaticRefreshes >= this.maxAutomaticRefreshes) return;
    const generation = this.generation;
    const timer = {
      handle: this.scheduler.set(() => {
        if (this.timer !== timer || generation !== this.generation || this.disposed) return;
        this.timer = null;
        if (!this.canRequest() || this.view.state?.status !== "pending") {
          this.update({ refreshScheduled: false });
          return;
        }
        void this.read(true);
      }, this.intervalMs),
    };
    this.timer = timer;
    this.update({ refreshScheduled: true });
  }

  private clearTimer(): void {
    if (!this.timer) return;
    this.scheduler.clear(this.timer.handle);
    this.timer = null;
  }

  private cancel(): void {
    this.generation++;
    this.inflight?.abort();
    this.inflight = null;
    this.clearTimer();
  }

  private update(patch: Partial<RecipeView>): void {
    this.view = { ...this.view, ...patch };
    for (const listener of this.listeners) listener(this.view);
  }
}

/** The view before the controller has opened any memory. */
export function initialRecipeView(): RecipeView {
  return freshView(null, null);
}

/**
 * Whether the memory sheet shows the recipe section: the server advertises recipe-v1 and the saved custom keywords
 * include exactly Recipe. The editor's draft never counts, and nothing is requested while this is false, so untagged
 * memories and older servers cause no recipe requests at all.
 */
export function recipePanelVisible(me: unknown, memory: Pick<Memory, "customKeywords">): boolean {
  return supportsRecipes(me) && Array.isArray(memory.customKeywords) && hasRecipeKeyword(memory.customKeywords);
}

/** Everything the recipe section says, in this app's own words. Server text is never shown. */
export const RECIPE_PANEL_TEXT = {
  checking: "Checking for a recipe card…",
  starting: "Sending this note to be formatted…",
  formatting: "Formatting this recipe…",
  slow: "Still formatting. This is taking longer than usual, so it isn't checked automatically anymore.",
  checkingAgain: "Checking again…",
  pendingAiOff: "Formatting was requested, but it can't run while Claude is off on this server.",
  ready: "Recipe card ready.",
  intro: "Format recipe puts this note's ingredients and steps on an easy-to-follow card. Your note stays as it is.",
  aiOff: "Formatting recipes is unavailable because Claude is off on this server.",
  aiOffCard:
    "Formatting recipes is unavailable because Claude is off on this server. Saving changes to the note's text removes this card.",
  outdated: "This memory is marked outdated. Choose “Not outdated” to format the recipe.",
  blank: "This note has no text to format yet. Type or paste the recipe into the note below, save it, then choose Format recipe.",
  blankPhotoText:
    "This note has no text to format yet. Use “Add to note” under the photo's text to put it in the note, save it, then choose Format recipe.",
  saveFirst: "Save your changes first. Format recipe uses the saved note.",
  savedCard: "You have unsaved changes to the original note.",
  correct: "Something wrong? Correct the original note below, save it, then choose Format recipe again.",
} as const;

export interface RecipePanelInput {
  /** The `/api/me` response. */
  me: unknown;
  /** The saved memory on screen, never the editor's draft. */
  memory: Pick<Memory, "id" | "updatedAt" | "body" | "customKeywords" | "archivedAt" | "photos">;
  /** The recipe controller's view. */
  view: RecipeView;
  /** The editor has unsaved changes. */
  dirty: boolean;
  /** Another sheet action (saving, pinning, a photo…) is running. */
  busy: boolean;
}

export interface RecipePanelModel {
  /** The ready card for exactly the saved version on screen, or null. */
  card: SavedRecipeCard | null;
  /** Progress or outcome for the polite status region. */
  status: string | null;
  /** Work is under way: show a progress indicator beside `status`. */
  progress: boolean;
  /** A failed card's safe reason, or why the last request failed. */
  problem: string | null;
  /** Why formatting isn't offered, and how to correct the original. */
  hints: string[];
  /** Format recipe or Try again: the only actions that send a POST. Null when not offered. */
  format: { label: "Format recipe" | "Try again"; disabled: boolean } | null;
  /** Check again: reads the status with a GET, never new work. Null when not offered. */
  checkAgain: { disabled: boolean } | null;
  /** The saved note changed elsewhere: offer to close it so the saved note can be reopened. */
  reopen: boolean;
  /** Offer a shortcut to the original note's editor. */
  editOriginal: boolean;
}

/** What blocks Format recipe, as a hint; null when nothing needs saying. */
function blockerHint(blocker: RecipeFormatBlocker | null, memory: RecipePanelInput["memory"]): string | null {
  switch (blocker) {
    case "ai_off":
      return RECIPE_PANEL_TEXT.aiOff;
    case "outdated":
      return RECIPE_PANEL_TEXT.outdated;
    case "empty_note": {
      const photos = Array.isArray(memory.photos) ? memory.photos : [];
      const photoText = photos.some((photo) => {
        const text: unknown = (photo as { text?: unknown } | null)?.text;
        return typeof text === "string" && text.trim() !== "";
      });
      return photoText ? RECIPE_PANEL_TEXT.blankPhotoText : RECIPE_PANEL_TEXT.blank;
    }
    case "unsaved_changes":
      return RECIPE_PANEL_TEXT.saveFirst;
    default:
      return null;
  }
}

/**
 * What the recipe section shows for the saved memory on screen. Only Format recipe and Try again send a POST, and only
 * when `recipeFormatBlocker` allows it; they are shown but disabled while the editor is dirty or anything is running.
 * Check again only reads. Nothing the controller holds for another memory or saved version is shown.
 */
export function recipePanelModel({ me, memory, view, dirty, busy }: RecipePanelInput): RecipePanelModel {
  const model: RecipePanelModel = {
    card: null,
    status: null,
    progress: false,
    problem: null,
    hints: [],
    format: null,
    checkAgain: null,
    reopen: false,
    editOriginal: false,
  };
  // Until the controller has opened exactly this saved version, nothing it holds describes the note on screen.
  if (view.memoryId !== memory.id || view.updatedAt !== memory.updatedAt) {
    return { ...model, status: RECIPE_PANEL_TEXT.checking, progress: true };
  }
  const { state, error, activity } = view;
  const ai = aiEnabled(me);
  const archived = typeof memory.archivedAt === "number";
  const blank = typeof memory.body !== "string" || !memory.body.trim();
  const running = activity !== "none";
  model.card = state !== null && state.status === "ready" ? state.card : null;
  model.editOriginal = model.card !== null || (state !== null && state.status === "failed") || blank;

  if (error) {
    model.problem = error.message;
    if (error.action === "read") model.checkAgain = { disabled: running };
    model.reopen = error.action === "reopen";
  } else if (!state) {
    model.status = RECIPE_PANEL_TEXT.checking;
    model.progress = true;
  } else if (state.status === "pending") {
    if (!ai) {
      model.status = RECIPE_PANEL_TEXT.pendingAiOff;
      model.checkAgain = { disabled: running };
    } else if (view.refreshLimitReached || (!view.refreshScheduled && !running)) {
      model.status = running ? RECIPE_PANEL_TEXT.checkingAgain : RECIPE_PANEL_TEXT.slow;
      model.progress = running;
      model.checkAgain = { disabled: running };
    } else {
      model.status = RECIPE_PANEL_TEXT.formatting;
      model.progress = true;
    }
  } else if (state.status === "ready") {
    model.status = RECIPE_PANEL_TEXT.ready;
    if (!view.revision) {
      if (!ai) model.hints.push(RECIPE_PANEL_TEXT.aiOffCard);
      else if (!archived) model.hints.push(RECIPE_PANEL_TEXT.correct);
    }
  } else {
    // Idle or failed: the only states that can be formatted.
    if (state.status === "failed") model.problem = recipeFailureMessage(state.reason);
    if (activity === "formatting") {
      model.status = RECIPE_PANEL_TEXT.starting;
      model.progress = true;
    }
    const blocker = recipeFormatBlocker({ me, memory, view, dirty });
    if (blocker === null || blocker === "unsaved_changes" || blocker === "busy") {
      model.format = { label: state.status === "failed" ? "Try again" : "Format recipe", disabled: blocker !== null || busy };
    }
    const hint = blockerHint(blocker, memory);
    if (hint) model.hints.push(hint);
    else if (state.status !== "failed" && (blocker === null || blocker === "busy")) {
      model.hints.push(RECIPE_PANEL_TEXT.intro);
    }
  }
  // A card on screen while editing describes what is saved, not the draft.
  if (model.card && dirty) model.hints.unshift(RECIPE_PANEL_TEXT.savedCard);
  return model;
}

/**
 * Ticked ingredients: temporary screen state only, never saved, sent or written into the note. Positions, not text,
 * identify them, so of two identical lines only the ticked one counts.
 */
export interface IngredientChecks {
  /** The card the ticks belong to (`recipeCardKey`). Ticks for any other card don't count. */
  key: string | null;
  checked: readonly number[];
}

export const NO_INGREDIENT_CHECKS: IngredientChecks = { key: null, checked: [] };

/** Identifies one card of one saved version of one memory. A new memory, saved version or card starts unticked. */
export function recipeCardKey(memoryId: number, updatedAt: number, card: RecipeCard): string {
  return JSON.stringify([memoryId, updatedAt, card]);
}

export function isIngredientChecked(checks: IngredientChecks, key: string, index: number): boolean {
  return checks.key === key && checks.checked.includes(index);
}

/** Ticks or unticks one ingredient. Ticks left from another card are dropped first. */
export function toggleIngredient(checks: IngredientChecks, key: string, index: number): IngredientChecks {
  const current = checks.key === key ? checks.checked : [];
  return { key, checked: current.includes(index) ? current.filter((entry) => entry !== index) : [...current, index] };
}

/** The display spelling "+ Recipe" adds: one ordinary custom keyword, like any typed one. */
export const RECIPE_KEYWORD = "Recipe";

/**
 * What Remember says about the Recipe keyword, in this app's own words. Nothing promises a ready card: a save may
 * still be waiting on this phone, and the card is only made once the note has reached Recall.
 */
export const RECIPE_CAPTURE_TEXT = {
  text: "Recipe asks Claude for one more pass over this note's text: after the note syncs, Claude formats a copy as a recipe card. Your original note stays as you wrote it.",
  needsText: "Recipe cards are made from saved note text, so a photo alone isn't formatted. Add the recipe's text to the note to format it.",
} as const;

export interface RecipeCaptureInput {
  /** The `/api/me` response, or null when it couldn't be read. */
  me: unknown;
  /** The note text in the form. */
  body: string;
  /** The form has a photo, or one being prepared. */
  hasPhotos: boolean;
  /** The keyword pills and the unfinished keyword text, exactly as in the form. */
  pills: PillInput;
  /** A save is uploading. */
  saving: boolean;
}

export interface RecipeCaptureModel {
  /**
   * The keywords Save would commit now: the pills plus valid unfinished text. While that text is invalid Save is
   * blocked, so only the pills count until it is fixed.
   */
  keywords: string[];
  /** The pills after "+ Recipe" (the unfinished text kept as it is), or null when the quick action isn't offered. */
  quickAdd: PillInput | null;
  /** What to say under Keywords, or null. */
  hint: string | null;
}

/**
 * Remember's Recipe quick action and explanation. Both need a server that advertises recipe-v1 with Claude on;
 * otherwise Recipe is an ordinary keyword and nothing is said about formatting.
 *
 * "+ Recipe" is offered for a draft with note text when Recipe isn't already among the keywords Save would commit
 * (any spelling, typed or selected), the unfinished keyword text is valid, there is room for one more keyword, and no
 * save is uploading. It only appends a pill: unfinished text stays in the input, no keyword is displaced, and the
 * result still passes the shared keyword rules. It never sends anything.
 *
 * The hint appears while those committed keywords include Recipe: for a note with text it explains the extra Claude
 * pass; for a photo with no text, that formatting needs note text.
 */
export function recipeCaptureModel({ me, body, hasPhotos, pills, saving }: RecipeCaptureInput): RecipeCaptureModel {
  // Exactly what Save does first. A failure keeps the text in `input`, and Save stops there.
  const committed = applyKeywordInput(pills.keywords, pills.input, true);
  const keywords = committed.keywords;
  const unfinishedValid = committed.input === "";
  const tagged = hasRecipeKeyword(keywords);
  const formats = supportsRecipes(me) && aiEnabled(me);
  const text = typeof body === "string" && body.trim() !== "";

  let hint: string | null = null;
  if (formats && tagged) hint = text ? RECIPE_CAPTURE_TEXT.text : hasPhotos ? RECIPE_CAPTURE_TEXT.needsText : null;

  let quickAdd: PillInput | null = null;
  if (formats && text && !saving && unfinishedValid && !tagged && keywords.length < MAX_CUSTOM_KEYWORDS) {
    const next: PillInput = { keywords: [...pills.keywords, RECIPE_KEYWORD], input: pills.input };
    // The whole form as Save would see it must still follow the shared rules, so nothing is dropped or blocked.
    if (keywordsError([...next.keywords, ...next.input.split(",")]) === null) quickAdd = next;
  }
  return { keywords, quickAdd, hint };
}

/** What the Claude section of Settings says is sent, in this app's own words. */
export const CLAUDE_SETTINGS_TEXT = {
  uses: "Ask and auto-tagging use",
  usesWithRecipes: "Ask, auto-tagging and recipe cards use",
  ask: "A question sends Claude up to 50 of your notes, the best matches first.",
  scopedAsk: "A signed-in web question sends Claude at most 50 current notes within the selected collection, category or Pinned filters. Combined filters narrow the scope together. With no filters, it uses all current memories. Small scopes are sent in full; larger scopes use the best matches. Show outdated changes browsing only.",
  webCorrections: "Signed-in web questions use saved manual recipe corrections as the current recipe facts. Siri Shortcuts still ask across current memories using the original notes, without web filters or manual recipe corrections; spoken responses are unchanged.",
  tagging: "Each new note is sent once to be tagged.",
  taggingAndRecipes:
    "Each new note is sent to be tagged. A new note saved with the Recipe keyword is sent one more time, text only, so Claude can format a copy as a recipe card. Your note stays as you wrote it.",
  earlierRecipes:
    "Notes you saved before aren’t formatted automatically. To format one, open it, add the Recipe keyword, save, then choose Format recipe. Each Format recipe or Try again sends its text once more.",
} as const;

export interface ClaudeSettingsCopy {
  /** Precedes the model name: "… use {model}." */
  uses: string;
  /** Paragraphs saying what is sent to Claude. */
  sending: string[];
}

/**
 * The Claude section's explanation while Claude is on. A server with recipe-v1 also explains the extra text-only
 * call for notes saved with Recipe, how to format an earlier note, and that earlier notes aren't formatted by
 * themselves. Scoped servers also disclose current-note limits and the unchanged Shortcuts boundary.
 * Older servers keep the original copy.
 */
export function claudeSettingsCopy(me: unknown): ClaudeSettingsCopy {
  const text = CLAUDE_SETTINGS_TEXT;
  const scoped = supportsScopedAsk(me);
  const ask = scoped ? text.scopedAsk : text.ask;
  const boundary = scoped ? [text.webCorrections] : [];
  if (!supportsRecipes(me)) return { uses: text.uses, sending: [`${ask} ${text.tagging}`, ...boundary] };
  return { uses: text.usesWithRecipes, sending: [`${ask} ${text.taggingAndRecipes}`, text.earlierRecipes, ...boundary] };
}

/**
 * The usage line's count of `enrich` calls. Recipe formatting is recorded under the same kind as tagging, so on a
 * server with recipe-v1 the count is of note processing calls, not of notes tagged. The count itself is unchanged.
 */
export function enrichmentUsagePart(count: number, me: unknown): string {
  const [one, many] = supportsRecipes(me)
    ? (["note processing call", "note processing calls"] as const)
    : (["note tagged", "notes tagged"] as const);
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}
