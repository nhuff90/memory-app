import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_CUSTOM_KEYWORDS } from "../../../shared/keywords";
import type { RecipeCard, RecipeState } from "../../../shared/recipe";
import { ApiError, formatRecipe, getRecipe, onUnauthorized } from "../api";
import { applyKeywordInput, type PillInput } from "./keywords";
import { prepareRecipeEdit, recipeDraft } from "./recipeEdit";
import { recallContextKey } from "./intelligentRecall";
import {
  canFormatRecipe,
  CLAUDE_SETTINGS_TEXT,
  claudeSettingsCopy,
  enrichmentUsagePart,
  ingredientGroups,
  initialRecipeView,
  isIngredientChecked,
  MAX_AUTOMATIC_RECIPE_REFRESHES,
  NO_INGREDIENT_CHECKS,
  parseFormatReply,
  parseRecipeResponse,
  RECIPE_CAPTURE_TEXT,
  RECIPE_KEYWORD,
  RECIPE_PANEL_TEXT,
  RECIPE_REFRESH_INTERVAL_MS,
  recipeCaptureModel,
  recipeCardKey,
  RecipeController,
  recipeDetails,
  recipeError,
  recipeFailureMessage,
  recipeFormatBlocker,
  recipePanelModel,
  recipePanelVisible,
  supportsRecipes,
  toggleIngredient,
  type RecipeCaptureInput,
  type RecipeContext,
  type RecipeFormatInput,
  type RecipePanelInput,
  type RecipeScheduler,
  type RecipeView,
} from "./recipe";

const card: RecipeCard = {
  title: "Pancakes",
  servings: "4",
  prepTime: "10 min",
  cookTime: "",
  ingredients: ["1½ cups flour", "2 eggs", "1 cup milk"],
  steps: ["Whisk everything together.", "Cook on a hot griddle at 375°F."],
  notes: [],
};

const ME = {
  aiEnabled: true,
  model: "claude",
  photoCaptions: false,
  counts: { memories: 1, photos: 0 },
  capabilities: ["keyword-capture", "keyword-rename", "photo-text", "recipe-v1"],
};
const ME_AI_OFF = { ...ME, aiEnabled: false, model: null };
const LEGACY_ME = { aiEnabled: true, model: "claude", photoCaptions: false, counts: { memories: 1, photos: 0 } };
/** A capability list with a hole: index 0 is missing. */
const SPARSE_CAPABILITIES: unknown[] = [];
SPARSE_CAPABILITIES[1] = "recipe-v1";
/** `/api/me` responses whose capabilities list recipe-v1 but are malformed, so recipes are unsupported. */
const MALFORMED_CAPABILITY_MES = [
  { ...ME, capabilities: [1, null, "recipe-v1"] },
  { ...ME, capabilities: ["recipe-v1", { name: "recipe-v1" }] },
  { ...ME, capabilities: ["recipe-v1", ["recipe-v1"]] },
  { ...ME, capabilities: ["recipe-v1", undefined] },
  { ...ME, capabilities: ["recipe-v1", true] },
  { ...ME, capabilities: SPARSE_CAPABILITIES },
];

const MEMORY_ID = 7;
const SAVED_AT = 1_700_000_000_000;

const reply = (state: unknown, overrides: Record<string, unknown> = {}) => ({ memoryId: MEMORY_ID, updatedAt: SAVED_AT, state, ...overrides });
const IDLE = { status: "idle" };
const PENDING = { status: "pending" };
const READY = { status: "ready", card };
const failed = (reason: string) => ({ status: "failed", reason });

