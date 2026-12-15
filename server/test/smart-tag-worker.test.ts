import Anthropic from "@anthropic-ai/sdk";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RecipeCard, RecipeState } from "../../shared/recipe.js";
import { UsageLog, type LlmRequest, type LlmResult } from "../src/ai.js";
import { openDb } from "../src/db.js";
import { Enricher } from "../src/enrich.js";
import type { MemoryChange } from "../src/memories.js";
import { buildRecipeRequest, RECIPE_PROMPT } from "../src/recipe.js";
import { RECIPE_FORMAT_VERSION, SmartTagStore, sourceDigest } from "../src/smartTags.js";
import { SmartTagWorker } from "../src/smartTagWorker.js";
import { FakeLlm } from "./fakeLlm.js";
import { fakeJpeg, makeContext, type TestContext } from "./helpers.js";

type Reply = Partial<LlmResult> | Error;

interface Hold {
  /** Resolves once the held call is under way. */
  called: Promise<void>;
  /** Lets the held call answer with the reply the fake would have given. */
  release: () => void;
}

/** The fake Claude, except that a call can be held open until the test lets it answer: races without sleeping. */
class HeldLlm extends FakeLlm {
  private readonly waiting: { start: () => void; answered: Promise<void> }[] = [];
  readonly holds: Hold[] = [];

  /** Holds the next call open until `release`. */
  holdNext(): Hold {
    let start!: () => void;
    let release!: () => void;
    const called = new Promise<void>((resolve) => (start = resolve));
    const answered = new Promise<void>((resolve) => (release = resolve));
    this.waiting.push({ start, answered });
    const hold = { called, release };
    this.holds.push(hold);
    return hold;
  }

  override async complete(request: LlmRequest): Promise<LlmResult> {
    const wait = this.waiting.shift();
    const reply = super.complete(request);
    if (!wait) return reply;
    reply.catch(() => {});
    wait.start();
    await wait.answered;
    return reply;
  }
}

const SWEEP_MS = 15 * 60 * 1000;
const PANCAKES = "Pancakes\n2 cups flour\nWhisk, then fry in butter.";
const TOAST = "Toast\n2 slices bread\nToast the bread.";
const TEA = "Tea\n1 tea bag\nSteep for 3 minutes.";
const WAFFLES = "Waffles\n2 cups flour\nCook in the iron.";
const CREPES = "Crepes\n1 cup flour\nCook thin.";
const SCONES = "Scones\n3 cups flour\nBake until golden.";

/** The card the fake reads from one of the notes above: its title, its ingredient and its step. */
function cardFor(body: string): RecipeCard {
  const [title = "", ingredient = "", step = ""] = body.split("\n");
  return { title, servings: "", prepTime: "", cookTime: "", ingredients: [ingredient], steps: [step], notes: [] };
}
const cardReply = (body: string): Reply => ({ json: { isRecipe: true, ...cardFor(body) } });
const NOT_A_RECIPE = { isRecipe: false, title: "", servings: "", prepTime: "", cookTime: "", ingredients: [], steps: [], notes: [] };

let ctx: TestContext | null = null;
let worker: SmartTagWorker | null = null;
let enricher: Enricher | null = null;
/** The worker's Claude: answers each note with `answers`, or with its card. */
let llm: HeldLlm | null = null;
/** Auto-tagging's Claude. */
let tagLlm: FakeLlm;
let answers: Map<string, Reply>;
let usage: UsageLog;
let logged: string[];

afterEach(async () => {
  for (const hold of llm?.holds ?? []) hold.release();
  worker?.stop();
  await worker?.idle();
  await enricher?.idle();
  enricher?.stop();
  vi.useRealTimers();
  vi.restoreAllMocks();
  ctx?.cleanup();
  ctx = null;
  worker = null;
  enricher = null;
  llm = null;
});

/** A store with the worker, and with auto-tagging and photo captions running as in the app when `enrich` is set. */
function setup(options: { enrich?: boolean } = {}): TestContext {
  answers = new Map();
  logged = [];
  const recipeLlm = new HeldLlm((request) => {
    const body = String(request.content);
    return answers.get(body) ?? cardReply(body);
  });
  llm = recipeLlm;
  tagLlm = new FakeLlm((request) =>
    Array.isArray(request.content)
      ? { json: { caption: "A stack of pancakes on a plate", text: "" } }
      : { json: { category: "hobbies", tags: ["breakfast"] } },
  );
  const context = makeContext({
    setup: ({ store, db, clock }) => {
      if (options.enrich) {
        enricher = new Enricher({
          store,
          llm: tagLlm,
          usage: new UsageLog(db, () => clock.now),
          captionsEnabled: () => true,
          log: () => {},
        });
        enricher.attach();
      }
      return {};
    },
  });
  ctx = context;
  usage = new UsageLog(context.db, () => context.clock.now);
  worker = new SmartTagWorker({
    smartTags: context.store.smartTags,
    llm: recipeLlm,
    usage,
    log: (message) => logged.push(message),
  });
  return context;
}