interface FetchCall {
  path: string;
  method: string;
  body: unknown;
  init: RequestInit;
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fake server: every request is recorded and answered by `handler`. A thrown error is a network failure. */
function fakeFetch(handler: (call: FetchCall, index: number) => Response | Promise<Response>) {
  const calls: FetchCall[] = [];
  const fetch = vi.fn((path: string, init: RequestInit = {}) => {
    const call: FetchCall = { path, method: init.method ?? "GET", body: init.body, init };
    calls.push(call);
    const index = calls.length - 1;
    return Promise.resolve().then(() => handler(call, index));
  });
  vi.stubGlobal("fetch", fetch);
  return { calls, fetch, methods: () => calls.map((call) => call.method) };
}

/** Answers in order; the last answer repeats. */
const script =
  (...answers: ((call: FetchCall) => Response | Promise<Response>)[]) =>
  (call: FetchCall, index: number) =>
    answers[Math.min(index, answers.length - 1)]!(call);

const offline = (): Response => {
  throw new TypeError("Failed to fetch");
};

/** A reply that only settles when the request is aborted, like a real fetch. */
const untilAborted = (call: FetchCall) =>
  new Promise<Response>((_resolve, reject) => {
    const abort = () => reject(new DOMException("The operation was aborted.", "AbortError"));
    if (call.init.signal?.aborted) abort();
    call.init.signal?.addEventListener("abort", abort);
  });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** An injected scheduler the test fires by hand. */
function manualScheduler() {
  const timers: { callback: () => void; ms: number; cleared: boolean; fired: boolean }[] = [];
  const scheduler: RecipeScheduler = {
    set: (callback, ms) => {
      const timer = { callback, ms, cleared: false, fired: false };
      timers.push(timer);
      return timer;
    },
    clear: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  };
  const live = () => timers.filter((timer) => !timer.cleared && !timer.fired);
  return {
    scheduler,
    timers,
    live,
    fire() {
      const timer = live()[0];
      if (!timer) throw new Error("No refresh is scheduled.");
      timer.fired = true;
      timer.callback();
    },
  };
}

/** Lets fake fetches and response parsing finish. */
const settle = async () => {
  for (let turn = 0; turn < 3; turn++) await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

const context = (overrides: Partial<RecipeContext> = {}): RecipeContext => ({
  memoryId: MEMORY_ID,
  updatedAt: SAVED_AT,
  me: ME,
  active: true,
  ...overrides,
});

const controllers: RecipeController[] = [];
function setup(handler: (call: FetchCall, index: number) => Response | Promise<Response>) {
  const server = fakeFetch(handler);
  const timers = manualScheduler();
  const controller = new RecipeController({ scheduler: timers.scheduler });
  controllers.push(controller);
  return { server, timers, controller };
}

afterEach(() => {
  for (const controller of controllers.splice(0)) controller.dispose();
  onUnauthorized(() => {});
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("supportsRecipes", () => {
  it("is false for older servers and missing or malformed capabilities", () => {
    for (const me of [null, undefined, "recipe-v1", 42, [], {}, LEGACY_ME, { ...ME, capabilities: "recipe-v1" }, { ...ME, capabilities: null }]) {
      expect(supportsRecipes(me)).toBe(false);
    }
    expect(supportsRecipes({ ...ME, capabilities: ["photo-text", "keyword-rename"] })).toBe(false);
    expect(supportsRecipes({ ...ME, capabilities: ["recipe-v2", "Recipe-v1", " recipe-v1"] })).toBe(false);
    expect(supportsRecipes({ ...ME, capabilities: { 0: "recipe-v1", length: 1 } })).toBe(false);
  });

  it("is false when the list has a non-string or missing entry, even beside recipe-v1", () => {
    for (const me of MALFORMED_CAPABILITY_MES) expect(supportsRecipes(me)).toBe(false);
  });

  it("is true when an array of strings lists recipe-v1, whether or not Claude is on", () => {
    expect(supportsRecipes(ME)).toBe(true);
    expect(supportsRecipes(ME_AI_OFF)).toBe(true);
    expect(supportsRecipes({ capabilities: ["recipe-v1"] })).toBe(true);
    expect(supportsRecipes({ capabilities: ["", "recipe-v1", "recipe-v1"] })).toBe(true);
  });
});

describe("parseRecipeResponse", () => {
  it("accepts every valid state for the requested memory", () => {
    expect(parseRecipeResponse(reply(IDLE), MEMORY_ID)).toEqual({ memoryId: MEMORY_ID, updatedAt: SAVED_AT, state: IDLE });
    expect(parseRecipeResponse(reply(PENDING), MEMORY_ID)).toEqual({ memoryId: MEMORY_ID, updatedAt: SAVED_AT, state: PENDING });
    expect(parseRecipeResponse(reply(READY), MEMORY_ID)).toEqual({ memoryId: MEMORY_ID, updatedAt: SAVED_AT, state: READY });
    for (const reason of ["not_recipe", "invalid_reply", "unavailable"]) {
      expect(parseRecipeResponse(reply(failed(reason)), MEMORY_ID)?.state).toEqual(failed(reason));
    }
    expect(parseRecipeResponse(reply(IDLE, { updatedAt: 0 }), MEMORY_ID)?.updatedAt).toBe(0);
  });

  it("ignores extra envelope fields from a newer server", () => {
    expect(parseRecipeResponse({ ...reply(READY), model: "claude" }, MEMORY_ID)).toEqual({ memoryId: MEMORY_ID, updatedAt: SAVED_AT, state: READY });
  });

  it("rejects malformed envelopes, another memory and bad saved timestamps", () => {
    for (const value of [
      null,
      undefined,
      "ready",
      42,
      [reply(READY)],
      {},
      // The bare state, without the envelope.
      READY,
      { status: "ready", card },
      { memoryId: MEMORY_ID, state: READY },
      { updatedAt: SAVED_AT, state: READY },
      { memoryId: MEMORY_ID, updatedAt: SAVED_AT },
      reply(READY, { memoryId: 8 }),
      reply(READY, { memoryId: "7" }),
      reply(READY, { updatedAt: String(SAVED_AT) }),
      reply(READY, { updatedAt: -1 }),
      reply(READY, { updatedAt: 1.5 }),
      reply(READY, { updatedAt: Number.NaN }),
      reply(READY, { updatedAt: null }),
    ]) {
      expect(parseRecipeResponse(value, MEMORY_ID)).toBeNull();
    }
  });

  it("rejects unknown statuses, invalid cards and unknown failure reasons", () => {
    for (const state of [
      null,
      "ready",
      {},
      { status: "queued" },
      { status: "processing" },
      { status: "READY", card },
      { status: "idle", card },
      { status: "pending", reason: "unavailable" },
      { status: "ready" },
      { status: "ready", card: null },
      { status: "ready", card: { ...card, ingredients: [] } },
      { status: "ready", card: { ...card, steps: ["  "] } },
      { status: "ready", card: { ...card, extra: "x" } },
      { status: "ready", card: { title: "Pancakes" } },
      { status: "ready", card: { ...card, notes: [1] } },
      { status: "ready", card: { ...card, title: "x".repeat(20_001) } },
      { status: "failed" },
      failed("timeout"),
      failed("Error: 500 from upstream"),
      { status: "failed", reason: "unavailable", message: "raw model output" },
    ]) {
      expect(parseRecipeResponse(reply(state), MEMORY_ID)).toBeNull();
    }
  });
});

describe("parseFormatReply", () => {
  it("accepts 202 with pending and 200 with a ready card", () => {
    expect(parseFormatReply({ status: 202, data: reply(PENDING) }, MEMORY_ID)?.state).toEqual(PENDING);
    expect(parseFormatReply({ status: 200, data: reply(READY) }, MEMORY_ID)?.state).toEqual(READY);
  });

  it("rejects other statuses, other states, and a status that disagrees with the state", () => {
    expect(parseFormatReply({ status: 200, data: reply(PENDING) }, MEMORY_ID)).toBeNull();
    expect(parseFormatReply({ status: 202, data: reply(READY) }, MEMORY_ID)).toBeNull();
    expect(parseFormatReply({ status: 200, data: reply(IDLE) }, MEMORY_ID)).toBeNull();
    expect(parseFormatReply({ status: 200, data: reply(failed("unavailable")) }, MEMORY_ID)).toBeNull();
    expect(parseFormatReply({ status: 201, data: reply(PENDING) }, MEMORY_ID)).toBeNull();
    expect(parseFormatReply({ status: 204, data: undefined }, MEMORY_ID)).toBeNull();
    expect(parseFormatReply({ status: 202, data: reply(PENDING, { memoryId: 8 }) }, MEMORY_ID)).toBeNull();
    expect(parseFormatReply({ status: 202, data: { status: "pending" } }, MEMORY_ID)).toBeNull();
  });
});

describe("recipeFailureMessage", () => {
  it("has distinct copy for incomplete recipe text, invalid output and temporary unavailability", () => {
    const messages = ["not_recipe", "invalid_reply", "unavailable"].map(recipeFailureMessage);
    expect(new Set(messages).size).toBe(3);
    expect(messages[0]).toMatch(/ingredients and steps/);
    expect(messages[1]).toMatch(/try again without editing/i);
    expect(messages[2]).toMatch(/temporarily unavailable/);
  });

  it("never echoes an unknown reason", () => {
    for (const reason of ["timeout", "constructor", "toString", "", null, 42, { reason: "x" }]) {
      const message = recipeFailureMessage(reason);
      expect(message).toBe("Recall couldn't format this recipe.");
    }
  });
});

describe("recipeError", () => {
  it("maps failures to the app's own copy and actions, never offering to format again", () => {
    const cases: [unknown, string, string][] = [
      [new ApiError(0, "offline", "Can't reach Recall right now."), "offline", "read"],
      [new ApiError(401, "unauthorized", "Please log in."), "signed_out", "none"],
      [new ApiError(404, "not_found", "Not found."), "not_found", "none"],
      [new ApiError(409, "changed", "This memory changed since it was opened."), "changed", "reopen"],
      [new ApiError(409, "outdated", "Restore it."), "outdated", "read"],
      [new ApiError(409, "untagged", "Add the Recipe keyword."), "untagged", "read"],
      [new ApiError(409, "empty_note", "No text."), "empty_note", "read"],
      [new ApiError(409, "something_new", "Raw server text"), "error", "read"],
      [new ApiError(503, "recipe_unavailable", "Formatting recipes isn't available."), "unavailable", "read"],
      [new ApiError(502, "error", "Bad gateway"), "unavailable", "read"],
      [new ApiError(500, "error", "Internal stack trace"), "error", "read"],
      [new Error("boom"), "error", "read"],
      ["boom", "error", "read"],
    ];
    for (const [error, problem, action] of cases) {
      const result = recipeError(error);
      expect(result).toMatchObject({ problem, action });
      expect(result.message).not.toMatch(/Raw server text|stack trace|boom/);
    }
    expect(recipeError(new ApiError(409, "changed", "x")).message).toMatch(/Reopen the saved note/);
  });
});

describe("recipeFormatBlocker", () => {
  const memory = { id: MEMORY_ID, updatedAt: SAVED_AT, body: "Pancakes\n1½ cups flour", customKeywords: ["Breakfast", "Recipe"], archivedAt: null };
  const view: RecipeFormatInput["view"] = { memoryId: MEMORY_ID, updatedAt: SAVED_AT, state: { status: "idle" }, activity: "none", error: null };
  const input = (overrides: Partial<RecipeFormatInput> = {}): RecipeFormatInput => ({ me: ME, memory, view, dirty: false, ...overrides });

  it("allows formatting an eligible idle or failed card", () => {
    expect(recipeFormatBlocker(input())).toBeNull();
    expect(canFormatRecipe(input())).toBe(true);
    for (const reason of ["not_recipe", "invalid_reply", "unavailable"] as const) {
      expect(recipeFormatBlocker(input({ view: { ...view, state: { status: "failed", reason } } }))).toBeNull();
    }
    // Any display spelling of the Recipe keyword counts.
    for (const keyword of ["recipe", "RECIPE", " Recipe "]) {
      expect(recipeFormatBlocker(input({ memory: { ...memory, customKeywords: [keyword] } }))).toBeNull();
    }
  });

  it("needs recipe-v1 and aiEnabled === true", () => {
    expect(recipeFormatBlocker(input({ me: LEGACY_ME }))).toBe("unsupported");
    expect(recipeFormatBlocker(input({ me: { ...ME, capabilities: "recipe-v1" } }))).toBe("unsupported");
    expect(recipeFormatBlocker(input({ me: null }))).toBe("unsupported");
    for (const me of MALFORMED_CAPABILITY_MES) {
      expect(recipeFormatBlocker(input({ me }))).toBe("unsupported");
      expect(canFormatRecipe(input({ me }))).toBe(false);
    }
    for (const aiEnabled of [false, undefined, null, "true", 1]) {
      expect(recipeFormatBlocker(input({ me: { ...ME, aiEnabled } }))).toBe("ai_off");
    }
  });

  it("needs an active memory with the saved Recipe keyword and a nonblank saved body", () => {
    expect(recipeFormatBlocker(input({ memory: { ...memory, archivedAt: SAVED_AT } }))).toBe("outdated");
    for (const customKeywords of [[], ["recipes"], ["family recipe"], ["#recipe"], ["Breakfast"]]) {
      expect(recipeFormatBlocker(input({ memory: { ...memory, customKeywords } }))).toBe("untagged");
    }
    for (const body of ["", "   ", "\n\t"]) {
      expect(recipeFormatBlocker(input({ memory: { ...memory, body } }))).toBe("empty_note");
    }
  });

  it("refuses while the editor is dirty or another request runs", () => {
    expect(recipeFormatBlocker(input({ dirty: true }))).toBe("unsaved_changes");
    expect(recipeFormatBlocker(input({ view: { ...view, activity: "reading" } }))).toBe("busy");
    expect(recipeFormatBlocker(input({ view: { ...view, activity: "formatting" } }))).toBe("busy");
  });

  it("refuses when the state isn't known for exactly this saved version, or after an error", () => {
    expect(recipeFormatBlocker(input({ view: { ...view, state: null } }))).toBe("unknown_state");
    expect(recipeFormatBlocker(input({ view: { ...view, memoryId: 8 } }))).toBe("unknown_state");
    expect(recipeFormatBlocker(input({ view: { ...view, updatedAt: SAVED_AT - 1 } }))).toBe("unknown_state");
    expect(recipeFormatBlocker(input({ view: { ...view, memoryId: null, updatedAt: null } }))).toBe("unknown_state");
    expect(recipeFormatBlocker(input({ view: { ...view, error: recipeError(new ApiError(0, "offline", "x")) } }))).toBe("unknown_state");
  });

  it("refuses when a card is already pending or ready", () => {
    expect(recipeFormatBlocker(input({ view: { ...view, state: { status: "pending" } } }))).toBe("not_needed");
    expect(recipeFormatBlocker(input({ view: { ...view, state: { status: "ready", card } } }))).toBe("not_needed");
  });
});

describe("recipe API wrappers", () => {
  it("reads GET /api/memories/:id/recipe with no-store, no body and the session cookie", async () => {
    const server = fakeFetch(() => json(200, reply(READY)));
    await expect(getRecipe(MEMORY_ID)).resolves.toEqual(reply(READY));
    expect(server.calls).toHaveLength(1);
    const { path, method, body, init } = server.calls[0]!;
    expect(path).toBe("/api/memories/7/recipe");
    expect(method).toBe("GET");
    expect(body).toBeUndefined();
    expect(init.cache).toBe("no-store");
    expect(init.credentials).toBe("same-origin");
  });

  it("posts only { expectedUpdatedAt } and returns 202 and 200 with their status", async () => {
    const server = fakeFetch(script(() => json(202, reply(PENDING)), () => json(200, reply(READY))));
    await expect(formatRecipe(MEMORY_ID, SAVED_AT)).resolves.toEqual({ status: 202, data: reply(PENDING) });
    await expect(formatRecipe(MEMORY_ID, SAVED_AT)).resolves.toEqual({ status: 200, data: reply(READY) });
    for (const { path, method, body, init } of server.calls) {
      expect(path).toBe("/api/memories/7/recipe");
      expect(method).toBe("POST");
      expect(typeof body).toBe("string");
      expect(JSON.parse(body as string)).toStrictEqual({ expectedUpdatedAt: SAVED_AT });
      expect(new Headers(init.headers).get("content-type")).toBe("application/json");
      expect(init.credentials).toBe("same-origin");
    }
  });

  it("passes the abort signal through and rejects with AbortError", async () => {
    const server = fakeFetch(untilAborted);
    const reading = new AbortController();
    const read = getRecipe(MEMORY_ID, reading.signal);
    reading.abort();
    await expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(server.calls[0]!.init.signal).toBe(reading.signal);

    const formatting = new AbortController();
    const format = formatRecipe(MEMORY_ID, SAVED_AT, formatting.signal);
    formatting.abort();
    await expect(format).rejects.toMatchObject({ name: "AbortError" });
    expect(server.calls[1]!.init.signal).toBe(formatting.signal);
  });

  it("keeps the normal 401 handling", async () => {
    const signedOut = vi.fn();
    onUnauthorized(signedOut);
    fakeFetch(() => json(401, { error: "unauthorized", message: "Please log in." }));
    await expect(getRecipe(MEMORY_ID)).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    await expect(formatRecipe(MEMORY_ID, SAVED_AT)).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(signedOut).toHaveBeenCalledTimes(2);
  });

  it("reports offline, conflicts and unavailability as ApiErrors", async () => {
    fakeFetch(
      script(
        offline,
        () => json(409, { error: "changed", message: "This memory changed since it was opened. Reload it and try again." }),
        () => json(503, { error: "recipe_unavailable", message: "Formatting recipes isn't available on this server right now." }),
      ),
    );
    const error = await getRecipe(MEMORY_ID).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 0, code: "offline" });
    await expect(formatRecipe(MEMORY_ID, SAVED_AT)).rejects.toMatchObject({ status: 409, code: "changed" });
    await expect(formatRecipe(MEMORY_ID, SAVED_AT)).rejects.toMatchObject({ status: 503, code: "recipe_unavailable" });
  });
});

describe("RecipeController", () => {
  it("does nothing for a server without recipe-v1", async () => {
    for (const me of [LEGACY_ME, { ...ME, capabilities: "recipe-v1" }, { ...ME, capabilities: undefined }, null, ...MALFORMED_CAPABILITY_MES]) {
      const { server, timers, controller } = setup(() => json(200, reply(READY)));
      await controller.open(context({ me }));
      await controller.refresh();
      await controller.format();
      await settle();
      expect(server.calls).toHaveLength(0);
      expect(timers.timers).toHaveLength(0);
      expect(controller.getView().state).toBeNull();
    }
  });

  it("reads a ready card once, with Claude off too, and never polls it", async () => {
    for (const me of [ME, ME_AI_OFF]) {
      const { server, timers, controller } = setup(() => json(200, reply(READY)));
      await controller.open(context({ me }));
      expect(server.calls).toHaveLength(1);
      expect(server.calls[0]!.init.cache).toBe("no-store");
      expect(controller.getView()).toMatchObject({ memoryId: MEMORY_ID, updatedAt: SAVED_AT, state: READY, activity: "none", error: null });
      await settle();
      expect(timers.timers).toHaveLength(0);
      expect(server.calls).toHaveLength(1);
    }
  });

  it("refreshes a pending card one read at a time about every 3 seconds until it is ready", async () => {
    const slow = deferred<Response>();
    const { server, timers, controller } = setup(
      script(
        () => json(200, reply(PENDING)),
        () => slow.promise,
        () => json(200, reply(PENDING)),
        () => json(200, reply(READY)),
      ),
    );
    const views: RecipeView[] = [];
    controller.subscribe((view) => views.push(view));
    await controller.open(context());
    expect(controller.getView()).toMatchObject({ state: PENDING, refreshScheduled: true, automaticRefreshes: 0 });
    expect(timers.live()).toHaveLength(1);
    expect(timers.live()[0]!.ms).toBe(RECIPE_REFRESH_INTERVAL_MS);
    expect(RECIPE_REFRESH_INTERVAL_MS).toBe(3_000);

    timers.fire();
    expect(server.calls).toHaveLength(2);
    expect(controller.getView()).toMatchObject({ activity: "reading", refreshScheduled: false, automaticRefreshes: 1 });
    // While that read is slow, nothing else is scheduled or sent, and a manual refresh waits its turn.
    await settle();
    expect(timers.live()).toHaveLength(0);
    await controller.refresh();
    expect(server.calls).toHaveLength(2);

    slow.resolve(json(200, reply(PENDING)));
    await settle();
    expect(timers.live()).toHaveLength(1);
    timers.fire();
    await settle();
    timers.fire();
    await settle();
    expect(server.calls).toHaveLength(4);
    expect(server.methods()).toEqual(["GET", "GET", "GET", "GET"]);
    expect(controller.getView()).toMatchObject({ state: READY, activity: "none", refreshScheduled: false, automaticRefreshes: 3, refreshLimitReached: false });
    expect(timers.live()).toHaveLength(0);
    expect(views.every((view) => view.memoryId === MEMORY_ID)).toBe(true);
  });

  it("stops refreshing at failed and idle", async () => {
    for (const terminal of [failed("not_recipe"), failed("invalid_reply"), failed("unavailable"), IDLE]) {
      const { server, timers, controller } = setup(script(() => json(200, reply(PENDING)), () => json(200, reply(terminal))));
      await controller.open(context());
      timers.fire();
      await settle();
      expect(controller.getView()).toMatchObject({ state: terminal, refreshScheduled: false, error: null });
      expect(timers.live()).toHaveLength(0);
      expect(server.calls).toHaveLength(2);
    }
  });

  it("stops after 20 automatic refreshes; the user can still refresh without starting new work", async () => {
    const { server, timers, controller } = setup(() => json(200, reply(PENDING)));
    await controller.open(context());
    for (let refresh = 1; refresh <= MAX_AUTOMATIC_RECIPE_REFRESHES; refresh++) {
      timers.fire();
      await settle();
      expect(controller.getView().automaticRefreshes).toBe(refresh);
    }
    expect(MAX_AUTOMATIC_RECIPE_REFRESHES).toBe(20);
    expect(server.calls).toHaveLength(1 + MAX_AUTOMATIC_RECIPE_REFRESHES);
    expect(controller.getView()).toMatchObject({ state: PENDING, refreshLimitReached: true, refreshScheduled: false });
    expect(timers.live()).toHaveLength(0);

    await controller.refresh();
    await settle();
    expect(server.calls).toHaveLength(2 + MAX_AUTOMATIC_RECIPE_REFRESHES);
    expect(timers.live()).toHaveLength(0);
    expect(controller.getView()).toMatchObject({ state: PENDING, refreshLimitReached: true });
    // Formatting isn't offered for a pending card, so nothing was ever posted.
    await controller.format();
    expect(server.methods().every((method) => method === "GET")).toBe(true);
  });

  it("keeps an exhausted refresh budget when an invalid reply clears the state and the card is pending again", async () => {
    for (const invalid of [reply({ status: "queued" }), reply(PENDING, { updatedAt: SAVED_AT + 1 }), null]) {
      let answer = () => json(200, reply(PENDING));
      const { server, timers, controller } = setup(() => answer());
      await controller.open(context());
      for (let refresh = 0; refresh < MAX_AUTOMATIC_RECIPE_REFRESHES; refresh++) {
        timers.fire();
        await settle();
      }
      expect(controller.getView()).toMatchObject({ state: PENDING, automaticRefreshes: MAX_AUTOMATIC_RECIPE_REFRESHES, refreshLimitReached: true });
      const scheduled = timers.timers.length;

      // The user's refresh gets an invalid reply: the state is cleared, the budget is not.
      answer = () => json(200, invalid);
      await controller.refresh();
      expect(controller.getView()).toMatchObject({ state: null, automaticRefreshes: MAX_AUTOMATIC_RECIPE_REFRESHES, refreshLimitReached: true });
      expect(controller.getView().error).not.toBeNull();

      // Their next refresh reads the same pending work: still exhausted, nothing scheduled.
      answer = () => json(200, reply(PENDING));
      await controller.refresh();
      await settle();
      expect(controller.getView()).toMatchObject({
        state: PENDING,
        error: null,
        automaticRefreshes: MAX_AUTOMATIC_RECIPE_REFRESHES,
        refreshLimitReached: true,
        refreshScheduled: false,
      });
      expect(timers.live()).toHaveLength(0);
      expect(timers.timers).toHaveLength(scheduled);

      // A manual refresh is still available, and is still only a read.
      await controller.refresh();
      await settle();
      await controller.format();
      expect(server.calls).toHaveLength(MAX_AUTOMATIC_RECIPE_REFRESHES + 4);
      expect(server.methods().every((method) => method === "GET")).toBe(true);
      expect(timers.timers).toHaveLength(scheduled);
      expect(controller.getView()).toMatchObject({ state: PENDING, refreshLimitReached: true });
    }
  });

  it("still gives new work and a new saved version a fresh refresh budget", async () => {
    let answer = () => json(200, reply(PENDING));
    const { server, timers, controller } = setup(() => answer());
    const exhaust = async () => {
      for (let refresh = 0; refresh < MAX_AUTOMATIC_RECIPE_REFRESHES; refresh++) {
        timers.fire();
        await settle();
      }
      expect(controller.getView()).toMatchObject({ state: PENDING, refreshLimitReached: true, refreshScheduled: false });
      expect(timers.live()).toHaveLength(0);
    };
    await controller.open(context());
    await exhaust();

    // After an invalid reply, the card turns out to have failed; formatting it again is new work.
    answer = () => json(200, reply({ status: "queued" }));
    await controller.refresh();
    answer = () => json(200, reply(failed("unavailable")));
    await controller.refresh();
    expect(controller.getView()).toMatchObject({ state: failed("unavailable"), error: null });
    answer = () => json(202, reply(PENDING));
    await controller.format();
    expect(controller.getView()).toMatchObject({ state: PENDING, automaticRefreshes: 0, refreshLimitReached: false, refreshScheduled: true });
    expect(timers.live()).toHaveLength(1);

    answer = () => json(200, reply(PENDING));
    await exhaust();

    // A new saved version of the note starts over.
    answer = () => json(200, reply(PENDING, { updatedAt: SAVED_AT + 10 }));
    await controller.open(context({ updatedAt: SAVED_AT + 10 }));
    expect(controller.getView()).toMatchObject({
      updatedAt: SAVED_AT + 10,
      state: PENDING,
      automaticRefreshes: 0,
      refreshLimitReached: false,
      refreshScheduled: true,
    });
    expect(timers.live()).toHaveLength(1);
    expect(server.methods().filter((method) => method === "POST")).toHaveLength(1);
  });

  it("doesn't refresh a pending card while Claude is off, but reads it when asked and resumes when Claude is on", async () => {
    const { server, timers, controller } = setup(() => json(200, reply(PENDING)));
    await controller.open(context({ me: ME_AI_OFF }));
    expect(controller.getView().state).toEqual(PENDING);
    expect(timers.timers).toHaveLength(0);
    await controller.refresh();
    expect(server.calls).toHaveLength(2);
    expect(timers.timers).toHaveLength(0);

    await controller.open(context({ me: ME }));
    expect(server.calls).toHaveLength(2);
    expect(timers.live()).toHaveLength(1);
    await controller.open(context({ me: ME_AI_OFF }));
    expect(timers.live()).toHaveLength(0);
    expect(controller.getView().refreshScheduled).toBe(false);
  });

  it("never formats with Claude off", async () => {
    const { server, controller } = setup(() => json(200, reply(IDLE)));
    await controller.open(context({ me: ME_AI_OFF }));
    await controller.format();
    expect(server.methods()).toEqual(["GET"]);
  });

  it("only requests while the section is shown, and clears the timer and aborts when it is hidden", async () => {
    const { server, timers, controller } = setup(script(() => json(200, reply(PENDING)), untilAborted, () => json(200, reply(PENDING))));
    await controller.open(context({ active: false }));
    expect(server.calls).toHaveLength(0);

    await controller.open(context());
    expect(timers.live()).toHaveLength(1);
    const staleTimer = timers.live()[0]!;
    await controller.open(context({ active: false }));
    expect(timers.live()).toHaveLength(0);
    // Even if a cleared timer fired anyway, nothing would be sent.
    staleTimer.callback();
    expect(server.calls).toHaveLength(1);

    // Shown again: read again. Hidden mid-read: that read is aborted.
    void controller.open(context());
    expect(server.calls).toHaveLength(2);
    await controller.open(context({ active: false }));
    expect(server.calls[1]!.init.signal?.aborted).toBe(true);
    await settle();
    expect(controller.getView()).toMatchObject({ state: PENDING, activity: "none", error: null, refreshScheduled: false });
    expect(timers.live()).toHaveLength(0);
    await controller.refresh();
    await controller.format();
    expect(server.calls).toHaveLength(2);
  });

  it("aborts a read when another memory opens and never shows the previous memory's reply", async () => {
    const late = deferred<Response>();
    const { server, controller } = setup((call) =>
      call.path === "/api/memories/7/recipe" ? late.promise : json(200, { memoryId: 8, updatedAt: 5, state: IDLE }),
    );
    void controller.open(context());
    expect(controller.getView()).toMatchObject({ memoryId: 7, activity: "reading" });
    await controller.open(context({ memoryId: 8, updatedAt: 5 }));
    expect(server.calls[0]!.init.signal?.aborted).toBe(true);
    expect(server.calls[1]!.path).toBe("/api/memories/8/recipe");
    expect(controller.getView()).toMatchObject({ memoryId: 8, updatedAt: 5, state: IDLE });

    // The first server ignored the abort and answers late: still ignored.
    late.resolve(json(200, reply(READY)));
    await settle();
    expect(controller.getView()).toMatchObject({ memoryId: 8, updatedAt: 5, state: IDLE, error: null });
  });

  it("never lets a delayed reply undo a newer one", async () => {
    const late = deferred<Response>();
    const { timers, controller } = setup(script(() => late.promise, () => json(200, reply(READY))));
    void controller.open(context());
    await controller.open(context({ active: false }));
    await controller.open(context());
    expect(controller.getView().state).toEqual(READY);

    late.resolve(json(200, reply(PENDING)));
    await settle();
    expect(controller.getView()).toMatchObject({ state: READY, activity: "none", refreshScheduled: false });
    expect(timers.timers).toHaveLength(0);
  });

  it("rejects a reply for another saved version and suggests reopening the saved note", async () => {
    for (const updatedAt of [SAVED_AT + 1, SAVED_AT - 1]) {
      const { server, timers, controller } = setup(() => json(200, reply(READY, { updatedAt })));
      await controller.open(context());
      expect(controller.getView()).toMatchObject({ state: null, error: { problem: "changed", action: "reopen" } });
      expect(timers.timers).toHaveLength(0);
      expect(server.methods()).toEqual(["GET"]);
    }
  });

  it("shows malformed replies as an error with a read retry, never as idle or a reason to format", async () => {
    for (const body of [
      reply({ status: "queued" }),
      reply({ status: "ready", card: { ...card, steps: [] } }),
      reply(failed("timeout")),
      reply(IDLE, { memoryId: 8 }),
      { status: "idle" },
      null,
      "idle",
    ]) {
      const { server, timers, controller } = setup(() => json(200, body));
      await controller.open(context());
      const view = controller.getView();
      expect(view).toMatchObject({ state: null, activity: "none", error: { problem: "bad_response", action: "read" } });
      expect(recipeFormatBlocker({ me: ME, memory: { id: MEMORY_ID, updatedAt: SAVED_AT, body: "Pancakes", customKeywords: ["Recipe"], archivedAt: null }, view, dirty: false })).toBe(
        "unknown_state",
      );
      await controller.format();
      await settle();
      expect(server.methods()).toEqual(["GET"]);
      expect(timers.timers).toHaveLength(0);
    }
  });

  it("formats with one POST of the saved version, then refreshes until ready", async () => {
    const { server, timers, controller } = setup(
      script(
        () => json(200, reply(failed("unavailable"))),
        () => json(202, reply(PENDING)),
        () => json(200, reply(READY)),
      ),
    );
    await controller.open(context());
    expect(controller.getView().state).toEqual(failed("unavailable"));
    const formatting = controller.format();
    expect(controller.getView().activity).toBe("formatting");
    await formatting;
    expect(controller.getView()).toMatchObject({ state: PENDING, refreshScheduled: true, automaticRefreshes: 0 });
    const post = server.calls[1]!;
    expect(post.path).toBe("/api/memories/7/recipe");
    expect(post.method).toBe("POST");
    expect(JSON.parse(post.body as string)).toStrictEqual({ expectedUpdatedAt: SAVED_AT });

    timers.fire();
    await settle();
    expect(controller.getView()).toMatchObject({ state: READY, refreshScheduled: false });
    expect(server.methods()).toEqual(["GET", "POST", "GET"]);
  });

  it("shows a card the format request answers as ready without refreshing", async () => {
    const { server, timers, controller } = setup(script(() => json(200, reply(IDLE)), () => json(200, reply(READY))));
    await controller.open(context());
    await controller.format();
    expect(controller.getView().state).toEqual(READY);
    expect(timers.timers).toHaveLength(0);
    expect(server.methods()).toEqual(["GET", "POST"]);
  });

  it("treats an inconsistent format reply as an error, not as work to retry", async () => {
    const { server, timers, controller } = setup(script(() => json(200, reply(IDLE)), () => json(200, reply(PENDING))));
    await controller.open(context());
    await controller.format();
    expect(controller.getView()).toMatchObject({ state: null, error: { problem: "bad_response", action: "read" } });
    await settle();
    expect(server.methods()).toEqual(["GET", "POST"]);
    expect(timers.timers).toHaveLength(0);
  });

  it("suggests reopening the saved note on a version conflict, and doesn't retry", async () => {
    const { server, timers, controller } = setup(
      script(
        () => json(200, reply(IDLE)),
        () => json(409, { error: "changed", message: "This memory changed since it was opened. Reload it and try again." }),
      ),
    );
    await controller.open(context());
    await controller.format();
    await settle();
    expect(controller.getView()).toMatchObject({ state: null, error: { problem: "changed", action: "reopen" } });
    expect(controller.getView().error!.message).toMatch(/Reopen the saved note/);
    expect(server.methods()).toEqual(["GET", "POST"]);
    expect(timers.timers).toHaveLength(0);
    // With the error unresolved, Format isn't sent again.
    await controller.format();
    expect(server.methods()).toEqual(["GET", "POST"]);
  });

  it("never retries a format request automatically when offline; the retry is a read", async () => {
    const { server, timers, controller } = setup(script(() => json(200, reply(IDLE)), offline, () => json(200, reply(PENDING))));
    await controller.open(context());
    await controller.format();
    await settle();
    expect(controller.getView()).toMatchObject({ state: IDLE, activity: "none", error: { problem: "offline", action: "read" } });
    expect(timers.timers).toHaveLength(0);
    await controller.format();
    expect(server.methods()).toEqual(["GET", "POST"]);

    // The read retry shows the server already took the request.
    await controller.refresh();
    expect(server.methods()).toEqual(["GET", "POST", "GET"]);
    expect(controller.getView()).toMatchObject({ state: PENDING, error: null, refreshScheduled: true });
  });

  it("stops refreshing on a failed read and offers a read retry, never a POST", async () => {
    for (const failure of [offline, () => json(503, { error: "recipe_unavailable", message: "x" }), () => json(500, { error: "error", message: "x" })]) {
      const { server, timers, controller } = setup(script(() => json(200, reply(PENDING)), failure, () => json(200, reply(READY))));
      await controller.open(context());
      timers.fire();
      await settle();
      expect(controller.getView()).toMatchObject({ state: PENDING, activity: "none", refreshScheduled: false, error: { action: "read" } });
      expect(timers.live()).toHaveLength(0);
      await controller.refresh();
      expect(controller.getView()).toMatchObject({ state: READY, error: null });
      expect(server.methods()).toEqual(["GET", "GET", "GET"]);
    }
  });

  it("keeps the normal 401 handling and stops refreshing", async () => {
    const signedOut = vi.fn();
    onUnauthorized(signedOut);
    const { server, timers, controller } = setup(script(() => json(200, reply(PENDING)), () => json(401, { error: "unauthorized", message: "Please log in." })));
    await controller.open(context());
    timers.fire();
    await settle();
    expect(signedOut).toHaveBeenCalledTimes(1);
    expect(controller.getView().error).toMatchObject({ problem: "signed_out", action: "none" });
    expect(timers.live()).toHaveLength(0);
    expect(server.methods()).toEqual(["GET", "GET"]);
  });

  it("refuses to format while a read runs or a card is pending or ready", async () => {
    const first = deferred<Response>();
    const { server, controller } = setup(script(() => first.promise, () => json(200, reply(READY))));
    void controller.open(context());
    await controller.format();
    expect(server.methods()).toEqual(["GET"]);
    first.resolve(json(200, reply(PENDING)));
    await settle();
    await controller.format();
    expect(server.methods()).toEqual(["GET"]);
    await controller.refresh();
    await controller.format();
    expect(server.methods()).toEqual(["GET", "GET"]);
  });

  it("starts over for a new saved version of the same memory", async () => {
    const { server, controller } = setup((_call, index) => json(200, index === 0 ? reply(READY) : reply(IDLE, { updatedAt: SAVED_AT + 10 })));
    await controller.open(context());
    expect(controller.getView().state).toEqual(READY);
    const opening = controller.open(context({ updatedAt: SAVED_AT + 10 }));
    expect(controller.getView()).toMatchObject({ memoryId: MEMORY_ID, updatedAt: SAVED_AT + 10, state: null, activity: "reading" });
    await opening;
    expect(controller.getView()).toMatchObject({ updatedAt: SAVED_AT + 10, state: IDLE });
    expect(server.calls.map((call) => call.path)).toEqual(["/api/memories/7/recipe", "/api/memories/7/recipe"]);
  });

  it("dispose clears the timer, aborts the read in flight and ignores its reply", async () => {
    const late = deferred<Response>();
    const { server, timers, controller } = setup(script(() => json(200, reply(PENDING)), () => late.promise));
    const views: RecipeView[] = [];
    controller.subscribe((view) => views.push(view));
    await controller.open(context());
    timers.fire();
    expect(server.calls).toHaveLength(2);
    controller.dispose();
    expect(server.calls[1]!.init.signal?.aborted).toBe(true);
    const seen = views.length;
    late.resolve(json(200, reply(READY)));
    await settle();
    expect(views).toHaveLength(seen);
    expect(controller.getView().state).toEqual(PENDING);
    await controller.open(context());
    await controller.refresh();
    expect(server.calls).toHaveLength(2);
    expect(timers.live()).toHaveLength(0);
  });

  it("uses the global timers by default, every 3 seconds, and clears them on dispose", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const server = fakeFetch(() => json(200, reply(PENDING)));
    const controller = new RecipeController();
    controllers.push(controller);
    await controller.open(context());
    expect(server.calls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(RECIPE_REFRESH_INTERVAL_MS - 1);
    expect(server.calls).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(server.calls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
    controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(server.calls[1]!.init.signal?.aborted).toBe(true);
  });
});

describe("recipePanelVisible", () => {
  it("shows the recipe section only for a saved exact Recipe keyword on a server with recipe-v1", () => {
    for (const keyword of ["Recipe", "recipe", "RECIPE", " Recipe "]) {
      expect(recipePanelVisible(ME, { customKeywords: ["Dinner", keyword] })).toBe(true);
    }
    // Claude being off doesn't hide ready cards.
    expect(recipePanelVisible(ME_AI_OFF, { customKeywords: ["Recipe"] })).toBe(true);
    for (const customKeywords of [[], ["recipes"], ["family recipe"], ["#recipe"], ["Dinner"]]) {
      expect(recipePanelVisible(ME, { customKeywords })).toBe(false);
    }
    expect(recipePanelVisible(ME, { customKeywords: undefined as unknown as string[] })).toBe(false);
  });

  it("hides it for older servers and malformed capabilities", () => {
    for (const me of [null, undefined, LEGACY_ME, { ...ME, capabilities: "recipe-v1" }, ...MALFORMED_CAPABILITY_MES]) {
      expect(recipePanelVisible(me, { customKeywords: ["Recipe"] })).toBe(false);
    }
  });
});

describe("recipePanelModel", () => {
  const idle: RecipeState = { status: "idle" };
  const pending: RecipeState = { status: "pending" };
  const ready: RecipeState = { status: "ready", card };
  const memory: RecipePanelInput["memory"] = {
    id: MEMORY_ID,
    updatedAt: SAVED_AT,
    body: "Pancakes\n1½ cups flour\n2 eggs",
    customKeywords: ["Breakfast", "Recipe"],
    archivedAt: null,
    photos: [],
  };
  const view = (patch: Partial<RecipeView> = {}): RecipeView => ({ ...initialRecipeView(), memoryId: MEMORY_ID, updatedAt: SAVED_AT, ...patch });
  const model = (overrides: Partial<RecipePanelInput> = {}) =>
    recipePanelModel({ me: ME, memory, view: view({ state: idle }), dirty: false, busy: false, ...overrides });
  const photo = (text: string | null) => ({ id: 3, caption: "A recipe card", text, createdAt: 5 });

  it("shows only progress until exactly this saved version has been read", () => {
    const checking = {
      card: null,
      status: RECIPE_PANEL_TEXT.checking,
      progress: true,
      problem: null,
      hints: [],
      format: null,
      checkAgain: null,
      reopen: false,
      editOriginal: false,
    };
    expect(model({ view: initialRecipeView() })).toEqual(checking);
    // A card of another saved version or memory is never shown.
    expect(model({ view: view({ state: ready, updatedAt: SAVED_AT - 1 }) })).toEqual(checking);
    expect(model({ view: view({ state: ready, memoryId: 8 }) })).toEqual(checking);
    expect(model({ view: view({ state: null, activity: "reading" }) })).toMatchObject({ status: RECIPE_PANEL_TEXT.checking, progress: true, format: null });
  });

  it("offers Format recipe for an eligible idle note", () => {
    expect(model()).toEqual({
      card: null,
      status: null,
      progress: false,
      problem: null,
      hints: [RECIPE_PANEL_TEXT.intro],
      format: { label: "Format recipe", disabled: false },
      checkAgain: null,
      reopen: false,
      editOriginal: false,
    });
  });

  it("disables formatting while the editor is dirty or anything is running", () => {
    expect(model({ dirty: true })).toMatchObject({ format: { label: "Format recipe", disabled: true }, hints: [RECIPE_PANEL_TEXT.saveFirst] });
    expect(model({ busy: true })).toMatchObject({ format: { label: "Format recipe", disabled: true }, hints: [RECIPE_PANEL_TEXT.intro] });
    expect(model({ view: view({ state: idle, activity: "formatting" }) })).toMatchObject({
      format: { disabled: true },
      status: RECIPE_PANEL_TEXT.starting,
      progress: true,
    });
    expect(model({ view: view({ state: idle, activity: "reading" }) }).format).toEqual({ label: "Format recipe", disabled: true });
  });

  it("explains why formatting isn't offered with Claude off, on outdated memories and on notes without text", () => {
    expect(model({ me: ME_AI_OFF })).toMatchObject({ format: null, hints: [RECIPE_PANEL_TEXT.aiOff], checkAgain: null });
    expect(model({ memory: { ...memory, archivedAt: SAVED_AT } })).toMatchObject({ format: null, hints: [RECIPE_PANEL_TEXT.outdated] });
    for (const body of ["", "  \n"]) {
      expect(model({ memory: { ...memory, body } })).toMatchObject({ format: null, hints: [RECIPE_PANEL_TEXT.blank], editOriginal: true });
      expect(model({ memory: { ...memory, body, photos: [photo(null)] } }).hints).toEqual([RECIPE_PANEL_TEXT.blank]);
      expect(model({ memory: { ...memory, body, photos: [photo("  ")] } }).hints).toEqual([RECIPE_PANEL_TEXT.blank]);
      // Photo-only notes point to the existing Add to note, even with unsaved changes in the editor.
      for (const dirty of [false, true]) {
        expect(model({ dirty, memory: { ...memory, body, photos: [photo(null), photo("1 cup flour\n2 eggs")] } })).toMatchObject({
          format: null,
          hints: [RECIPE_PANEL_TEXT.blankPhotoText],
        });
      }
    }
    for (const text of Object.values(RECIPE_PANEL_TEXT)) expect(text).not.toMatch(/automatic(ally)? (format|make|creat)/i);
  });

  it("shows pending progress, then Check again once automatic refreshes stop", () => {
    expect(model({ view: view({ state: pending, refreshScheduled: true }) })).toMatchObject({
      status: RECIPE_PANEL_TEXT.formatting,
      progress: true,
      checkAgain: null,
      format: null,
    });
    expect(model({ view: view({ state: pending, activity: "reading", automaticRefreshes: 3 }) })).toMatchObject({
      status: RECIPE_PANEL_TEXT.formatting,
      checkAgain: null,
    });
    expect(model({ view: view({ state: pending, refreshLimitReached: true, automaticRefreshes: MAX_AUTOMATIC_RECIPE_REFRESHES }) })).toMatchObject({
      status: RECIPE_PANEL_TEXT.slow,
      progress: false,
      checkAgain: { disabled: false },
      format: null,
    });
    expect(model({ view: view({ state: pending, refreshLimitReached: true, activity: "reading" }) })).toMatchObject({
      status: RECIPE_PANEL_TEXT.checkingAgain,
      progress: true,
      checkAgain: { disabled: true },
    });
    // With Claude off nothing refreshes by itself; the user can still read the status.
    expect(model({ me: ME_AI_OFF, view: view({ state: pending }) })).toMatchObject({
      status: RECIPE_PANEL_TEXT.pendingAiOff,
      progress: false,
      checkAgain: { disabled: false },
      format: null,
    });
  });

  it("offers a retry without telling the user to edit a correct note after a formatter failure", () => {
    for (const reason of ["not_recipe", "invalid_reply", "unavailable"] as const) {
      expect(model({ view: view({ state: { status: "failed", reason } }) })).toEqual({
        card: null,
        status: null,
        progress: false,
        problem: recipeFailureMessage(reason),
        hints: [],
        format: { label: "Try again", disabled: false },
        checkAgain: null,
        reopen: false,
        editOriginal: true,
      });
    }
    const failedView = view({ state: { status: "failed", reason: "unavailable" } });
    expect(model({ view: failedView, dirty: true })).toMatchObject({ format: { label: "Try again", disabled: true }, hints: [RECIPE_PANEL_TEXT.saveFirst] });
    expect(model({ view: failedView, me: ME_AI_OFF })).toMatchObject({ format: null, hints: [RECIPE_PANEL_TEXT.aiOff] });
    expect(model({ view: failedView, memory: { ...memory, archivedAt: SAVED_AT } })).toMatchObject({ format: null, hints: [RECIPE_PANEL_TEXT.outdated] });
  });

  it("shows a ready card for the saved version, marked as the saved note while editing", () => {
    expect(model({ view: view({ state: ready }) })).toEqual({
      card,
      status: RECIPE_PANEL_TEXT.ready,
      progress: false,
      problem: null,
      hints: [RECIPE_PANEL_TEXT.correct],
      format: null,
      checkAgain: null,
      reopen: false,
      editOriginal: true,
    });
    expect(model({ view: view({ state: ready }), dirty: true }).hints).toEqual([RECIPE_PANEL_TEXT.savedCard, RECIPE_PANEL_TEXT.correct]);
    // Claude off keeps the card readable and promises nothing.
    expect(model({ me: ME_AI_OFF, view: view({ state: ready }) })).toMatchObject({ card, format: null, hints: [RECIPE_PANEL_TEXT.aiOffCard] });
    expect(model({ view: view({ state: ready }), memory: { ...memory, archivedAt: SAVED_AT } })).toMatchObject({ card, format: null, hints: [] });
  });

  it("offers another read after a failed request, never a format request", () => {
    const unreachable = recipeError(new ApiError(0, "offline", "x"));
    expect(model({ view: view({ state: null, error: unreachable }) })).toMatchObject({
      problem: unreachable.message,
      checkAgain: { disabled: false },
      format: null,
      reopen: false,
    });
    // A card already on screen stays readable while a refresh fails.
    expect(model({ view: view({ state: ready, error: unreachable }) })).toMatchObject({ card, problem: unreachable.message, checkAgain: { disabled: false } });
    expect(model({ view: view({ state: ready, error: unreachable }), dirty: true }).hints).toEqual([RECIPE_PANEL_TEXT.savedCard]);
    for (const state of [idle, { status: "failed", reason: "unavailable" } as const]) {
      expect(model({ view: view({ state, error: unreachable }) }).format).toBeNull();
    }
    expect(model({ view: view({ state: null, error: unreachable, activity: "reading" }) }).checkAgain).toEqual({ disabled: true });
    const changed = recipeError(new ApiError(409, "changed", "x"));
    expect(model({ view: view({ state: null, error: changed }) })).toMatchObject({ problem: changed.message, reopen: true, checkAgain: null, format: null });
    const signedOut = recipeError(new ApiError(401, "unauthorized", "x"));
    expect(model({ view: view({ state: null, error: signedOut }) })).toMatchObject({ reopen: false, checkAgain: null, format: null });
  });

  it("exposes Format recipe after a single read of a newly tagged note and sends one POST however often it is clicked", async () => {
    const { server, controller } = setup(script(() => json(200, reply(IDLE)), () => json(202, reply(PENDING))));
    await controller.open(context());
    await settle();
    expect(server.methods()).toEqual(["GET"]);
    const panel = (dirty = false) => recipePanelModel({ me: ME, memory, view: controller.getView(), dirty, busy: false });
    expect(panel().format).toEqual({ label: "Format recipe", disabled: false });
    expect(panel(true).format).toEqual({ label: "Format recipe", disabled: true });
    const first = controller.format();
    const second = controller.format();
    expect(panel().format).toEqual({ label: "Format recipe", disabled: true });
    await Promise.all([first, second]);
    await settle();
    expect(server.methods()).toEqual(["GET", "POST"]);
    expect(panel()).toMatchObject({ status: RECIPE_PANEL_TEXT.formatting, format: null });
  });

  it("resets the card view when changed text is saved", async () => {
    const savedAgain = SAVED_AT + 10;
    const { controller } = setup((_call, index) => json(200, index === 0 ? reply(READY) : reply(IDLE, { updatedAt: savedAgain })));
    await controller.open(context());
    expect(recipePanelModel({ me: ME, memory, view: controller.getView(), dirty: false, busy: false }).card).toEqual(card);
    const saved = { ...memory, body: `${memory.body}\nAdd vanilla`, updatedAt: savedAgain };
    // Rendered with the newly saved memory before the controller has opened it: the old card is gone.
    expect(recipePanelModel({ me: ME, memory: saved, view: controller.getView(), dirty: false, busy: false })).toMatchObject({
      card: null,
      status: RECIPE_PANEL_TEXT.checking,
      format: null,
    });
    await controller.open(context({ updatedAt: savedAgain }));
    expect(recipePanelModel({ me: ME, memory: saved, view: controller.getView(), dirty: false, busy: false })).toMatchObject({
      card: null,
      format: { label: "Format recipe", disabled: false },
    });
  });
});

describe("manual recipe edits", () => {
  const revision = "a".repeat(64);
  const next = "b".repeat(64);
  const original = reply(READY, { revision });
  const updated = { ...card, title: "New title", ingredients: ["2 cups flour", "1 egg"] };
  const ingredientHeadings = [{ start: 1, heading: "Wet" }];
  const edit = { ...updated, ingredientHeadings };
  const saved = reply({ status: "ready", card: updated }, { revision: next, ingredientHeadings });

  it("captures inferred sections before editing and recalculates offsets without merging duplicate ingredients", () => {
    const source = "Pie\nCrust\n1 egg\n½ cup butter\nFilling\n1 egg\n3 apples";
    const pie = { ...card, title: "Pie", ingredients: ["1 egg", "½ cup butter", "1 egg", "3 apples"] };
    const draft = recipeDraft(pie, source);
    expect(draft.sections).toEqual([{ heading: "Crust", lines: "1 egg\n½ cup butter" }, { heading: "Filling", lines: "1 egg\n3 apples" }]);
    draft.sections[0]!.lines = "1 egg\r\n¼ cup oil\n\n1 tsp vanilla";
    draft.sections[1]!.heading = " Fruit ";
    draft.notes = "  Try pears. \n\nUse a deep pan.";
    draft.steps = "Mix.\n  Bake. ";
    draft.servings = " ";
    const result = prepareRecipeEdit(draft);
    if ("error" in result) throw new Error(result.error);
    expect(result.card).toEqual({
      ...pie, servings: "", steps: ["Mix.", "Bake."], notes: ["Try pears.", "Use a deep pan."],
      ingredients: ["1 egg", "¼ cup oil", "1 tsp vanilla", "1 egg", "3 apples"],
      ingredientHeadings: [{ start: 0, heading: "Crust" }, { start: 3, heading: "Fruit" }],
    });
    expect(ingredientGroups(result.card, source)[1]).toEqual({ start: 3, heading: "Fruit", ingredients: ["1 egg", "3 apples"] });
    expect(prepareRecipeEdit(recipeDraft(result.card, source))).toEqual(result);
    expect(pie.ingredients[1]).toBe("½ cup butter");
    expect(ingredientGroups({ ...pie, ingredientHeadings: [] }, source)).toHaveLength(1);
    expect(ingredientGroups(edit, source)[0]).toEqual({ start: 0, heading: null, ingredients: ["2 cups flour"] });
  });

  it("keeps required lists, section names and text within the shared limits", () => {
    const draft = recipeDraft(card, "");
    for (const patch of [
      { sections: [] }, { sections: [{ heading: "Filling", lines: " " }] }, { steps: "\n " },
      { notes: "a\n".repeat(101) }, { title: "x".repeat(20_000) },
    ]) expect(prepareRecipeEdit({ ...draft, ...patch })).toHaveProperty("error");
  });

  it("accepts versioned replies and rejects section positions outside the card", () => {
    expect(parseRecipeResponse(saved, MEMORY_ID)).toEqual(reply({ status: "ready", card: edit }, { revision: next }));
    expect(parseRecipeResponse({ ...saved, revision: "broken" }, MEMORY_ID)).toBeNull();
    expect(parseRecipeResponse({ ...saved, ingredientHeadings: [{ start: 2, heading: "Oops" }] }, MEMORY_ID)).toBeNull();
  });

  it("saves once with Claude off and updates the visible card without reformatting or fetching", async () => {
    const { controller, server } = setup(script(() => json(200, original), () => json(200, saved)));
    await controller.open(context({ me: ME_AI_OFF }));
    const first = controller.save(revision, edit);
    await controller.save(revision, edit);
    expect(await first).toBeNull();
    expect(controller.getView()).toMatchObject({ state: { status: "ready", card: edit }, activity: "none", revision: next });
    expect(server.methods()).toEqual(["GET", "PUT"]);
    expect(JSON.parse(String(server.calls[1]!.body))).toEqual({ expectedUpdatedAt: SAVED_AT, expectedRevision: revision, card: edit });
  });

  it("leaves the displayed card untouched on conflict, offline failure or unexpected reply, and allows retry", async () => {
    const { controller, server } = setup(script(
      () => json(200, original), () => json(409, { error: "card_changed" }), offline,
      () => json(200, original), () => json(200, saved),
    ));
    await controller.open(context());
    expect(await controller.save(revision, edit)).toMatch(/changed elsewhere/);
    expect(await controller.save(revision, edit)).toMatch(/connection/);
    expect(await controller.save(revision, edit)).toMatch(/confirm/);
    expect(controller.getView()).toMatchObject({ state: READY, revision, activity: "none" });
    expect(await controller.save(revision, edit)).toBeNull();
    expect(server.methods()).toEqual(["GET", "PUT", "PUT", "PUT", "PUT"]);
  });

  it("ignores late saves after switching memories and never writes to a read-only server", async () => {
    const delayed = deferred<Response>();
    const { controller, server } = setup(script(
      () => json(200, original), () => delayed.promise, () => json(200, reply(READY, { memoryId: 99 })),
    ));
    await controller.open(context());
    const saving = controller.save(revision, edit);
    await controller.open(context({ memoryId: 99 }));
    delayed.resolve(json(200, saved));
    await saving;
    expect(controller.getView()).toMatchObject({ memoryId: 99, state: READY, activity: "none" });
    expect(controller.getView().revision).toBeUndefined();
    await controller.save(revision, edit);
    expect(server.methods()).toEqual(["GET", "PUT", "GET"]);
  });
});

describe("recipe changes refresh recall", () => {
  const originalCard = { ...card, title: "Autumn soup", ingredients: ["6 cups stock"] };
  const corrected = { ...originalCard, title: "Fennel bisque", ingredients: ["4 cups stock"], ingredientHeadings: [] };
  const revision = "a".repeat(64);
  const next = "b".repeat(64);
  const original = reply({ status: "ready", card: originalCard }, { revision });
  // The wire keeps edited headings in the envelope for recipe-v1 compatibility.
  const saved = reply({ status: "ready", card: { ...originalCard, title: corrected.title, ingredients: corrected.ingredients } },
    { revision: next, ingredientHeadings: [] });

  it("invalidates previous answers once on confirmed save at unchanged updatedAt, never on initial GET or no-op", async () => {
    let refreshKey = 0;
    const onChanged = vi.fn(() => { refreshKey++; });
    const client = { read: vi.fn().mockResolvedValue(original), format: vi.fn(), save: vi.fn().mockResolvedValue(saved) };
    const controller = new RecipeController({ client, onChanged });
    await controller.open(context({ me: ME_AI_OFF }));
    await controller.open(context({ me: { ...ME_AI_OFF } }));
    expect(onChanged).not.toHaveBeenCalled();
    const answerContext = () => recallContextKey({ question: "Soup?", selected: null, keyword: "Recipe", archived: false, refreshKey });
    const before = answerContext();
    expect(await controller.save(revision, corrected)).toBeNull();
    expect(controller.getView()).toMatchObject({ updatedAt: SAVED_AT, state: { status: "ready", card: corrected } });
    expect(answerContext()).not.toBe(before);
    expect(onChanged).toHaveBeenCalledTimes(1);
    client.read.mockResolvedValue(saved);
    await controller.refresh();
    expect(await controller.save(next, corrected)).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(client.read).toHaveBeenCalledTimes(2);
    expect(client.save).toHaveBeenCalledTimes(2);
    expect(client.format).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("waits for confirmation after a lost save response and refreshes once on its idempotent retry", async () => {
    const onChanged = vi.fn();
    const client = { read: vi.fn().mockResolvedValue(original), format: vi.fn(), save: vi.fn()
      .mockRejectedValueOnce(new TypeError("Lost response after server saved"))
      .mockResolvedValueOnce({ ...saved, revision: "malformed" }).mockResolvedValue(saved) };
    const controller = new RecipeController({ client, onChanged });
    await controller.open(context());
    expect(await controller.save(revision, corrected)).toMatch(/connection/);
    expect(await controller.save(revision, corrected)).toMatch(/confirm/);
    expect(onChanged).not.toHaveBeenCalled();
    expect(controller.getView().state).toEqual({ status: "ready", card: originalCard });
    expect(await controller.save(revision, corrected)).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(await controller.save(revision, corrected)).toMatch(/changed elsewhere/);
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(client.save).toHaveBeenCalledTimes(3);
    expect(client.format).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("refreshes once when pending becomes ready, including recovery after an invalid read", async () => {
    const onChanged = vi.fn();
    const client = { read: vi.fn().mockResolvedValueOnce(reply(PENDING)).mockResolvedValueOnce({ broken: true }).mockResolvedValue(saved),
      format: vi.fn(), save: vi.fn() };
    const controller = new RecipeController({ client, onChanged });
    await controller.open(context({ me: ME_AI_OFF }));
    expect(onChanged).not.toHaveBeenCalled();
    await controller.refresh();
    expect(onChanged).not.toHaveBeenCalled();
    await controller.refresh();
    await controller.refresh();
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(client.format).not.toHaveBeenCalled();
    expect(client.save).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("ignores late saves for a different memory and resets observation without refreshing on its initial GET", async () => {
    const late = deferred<unknown>();
    const onChanged = vi.fn();
    const client = { read: vi.fn().mockResolvedValueOnce(original).mockResolvedValueOnce({ ...saved, memoryId: 99 }),
      format: vi.fn(), save: vi.fn().mockReturnValue(late.promise) };
    const controller = new RecipeController({ client, onChanged });
    await controller.open(context());
    const saving = controller.save(revision, corrected);
    await controller.open(context({ memoryId: 99 }));
    late.resolve(saved);
    expect(await saving).toMatch(/changed elsewhere/);
    expect(onChanged).not.toHaveBeenCalled();
    controller.dispose();
  });
});

describe("recipeDetails", () => {
  it("lists the yield and times the note gives, exactly as written", () => {
    expect(recipeDetails(card)).toEqual([
      ["Yield", "4"],
      ["Prep time", "10 min"],
    ]);
    expect(recipeDetails({ ...card, servings: "", prepTime: "", cookTime: "1½–2 hours at 325°F" })).toEqual([["Cook time", "1½–2 hours at 325°F"]]);
    expect(recipeDetails({ ...card, servings: "", prepTime: "", cookTime: "" })).toEqual([]);
  });

  it("displays a single label for prefixed excerpts without changing the saved values", () => {
    const labelled = { ...card, servings: "Yield: 4", prepTime: "Prep time: 20 minutes", cookTime: "Cook time: 35–40 minutes" };
    expect(recipeDetails(labelled)).toEqual([
      ["Yield", "4"],
      ["Prep time", "20 minutes"],
      ["Cook time", "35–40 minutes"],
    ]);
    expect(labelled.prepTime).toBe("Prep time: 20 minutes");
    expect(labelled.cookTime).toBe("Cook time: 35–40 minutes");
  });

  it("handles pasted spacing and case while preserving unrelated wording", () => {
    expect(recipeDetails({ ...card, servings: "Makes 8", prepTime: " PREP  TIME :  ½ hour", cookTime: "cook time – 1:30" })).toEqual([
      ["Yield", "Makes 8"],
      ["Prep time", "½ hour"],
      ["Cook time", "1:30"],
    ]);
    expect(recipeDetails({ ...card, servings: "", prepTime: "Prep time: ", cookTime: "Cook time varies by oven" })).toEqual([
      ["Cook time", "Cook time varies by oven"],
    ]);
  });
});

describe("ingredient sections from the saved note", () => {
  const pie = { ...card, title: "Pie", ingredients: ["1 egg", "½ cup butter", "1 egg", "3 apples"] };

  it.each([
    "Pie. Crust: 1 egg, ½ cup butter. Filling: 1 egg, 3 apples. Bake.",
    "Pie. Ingredients: Crust: 1 egg, ½ cup butter; Filling: 1 egg, 3 apples. Bake.",
    "Pie\nCrust\n1 egg\n½ cup butter\nFilling\n1 egg\n3 apples",
    "Pie\r\nCrust:\r\n- 1 egg\r\n- ½ cup butter\r\nFilling:\r\n• 1 egg\r\n• 3 apples",
    "Pie\n**Crust:** 1 egg, ½ cup butter\n**Filling**: 1 egg, 3 apples",
    "Pie\n## Crust\n1 egg\n½ cup\nbutter\n## Filling\n1 egg\n3 apples",
  ])("retains sections and independent global checkbox positions for %s", (body) => {
    const groups = ingredientGroups(pie, body);
    expect(groups).toEqual([
      { heading: "Crust", start: 0, ingredients: ["1 egg", "½ cup butter"] },
      { heading: "Filling", start: 2, ingredients: ["1 egg", "3 apples"] },
    ]);
    const [crust, filling] = groups;
    const key = recipeCardKey(1, 1, pie);
    const checks = toggleIngredient(NO_INGREDIENT_CHECKS, key, filling!.start);
    expect(isIngredientChecked(checks, key, crust!.start)).toBe(false);
    expect(isIngredientChecked(checks, key, filling!.start)).toBe(true);
  });

  it("keeps an unlabelled first section and matches whole quantities, including across line breaks", () => {
    const body = "Ingredients: 1 egg, 1 / 2 tsp sugar.\nFor the filling\n- 2 tsp\nsugar";
    expect(ingredientGroups({ ...pie, ingredients: ["1 egg", "2 tsp sugar"] }, body)).toEqual([
      { heading: null, start: 0, ingredients: ["1 egg"] },
      { heading: "For the filling", start: 1, ingredients: ["2 tsp sugar"] },
    ]);
  });

  it("matches the first ingredient after the dish name even when the name contains it", () => {
    const cake = { ...card, title: "Olive oil cake", ingredients: ["Olive oil", "2 eggs", "Sugar"] };
    expect(ingredientGroups(cake, "Olive oil cake\nBatter: Olive oil, 2 eggs.\nGlaze: Sugar")).toEqual([
      { heading: "Batter", start: 0, ingredients: ["Olive oil", "2 eggs"] },
      { heading: "Glaze", start: 2, ingredients: ["Sugar"] },
    ]);
  });

  it("leaves a regular list alone and falls back intact if the source cannot be matched in order", () => {
    const flat = [{ heading: null, start: 0, ingredients: pie.ingredients }];
    expect(ingredientGroups(pie, "Pie\nIngredients: 1 egg, ½ cup butter, 1 egg, 3 apples. Method: Mix.")).toEqual(flat);
    expect(ingredientGroups(pie, "Pie: 1 egg, ½ cup butter, 1 egg, 3 apples. Bake.")).toEqual(flat);
    expect(ingredientGroups(pie, "Family Favorite\n1 egg, ½ cup butter, 1 egg, 3 apples. Bake.")).toEqual(flat);
    expect(ingredientGroups(pie, "Crust: 1 egg, ½ cup butter. Filling: 3 apples.")).toEqual(flat);
    expect(ingredientGroups(pie, "Filling: 1 egg, 3 apples. Crust: 1 egg, ½ cup butter.")).toEqual(flat);
  });
});

describe("ingredient checks", () => {
  const twice: RecipeCard = { ...card, ingredients: ["1 egg", "½ tsp salt", "1 egg"] };
  const key = recipeCardKey(MEMORY_ID, SAVED_AT, twice);

  it("ticks one of two identical lines without touching the other", () => {
    expect(isIngredientChecked(NO_INGREDIENT_CHECKS, key, 0)).toBe(false);
    const ticked = toggleIngredient(NO_INGREDIENT_CHECKS, key, 2);
    expect([0, 1, 2].map((index) => isIngredientChecked(ticked, key, index))).toEqual([false, false, true]);
    const both = toggleIngredient(ticked, key, 0);
    expect([0, 1, 2].map((index) => isIngredientChecked(both, key, index))).toEqual([true, false, true]);
    const unticked = toggleIngredient(both, key, 2);
    expect([0, 1, 2].map((index) => isIngredientChecked(unticked, key, index))).toEqual([true, false, false]);
    // Never mutated in place.
    expect(NO_INGREDIENT_CHECKS).toEqual({ key: null, checked: [] });
    expect(ticked.checked).toEqual([2]);
  });

  it("starts unticked for another card, saved version or memory", () => {
    const ticked = toggleIngredient(NO_INGREDIENT_CHECKS, key, 1);
    for (const other of [
      recipeCardKey(MEMORY_ID, SAVED_AT + 1, twice),
      recipeCardKey(MEMORY_ID + 1, SAVED_AT, twice),
      recipeCardKey(MEMORY_ID, SAVED_AT, { ...twice, ingredients: ["1 egg", "½ tsp salt", "2 eggs"] }),
    ]) {
      expect(other).not.toBe(key);
      expect(isIngredientChecked(ticked, other, 1)).toBe(false);
      expect(toggleIngredient(ticked, other, 0)).toEqual({ key: other, checked: [0] });
    }
    expect(recipeCardKey(MEMORY_ID, SAVED_AT, { ...twice })).toBe(key);
  });
});

describe("recipeCaptureModel", () => {
  const BODY = "Pancakes\n1½ cups flour\n2 eggs\nWhisk everything together and cook on a hot griddle.";
  const pills = (keywords: string[], input = ""): PillInput => ({ keywords, input });
  const capture = (overrides: Partial<RecipeCaptureInput> = {}) =>
    recipeCaptureModel({ me: ME, body: BODY, hasPhotos: false, pills: pills([]), saving: false, ...overrides });
  /** What Save commits: valid unfinished text is added; while that text is invalid Save stops (null). */
  const saveCommits = (value: PillInput): string[] | null => {
    const committed = applyKeywordInput(value.keywords, value.input, true);
    return committed.input ? null : committed.keywords;
  };
  const many = (count: number) => Array.from({ length: count }, (_, index) => `Keyword ${index + 1}`);
  const LONG = "x".repeat(41);

  it("offers + Recipe for a note with text, adding one ordinary Recipe pill and nothing else", () => {
    expect(RECIPE_KEYWORD).toBe("Recipe");
    expect(capture()).toEqual({ keywords: [], quickAdd: pills(["Recipe"]), hint: null });
    const next = capture({ pills: pills(["Breakfast", "Family"]) }).quickAdd!;
    expect(next).toEqual(pills(["Breakfast", "Family", "Recipe"]));
    expect(saveCommits(next)).toEqual(["Breakfast", "Family", "Recipe"]);
    // Once added, the quick action is gone and the explanation shows.
    expect(capture({ pills: next })).toEqual({ keywords: ["Breakfast", "Family", "Recipe"], quickAdd: null, hint: RECIPE_CAPTURE_TEXT.text });
  });

  it("never sends a request", async () => {
    const server = fakeFetch(() => json(200, reply(IDLE)));
    const added = capture({ pills: pills(["Breakfast"]) }).quickAdd!;
    capture({ pills: added });
    capture({ pills: pills(["Breakfast"]) });
    await settle();
    expect(server.calls).toHaveLength(0);
  });

  it("doesn't duplicate Recipe selected in any spelling; other keywords containing the word don't count", () => {
    for (const keyword of ["Recipe", "recipe", "RECIPE", " Recipe "]) {
      expect(capture({ pills: pills(["Dinner", keyword]) })).toMatchObject({ quickAdd: null, hint: RECIPE_CAPTURE_TEXT.text });
    }
    for (const keyword of ["recipes", "family recipe", "#recipe", "Recipe card"]) {
      expect(capture({ pills: pills([keyword]) })).toMatchObject({ quickAdd: pills([keyword, "Recipe"]), hint: null });
    }
  });

  it("counts valid unfinished text the way Save does, and keeps it as typed when adding Recipe", () => {
    // Typed but not added yet: Save would commit it, so it already counts.
    for (const input of ["recipe", "Recipe", " RECIPE"]) {
      expect(capture({ pills: pills(["Dinner"], input) })).toEqual({ keywords: ["Dinner", input.trim()], quickAdd: null, hint: RECIPE_CAPTURE_TEXT.text });
    }
    // Other unfinished text stays exactly as typed; Recipe is appended to the pills and Save commits both.
    for (const input of ["Dinn", "rec", "Weeknight ", "  "]) {
      const next = capture({ pills: pills(["Breakfast"], input) }).quickAdd!;
      expect(next).toEqual(pills(["Breakfast", "Recipe"], input));
      expect(saveCommits(next)).toEqual(["Breakfast", "Recipe", ...(input.trim() ? [input.trim()] : [])]);
    }
  });

  it("reads pasted lists with the shared rules", () => {
    // Pasting splits the complete parts into pills, as the Keywords control does.
    const pasted = applyKeywordInput(["Breakfast"], "Dinner, recipe, Weeknight");
    expect(pasted).toEqual(pills(["Breakfast", "Dinner", "recipe"], "Weeknight"));
    expect(capture({ pills: pasted })).toMatchObject({ quickAdd: null, hint: RECIPE_CAPTURE_TEXT.text });
    // A paste that would break the limit stays in the input, so Save is blocked and nothing in it counts yet.
    const blocked = applyKeywordInput(many(9), "Recipe, Dinner, Lunch");
    expect(blocked).toEqual(pills(many(9), "Recipe, Dinner, Lunch"));
    expect(capture({ pills: blocked })).toEqual({ keywords: many(9), quickAdd: null, hint: null });
  });

  it("suppresses the quick action while the unfinished text is invalid, and never touches that text", () => {
    expect(capture({ pills: pills(["Breakfast"], LONG) })).toEqual({ keywords: ["Breakfast"], quickAdd: null, hint: null });
    // A Recipe pill already selected still explains itself.
    expect(capture({ pills: pills(["Recipe"], LONG) })).toEqual({ keywords: ["Recipe"], quickAdd: null, hint: RECIPE_CAPTURE_TEXT.text });
    // Recipe typed beside invalid text isn't counted: Save won't commit it until the text is fixed.
    expect(capture({ pills: pills([], `Recipe, ${LONG}`) })).toEqual({ keywords: [], quickAdd: null, hint: null });
  });

  it("never displaces a keyword at the ten-keyword limit", () => {
    expect(MAX_CUSTOM_KEYWORDS).toBe(10);
    expect(capture({ pills: pills(many(10)) })).toMatchObject({ quickAdd: null, hint: null });
    // Nine pills and a valid unfinished keyword already make ten when saved.
    expect(capture({ pills: pills(many(9), "Dinner") })).toMatchObject({ keywords: [...many(9), "Dinner"], quickAdd: null });
    // Nine pills and nothing typed: Recipe is the tenth.
    const next = capture({ pills: pills(many(9)) }).quickAdd!;
    expect(next).toEqual(pills([...many(9), "Recipe"]));
    expect(saveCommits(next)).toHaveLength(10);
    expect(capture({ pills: next })).toMatchObject({ quickAdd: null, hint: RECIPE_CAPTURE_TEXT.text });
    // A restored draft that already breaks the rules is left alone.
    expect(capture({ pills: pills([...many(8), LONG]) }).quickAdd).toBeNull();
    expect(capture({ pills: pills(many(11)) }).quickAdd).toBeNull();
  });

  it("drops the explanation when the Recipe pill is removed the normal way", () => {
    const added = capture({ pills: pills(["Breakfast"]) }).quickAdd!;
    const removed = pills(added.keywords.filter((keyword) => keyword !== RECIPE_KEYWORD), added.input);
    expect(capture({ pills: removed })).toEqual({ keywords: ["Breakfast"], quickAdd: pills(["Breakfast", "Recipe"]), hint: null });
  });

  it("needs note text: no quick action without it, and a photo alone is explained", () => {
    for (const body of ["", "   ", "\n\t"]) {
      expect(capture({ body })).toEqual({ keywords: [], quickAdd: null, hint: null });
      expect(capture({ body, hasPhotos: true })).toEqual({ keywords: [], quickAdd: null, hint: null });
      expect(capture({ body, hasPhotos: true, pills: pills(["Recipe"]) })).toMatchObject({ quickAdd: null, hint: RECIPE_CAPTURE_TEXT.needsText });
      expect(capture({ body, hasPhotos: true, pills: pills([], "recipe") }).hint).toBe(RECIPE_CAPTURE_TEXT.needsText);
      // Nothing to save at all, so nothing to explain.
      expect(capture({ body, pills: pills(["Recipe"]) }).hint).toBeNull();
    }
    // With text, photos change nothing.
    expect(capture({ hasPhotos: true, pills: pills(["Recipe"]) }).hint).toBe(RECIPE_CAPTURE_TEXT.text);
  });

  it("leaves Recipe an ordinary keyword with Claude off: no quick action and no formatting claim", () => {
    for (const aiEnabled of [false, undefined, null, "true", 1]) {
      const me = { ...ME, aiEnabled };
      expect(capture({ me })).toEqual({ keywords: [], quickAdd: null, hint: null });
      expect(capture({ me, pills: pills(["Recipe"]) })).toEqual({ keywords: ["Recipe"], quickAdd: null, hint: null });
      expect(capture({ me, body: "", hasPhotos: true, pills: pills(["Recipe"]) }).hint).toBeNull();
    }
  });

  it("keeps the ordinary keyword experience on an older server or without a session", () => {
    for (const me of [LEGACY_ME, null, undefined, { ...ME, capabilities: "recipe-v1" }, ...MALFORMED_CAPABILITY_MES]) {
      expect(capture({ me })).toEqual({ keywords: [], quickAdd: null, hint: null });
      expect(capture({ me, pills: pills(["Recipe"], "Dinner") })).toEqual({ keywords: ["Recipe", "Dinner"], quickAdd: null, hint: null });
    }
  });

  it("isn't offered while a save is uploading; a selected Recipe still explains itself", () => {
    expect(capture({ saving: true }).quickAdd).toBeNull();
    expect(capture({ saving: true, pills: pills(["Recipe"]) }).hint).toBe(RECIPE_CAPTURE_TEXT.text);
  });

  it("explains the extra Claude pass and keeps the original, without promising a ready card", () => {
    expect(RECIPE_CAPTURE_TEXT.text).toMatch(/Claude for one more pass/);
    expect(RECIPE_CAPTURE_TEXT.text).toMatch(/after the note syncs/);
    expect(RECIPE_CAPTURE_TEXT.text).toMatch(/original note stays/);
    expect(RECIPE_CAPTURE_TEXT.needsText).toMatch(/saved note text/);
    for (const text of Object.values(RECIPE_CAPTURE_TEXT)) expect(text).not.toMatch(/\bready\b|\bnow\b|automatic/i);
  });
});

describe("Claude settings copy", () => {
  const ORIGINAL = "A question sends Claude up to 50 of your notes, the best matches first. Each new note is sent once to be tagged.";

  it("keeps the original copy on an older server", () => {
    for (const me of [LEGACY_ME, null, { ...ME, capabilities: ["photo-text"] }, ...MALFORMED_CAPABILITY_MES]) {
      expect(claudeSettingsCopy(me)).toEqual({ uses: "Ask and auto-tagging use", sending: [ORIGINAL] });
    }
  });

  it("on a recipe-v1 server explains the extra text-only call, earlier notes and that they aren't backfilled", () => {
    const copy = claudeSettingsCopy(ME);
    expect(copy.uses).toBe("Ask, auto-tagging and recipe cards use");
    expect(copy.sending).toEqual([`${CLAUDE_SETTINGS_TEXT.ask} ${CLAUDE_SETTINGS_TEXT.taggingAndRecipes}`, CLAUDE_SETTINGS_TEXT.earlierRecipes]);
    const all = copy.sending.join(" ");
    expect(all.startsWith(CLAUDE_SETTINGS_TEXT.ask)).toBe(true);
    expect(all).not.toMatch(/sent once to be tagged/);
    expect(all).toMatch(/Recipe keyword is sent one more time, text only/);
    expect(all).toMatch(/aren’t formatted automatically/);
    expect(all).toMatch(/open it, add the Recipe keyword, save, then choose Format recipe/);
  });

  it("labels the shared enrich count as note processing calls on a recipe-v1 server, keeping the count", () => {
    expect(enrichmentUsagePart(1, ME)).toBe("1 note processing call");
    expect(enrichmentUsagePart(0, ME)).toBe("0 note processing calls");
    expect(enrichmentUsagePart(7, ME)).toBe("7 note processing calls");
    expect(enrichmentUsagePart(7, ME_AI_OFF)).toBe("7 note processing calls");
    expect(enrichmentUsagePart(1, LEGACY_ME)).toBe("1 note tagged");
    expect(enrichmentUsagePart(7, LEGACY_ME)).toBe("7 notes tagged");
    expect(enrichmentUsagePart(7, null)).toBe("7 notes tagged");
  });
});