const c = (): TestContext => ctx!;
const w = (): SmartTagWorker => worker!;
const claude = (): HeldLlm => llm!;
const smart = () => c().store.smartTags;
const state = (id: number): RecipeState => smart().recipeState(id);
const sent = () => claude().requests.map((request) => request.content);

/** A capture tagged Recipe, saved by a server that queues recipe requests. It doesn't wake the worker. */
async function capture(body: string, customKeywords = ["Recipe", "Family"]): Promise<number> {
  return (await c().store.create({ body, customKeywords }, { requestRecipe: true })).memory.id;
}

function jobRow(id: number) {
  return c().db.prepare(`SELECT request_id, state FROM smart_tag_jobs WHERE memory_id = ?`).get(id) as
    | { request_id: string; state: string }
    | undefined;
}

function usageRows() {
  return c().db.prepare(`SELECT kind, model, input_tokens, output_tokens FROM ai_usage ORDER BY id`).all() as {
    kind: string;
    model: string;
    input_tokens: number;
    output_tokens: number;
  }[];
}

async function drain(): Promise<void> {
  w().kick();
  await w().idle();
}

/** Nothing in the log may carry a note, the prompt, a raw reply or a provider's error text. */
function expectSafeLogs(...secrets: string[]): void {
  const text = logged.join("\n");
  for (const secret of [PANCAKES, "2 cups flour", "Whisk", RECIPE_PROMPT.slice(0, 40), ...secrets]) {
    expect(text).not.toContain(secret);
  }
}

describe("formatting pending recipes in the background", () => {
  it("can retry a previously rejected labelled recipe without an edit or an automatic second request", async () => {
    setup();
    const body = "Garden soup\nStock: 5–7 cups\nPeas: 2 cups\nSalt: ½ tsp\nSimmer gently";
    const request = buildRecipeRequest(body);
    const id = await capture(body);
    const before = c().store.require(id);
    answers.set(String(request.content), { json: null });
    await drain();
    expect(state(id)).toEqual({ status: "failed", reason: "invalid_reply" });
    await drain();
    expect(claude().requests).toEqual([request]);
    answers.set(String(request.content), {
      json: { isRecipe: true, title: 1, servings: "", prepTime: "", cookTime: "", ingredients: [2, 3, 4], steps: [5], notes: [] },
    });
    expect(smart().request(id, "recipe", { retry: true })).toMatchObject({ status: "requested" });
    await drain();
    expect(state(id)).toEqual({
      status: "ready",
      card: {
        title: "Garden soup", servings: "", prepTime: "", cookTime: "",
        ingredients: ["Stock: 5–7 cups", "Peas: 2 cups", "Salt: ½ tsp"], steps: ["Simmer gently"], notes: [],
      },
    });
    expect(c().store.require(id)).toEqual(before);
    expect(claude().requests).toEqual([request, request]);
    expect(usageRows()).toHaveLength(2);
    expectSafeLogs("Garden soup", "Peas: 2 cups", String(request.content));
  });

  it("drains a request already pending at startup, sending only the saved note, once", async () => {
    setup();
    const id = await capture(PANCAKES);
    const before = c().store.require(id);
    expect(state(id)).toEqual({ status: "pending" });

    w().start();
    await w().idle();
    expect(claude().requests).toEqual([buildRecipeRequest(PANCAKES)]);
    expect(state(id)).toEqual({ status: "ready", card: cardFor(PANCAKES) });
    expect(usageRows()).toEqual([{ kind: "enrich", model: "claude-haiku-5-5", input_tokens: 1000, output_tokens: 50 }]);
    // The memory itself is left as it was saved.
    expect(c().store.require(id)).toEqual(before);
    expect(logged).toEqual([]);
  });

  it("kick returns at once and never runs inside the caller's transaction", async () => {
    setup();
    const id = (await c().store.create({ body: TOAST, customKeywords: ["Recipe"] })).memory.id;
    c().db.transaction(() => {
      expect(smart().request(id, "recipe")).toMatchObject({ status: "requested" });
      w().kick();
      expect(claude().requests).toHaveLength(0);
    })();
    expect(claude().requests).toHaveLength(0);
    await w().idle();
    expect(sent()).toEqual([TOAST]);
    expect(state(id)).toEqual({ status: "ready", card: cardFor(TOAST) });
  });

  it("saves a negative answer as not_recipe and a cut-off, refused or malformed reply as invalid_reply, recording each reply once", async () => {
    setup();
    const notes = [PANCAKES, TOAST, TEA, WAFFLES, CREPES];
    answers.set(PANCAKES, { json: NOT_A_RECIPE, inputTokens: 11 });
    answers.set(TOAST, { json: { isRecipe: true, ...cardFor(TOAST) }, stopReason: "max_tokens", inputTokens: 12 });
    answers.set(TEA, { json: null, stopReason: "refusal", inputTokens: 13 });
    answers.set(WAFFLES, { json: { isRecipe: true, title: "Waffles" }, inputTokens: 14 });
    answers.set(CREPES, { json: { isRecipe: true, ...cardFor(CREPES), ingredients: ["3 cups flour"] }, inputTokens: 15 });
    const ids: number[] = [];
    for (const note of notes) ids.push(await capture(note));
    const record = vi.spyOn(usage, "record");

    w().start();
    await w().idle();
    expect(sent()).toEqual(notes);
    expect(ids.map(state)).toEqual([
      { status: "failed", reason: "not_recipe" },
      { status: "failed", reason: "invalid_reply" },
      { status: "failed", reason: "invalid_reply" },
      { status: "failed", reason: "invalid_reply" },
      { status: "failed", reason: "invalid_reply" },
    ]);
    const recorded = [
      ["enrich", 11],
      ["enrich", 12],
      ["enrich", 13],
      ["enrich", 14],
      ["enrich", 15],
    ];
    expect(record.mock.calls.map(([kind, result]) => [kind, result.inputTokens])).toEqual(recorded);
    expect(usageRows().map((row) => [row.kind, row.input_tokens])).toEqual(recorded);
    expectSafeLogs(TOAST, TEA, WAFFLES, "3 cups flour", "isRecipe");

    // Failures wait for the user to ask again.
    await drain();
    expect(claude().requests).toHaveLength(notes.length);
  });

  it("marks a request unavailable when the call throws, records no usage for it, and goes on to the next", async () => {
    setup();
    const offline = await capture(PANCAKES);
    const broken = await capture(TOAST);
    const next = await capture(TEA);
    answers.set(PANCAKES, new Anthropic.APIConnectionError({ message: "offline; key sk-ant-api03-secret" }));
    answers.set(TOAST, new Error(`upstream echoed the request: ${TOAST}`));

    w().start();
    await w().idle();
    expect(sent()).toEqual([PANCAKES, TOAST, TEA]);
    expect(state(offline)).toEqual({ status: "failed", reason: "unavailable" });
    expect(state(broken)).toEqual({ status: "failed", reason: "unavailable" });
    expect(state(next)).toEqual({ status: "ready", card: cardFor(TEA) });
    expect(usageRows()).toHaveLength(1);
    expect(logged.length).toBeGreaterThan(0);
    expectSafeLogs(TOAST, "sk-ant", "offline", "upstream");

    // An explicit retry is the only thing that sends it again.
    await drain();
    expect(claude().requests).toHaveLength(3);
    answers.delete(PANCAKES);
    expect(smart().request(offline, "recipe", { retry: true })).toMatchObject({ status: "requested" });
    await drain();
    expect(sent()).toEqual([PANCAKES, TOAST, TEA, PANCAKES]);
    expect(state(offline)).toEqual({ status: "ready", card: cardFor(PANCAKES) });
    expect(usageRows()).toHaveLength(2);
  });

  it("sweeps for pending work every 15 minutes, never resends ready or failed work, and never infers new work", async () => {
    setup();
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const ready = await capture(PANCAKES);
    const failed = await capture(WAFFLES);
    answers.set(WAFFLES, new Error("overloaded"));
    w().start();
    await w().idle();
    expect(state(ready)).toMatchObject({ status: "ready" });
    expect(state(failed)).toEqual({ status: "failed", reason: "unavailable" });
    expect(vi.getTimerCount()).toBe(1);

    // Tagged Recipe but never requested: no work is inferred from the notes themselves.
    const unrequested = (await c().store.create({ body: TEA, customKeywords: ["Recipe"] })).memory.id;
    // Requested without waking the worker, as a restart would leave it.
    const quiet = (await c().store.create({ body: TOAST, customKeywords: ["Recipe"] })).memory.id;
    expect(smart().request(quiet, "recipe")).toMatchObject({ status: "requested" });

    vi.advanceTimersByTime(SWEEP_MS - 1);
    await w().idle();
    expect(sent()).toEqual([PANCAKES, WAFFLES]);
    vi.advanceTimersByTime(1);
    await w().idle();
    expect(sent()).toEqual([PANCAKES, WAFFLES, TOAST]);
    expect(state(quiet)).toEqual({ status: "ready", card: cardFor(TOAST) });

    // A second sweep after ready and failed work sends nothing.
    vi.advanceTimersByTime(SWEEP_MS);
    await w().idle();
    expect(sent()).toEqual([PANCAKES, WAFFLES, TOAST]);
    expect(state(ready)).toEqual({ status: "ready", card: cardFor(PANCAKES) });
    expect(state(failed)).toEqual({ status: "failed", reason: "unavailable" });
    expect(jobRow(unrequested)).toBeUndefined();

    w().stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(smart().request(unrequested, "recipe")).toMatchObject({ status: "requested" });
    vi.advanceTimersByTime(SWEEP_MS);
    w().kick();
    w().start();
    await w().idle();
    expect(claude().requests).toHaveLength(3);
  });

  it("uses one unreferenced 15-minute timer, cleared on stop", () => {
    setup();
    const setTimer = vi.spyOn(globalThis, "setInterval");
    const clearTimer = vi.spyOn(globalThis, "clearInterval");
    w().start();
    w().start();
    expect(setTimer).toHaveBeenCalledTimes(1);
    expect(setTimer.mock.calls[0]![1]).toBe(SWEEP_MS);
    const timer = setTimer.mock.results[0]!.value as NodeJS.Timeout;
    expect(timer.hasRef()).toBe(false);
    w().stop();
    expect(clearTimer).toHaveBeenCalledWith(timer);
  });

  it("serializes drains: overlapping kicks and sweeps send each attempt once, and work added during a call is picked up", async () => {
    setup();
    const first = await capture(PANCAKES);
    const hold = claude().holdNext();
    w().start();
    await hold.called;

    // While the call is out: more kicks, another start, and no transaction is held open.
    w().kick();
    w().kick();
    w().start();
    expect(c().db.inTransaction).toBe(false);
    const second = await capture(TOAST);
    const third = await capture(TEA);
    w().kick();
    expect(sent()).toEqual([PANCAKES]);

    hold.release();
    await w().idle();
    expect(sent()).toEqual([PANCAKES, TOAST, TEA]);
    expect([first, second, third].map(state)).toEqual([
      { status: "ready", card: cardFor(PANCAKES) },
      { status: "ready", card: cardFor(TOAST) },
      { status: "ready", card: cardFor(TEA) },
    ]);
    expect(usageRows()).toHaveLength(3);
  });

  const EDITS: [string, (id: number) => Promise<unknown>][] = [
    ["its note is edited", (id) => c().store.update(id, { body: SCONES })],
    ["it loses the Recipe keyword", (id) => c().store.update(id, { customKeywords: ["Family"] })],
    ["it is marked outdated", (id) => c().store.update(id, { archived: true })],
    ["it is deleted", (id) => c().store.delete(id)],
  ];

  it.each(EDITS)("drops a reply that arrives after %s, still records it, and goes on", async (_name, edit) => {
    setup();
    const id = await capture(PANCAKES);
    const next = await capture(WAFFLES);
    const hold = claude().holdNext();
    w().start();
    await hold.called;
    await edit(id);
    hold.release();
    await w().idle();

    expect(sent()).toEqual([PANCAKES, WAFFLES]);
    expect(jobRow(id)).toBeUndefined();
    expect(state(id)).toEqual({ status: "idle" });
    expect(state(next)).toEqual({ status: "ready", card: cardFor(WAFFLES) });
    expect(usageRows()).toHaveLength(2);

    // Edits never start work: nothing more is sent.
    await drain();
    expect(claude().requests).toHaveLength(2);
  });

  it("drops a failure that arrives after its note changed, without saving it over the newer request", async () => {
    setup();
    const id = await capture(PANCAKES);
    answers.set(PANCAKES, new Error("timeout"));
    const hold = claude().holdNext();
    w().start();
    await hold.called;
    await c().store.update(id, { body: TOAST });
    expect(smart().request(id, "recipe")).toMatchObject({ status: "requested" });
    hold.release();
    await w().idle();

    expect(sent()).toEqual([PANCAKES, TOAST]);
    expect(state(id)).toEqual({ status: "ready", card: cardFor(TOAST) });
    expect(usageRows()).toHaveLength(1);
  });

  it("never saves a superseded card over the newer request for the edited note, and records both replies", async () => {
    setup();
    const id = await capture(PANCAKES);
    const hold = claude().holdNext();
    w().start();
    await hold.called;
    await c().store.update(id, { body: TOAST });
    expect(smart().request(id, "recipe")).toMatchObject({ status: "requested" });
    const newer = jobRow(id)!.request_id;
    hold.release();
    await w().idle();

    expect(sent()).toEqual([PANCAKES, TOAST]);
    expect(jobRow(id)).toEqual({ request_id: newer, state: "ready" });
    expect(state(id)).toEqual({ status: "ready", card: cardFor(TOAST) });
    expect(usageRows()).toHaveLength(2);
  });

  it("stops during a call without touching the closed database, and the next process picks the request up", async () => {
    const context = setup();
    const id = await capture(PANCAKES);
    const requestId = jobRow(id)!.request_id;
    const hold = claude().holdNext();
    w().start();
    await hold.called;

    w().stop();
    w().kick();
    w().start();
    context.db.close();
    hold.release();
    await w().idle();
    expect(claude().requests).toHaveLength(1);
    // Any read or write on the closed database would have thrown and been logged.
    expect(logged).toEqual([]);

    const db = openDb(join(context.dir, "recall.db"));
    const smartTags = new SmartTagStore(db, () => context.clock.now);
    const restarted = new FakeLlm((request) => cardReply(String(request.content)));
    const next = new SmartTagWorker({ smartTags, llm: restarted, usage: new UsageLog(db), log: (message) => logged.push(message) });
    try {
      expect(db.prepare(`SELECT request_id, state FROM smart_tag_jobs WHERE memory_id = ?`).get(id)).toEqual({
        request_id: requestId,
        state: "pending",
      });
      expect(db.prepare(`SELECT count(*) AS n FROM ai_usage`).get()).toEqual({ n: 0 });
      next.start();
      await next.idle();
      expect(restarted.requests.map((request) => request.content)).toEqual([PANCAKES]);
      expect(smartTags.recipeState(id)).toEqual({ status: "ready", card: cardFor(PANCAKES) });
      expect(db.prepare(`SELECT count(*) AS n FROM ai_usage`).get()).toEqual({ n: 1 });
    } finally {
      next.stop();
      await next.idle();
      db.close();
    }
  });

  it("stopped during a failing call, saves no failure", async () => {
    setup();
    const id = await capture(PANCAKES);
    answers.set(PANCAKES, new Error("offline"));
    const hold = claude().holdNext();
    w().start();
    await hold.called;
    w().stop();
    hold.release();
    await w().idle();
    expect(state(id)).toEqual({ status: "pending" });
    expect(usageRows()).toEqual([]);
    expect(logged).toEqual([]);
  });

  it("survives storage errors without a hot loop, an unhandled rejection or a second call", async () => {
    setup();
    const first = await capture(PANCAKES);
    const second = await capture(TOAST);
    const storageError = () =>
      Object.assign(new Error(`disk I/O error while reading ${PANCAKES}`), { code: "SQLITE_IOERR" });

    // The queue can't be read: this drain ends and the next one tries again.
    const pending = vi.spyOn(smart(), "pending").mockImplementationOnce(() => {
      throw storageError();
    });
    w().start();
    await w().idle();
    expect(pending).toHaveBeenCalledTimes(1);
    expect(claude().requests).toHaveLength(0);
    expect(state(first)).toEqual({ status: "pending" });

    // One request can't be read and another's reply can't be saved: the first waits for the next drain, and the
    // second's reply is kept and saved then, without asking Claude again.
    vi.spyOn(smart(), "dispatch").mockImplementationOnce(() => {
      throw storageError();
    });
    vi.spyOn(smart(), "finish").mockImplementationOnce(() => {
      throw storageError();
    });
    await drain();
    expect(sent()).toEqual([TOAST]);
    expect(state(first)).toEqual({ status: "pending" });
    expect(state(second)).toEqual({ status: "pending" });
    expect(usageRows()).toHaveLength(1);

    await drain();
    expect(sent()).toEqual([TOAST, PANCAKES]);
    expect(state(first)).toEqual({ status: "ready", card: cardFor(PANCAKES) });
    expect(state(second)).toEqual({ status: "ready", card: cardFor(TOAST) });
    expect(usageRows()).toHaveLength(2);

    // Usage that can't be recorded doesn't cost the card.
    const third = await capture(TEA);
    vi.spyOn(usage, "record").mockImplementationOnce(() => {
      throw storageError();
    });
    await drain();
    expect(state(third)).toEqual({ status: "ready", card: cardFor(TEA) });
    expect(sent()).toEqual([TOAST, PANCAKES, TEA]);

    expect(logged.join("\n")).toContain("SQLITE_IOERR");
    expectSafeLogs("disk I/O error");
  });

  it("leaves rows of unknown kinds and format versions alone, without spinning", async () => {
    setup();
    const future = (await c().store.create({ body: PANCAKES, customKeywords: ["Recipe"] })).memory.id;
    const other = (await c().store.create({ body: TOAST, customKeywords: ["Recipe", "Shopping"] })).memory.id;
    const insert = c().db.prepare(
      `INSERT INTO smart_tag_jobs (memory_id, kind, request_id, source_digest, format_version, state, requested_at)
       VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
    );
    insert.run(future, "recipe", "future-format-request", sourceDigest(PANCAKES), RECIPE_FORMAT_VERSION + 1, 1);
    insert.run(other, "shopping", "other-kind-request", sourceDigest(TOAST), 1, 1);
    const rows = () => c().db.prepare(`SELECT * FROM smart_tag_jobs ORDER BY memory_id`).all();
    const before = rows();
    const pending = vi.spyOn(smart(), "pending");

    w().start();
    await w().idle();
    await drain();
    expect(claude().requests).toEqual([]);
    expect(rows()).toEqual(before);
    // One look at the queue per drain.
    expect(pending).toHaveBeenCalledTimes(2);
  });

  it("adds no auto-tagging, caption or embedding work to a memory, whatever the outcome", async () => {
    const context = setup({ enrich: true });
    const photo = { full: fakeJpeg("pancakes"), thumb: fakeJpeg("pancakes-thumb") };
    const withPhoto = (
      await c().store.create({ body: PANCAKES, customKeywords: ["Recipe"], photos: [photo] }, { requestRecipe: true })
    ).memory.id;
    const failing = await capture(WAFFLES);
    const declined = await capture(TEA);
    await enricher!.idle();
    expect(tagLlm.requests.some((request) => Array.isArray(request.content))).toBe(true);
    expect(c().store.require(withPhoto).photos[0]!.caption).toBe("A stack of pancakes on a plate");

    const tagCalls = tagLlm.requests.length;
    const embeds = context.embedder.documentCalls;
    const memories = c().store.all();
    const changes: MemoryChange[] = [];
    c().store.onChange((change) => {
      changes.push(change);
    });
    answers.set(WAFFLES, new Error("offline"));
    answers.set(TEA, { json: NOT_A_RECIPE });

    w().start();
    await w().idle();
    expect(state(withPhoto)).toEqual({ status: "ready", card: cardFor(PANCAKES) });
    expect(state(failing)).toEqual({ status: "failed", reason: "unavailable" });
    expect(state(declined)).toEqual({ status: "failed", reason: "not_recipe" });
    answers.delete(WAFFLES);
    expect(smart().request(failing, "recipe", { retry: true })).toMatchObject({ status: "requested" });
    await drain();
    expect(state(failing)).toEqual({ status: "ready", card: cardFor(WAFFLES) });

    enricher!.sweep();
    await enricher!.idle();
    expect(tagLlm.requests).toHaveLength(tagCalls);
    expect(context.embedder.documentCalls).toBe(embeds);
    expect(c().store.all()).toEqual(memories);
    expect(changes).toEqual([]);
    // Only the saved notes went out: no photo, caption, photo text or tag.
    expect(sent()).toEqual([PANCAKES, WAFFLES, TEA, WAFFLES]);
    expect(claude().requests.every((request) => request.system === RECIPE_PROMPT)).toBe(true);
  });
});
