import { afterEach, describe, expect, it, vi } from "vitest";
import { KEYWORD_CAPTURE_CAPABILITY, KEYWORD_RENAME_CAPABILITY } from "../../shared/keywords.js";
import { RECIPE_CAPABILITY, type RecipeCard, type RecipeResponse } from "../../shared/recipe.js";
import {
  PHOTO_TEXT_CAPABILITY,
  type CreatedApiToken,
  type MeResponse,
  type Memory,
  type ReconcileResponse,
} from "../../shared/types.js";
import { UsageLog, type LlmRequest, type LlmResult } from "../src/ai.js";
import { ENRICH_PROMPT, Enricher } from "../src/enrich.js";
import { exportJson, exportMarkdown, exportSnapshot } from "../src/export.js";
import { RECIPE_PROMPT } from "../src/recipe.js";
import { SmartTagWorker } from "../src/smartTagWorker.js";
import { FakeLlm } from "./fakeLlm.js";
import { client, login, makeContext, memoryForm, type TestContext } from "./helpers.js";

type Reply = Partial<LlmResult> | Error;

interface Hold {
  /** Resolves once the held call is under way. */
  called: Promise<void>;
  /** Lets the held call answer with the reply the fake would have given. */
  release: () => void;
}

/**
 * One fake Claude for auto-tagging and recipe cards, as the app shares one. Calls are told apart by their system
 * prompt, and a recipe call can be held open until the test releases it: races without sleeping.
 */
class HeldLlm extends FakeLlm {
  private readonly waiting: { start: () => void; answered: Promise<void> }[] = [];
  readonly holds: Hold[] = [];

  /** Holds the next recipe call open until `release`. Tagging calls are never held. */
  holdNextRecipe(): Hold {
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
    const wait = request.system === RECIPE_PROMPT ? this.waiting.shift() : undefined;
    const reply = super.complete(request);
    if (!wait) return reply;
    reply.catch(() => {});
    wait.start();
    await wait.answered;
    return reply;
  }
}

const PANCAKES = "Pancakes\n2 cups flour\nWhisk, then fry in butter.";
const TOAST = "Toast\n2 slices bread\nToast the bread.";
const TEA = "Tea\n1 tea bag\nSteep for 3 minutes.";
const WAFFLES = "Waffles\n2 cups flour\nCook in the iron.";
const SCONES = "Scones\n3 cups flour\nBake until golden.";
const CREPES = "Crepes\n1 cup flour\nCook thin.";

/** The card the fake reads from one of the notes above: its title, its ingredient and its step. */
function cardFor(body: string): RecipeCard {
  const [title = "", ingredient = "", step = ""] = body.split("\n");
  return { title, servings: "", prepTime: "", cookTime: "", ingredients: [ingredient], steps: [step], notes: [] };
}
const cardReply = (body: string): Reply => ({ json: { isRecipe: true, ...cardFor(body) } });

let ctx: TestContext | null = null;
let llm: HeldLlm | null = null;
let worker: SmartTagWorker | null = null;
let enricher: Enricher | null = null;
/** Recipe replies by note; anything else gets its card. */
let answers: Map<string, Reply>;
/** What the app (not the worker) logged. */
let appLog: string[];

async function teardown(): Promise<void> {
  for (const hold of llm?.holds ?? []) hold.release();
  worker?.stop();
  await worker?.idle();
  await enricher?.idle();
  enricher?.stop();
  vi.restoreAllMocks();
  ctx?.cleanup();
  ctx = null;
  llm = null;
  worker = null;
  enricher = null;
}

afterEach(teardown);

interface SetupOptions {
  /** Whether the server has Claude (an Anthropic key). Default on. */
  ai?: boolean;
  /** Whether the app is given the recipe worker, when Claude is on. Default on. */
  worker?: boolean;
  /** Gives the app a kick that throws instead of the worker's. */
  brokenKick?: boolean;
}

/**
 * The app wired as `index.ts` wires it: with Claude, one shared fake for the enricher (auto-tagging) and the recipe
 * worker, one usage log, and the worker's kick injected into the app. The worker isn't started, so no sweep timer runs
 * unless a test starts it; every test stops it in `teardown`.
 */
async function setup(options: SetupOptions = {}): Promise<ReturnType<typeof client>> {
  const { ai = true, worker: withWorker = true, brokenKick = false } = options;
  answers = new Map();
  appLog = [];
  const fake = new HeldLlm((request) => {
    if (request.system === RECIPE_PROMPT) {
      const body = String(request.content);
      return answers.get(body) ?? cardReply(body);
    }
    if (request.system === ENRICH_PROMPT) return { json: { category: "hobbies", tags: ["breakfast"] } };
    return { json: null };
  });
  llm = fake;
  ctx = makeContext({
    setup: ({ store, db, clock }) => {
      const log = (message: string) => {
        appLog.push(message);
      };
      if (!ai) return { llm: null, log };
      const usage = new UsageLog(db, () => clock.now);
      enricher = new Enricher({ store, llm: fake, usage, log: () => {} });
      enricher.attach();
      worker = new SmartTagWorker({ smartTags: store.smartTags, llm: fake, usage, log: () => {} });
      const broken = {
        kick: () => {
          throw new Error(`kick failed while reading ${PANCAKES}`);
        },
      };
      const recipeWorker = !withWorker ? null : brokenKick ? broken : worker;
      return { llm: fake, usage, enricher, recipeWorker, log };
    },
  });
  return client(ctx.app, await login(ctx.app));
}

const c = (): TestContext => ctx!;
const claude = (): HeldLlm => llm!;
const recipeCalls = () => claude().requests.filter((request) => request.system === RECIPE_PROMPT);
const tagCalls = () => claude().requests.filter((request) => request.system === ENRICH_PROMPT);
const recipePath = (id: number | string) => `/api/memories/${id}/recipe`;

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

interface JobRow {
  memory_id: number;
  kind: string;
  request_id: string;
  source_digest: string;
  state: string;
}

function jobs(): JobRow[] {
  return c()
    .db.prepare(`SELECT memory_id, kind, request_id, source_digest, state FROM smart_tag_jobs ORDER BY memory_id`)
    .all() as JobRow[];
}

/** Lets auto-tagging and the recipe worker finish. Only call it while no recipe call is held. */
async function settle(): Promise<void> {
  await enricher?.idle();
  await worker?.idle();
}

function recipeForm(fields: Parameters<typeof memoryForm>[0], keywords: string[]): FormData {
  const form = memoryForm(fields);
  for (const keyword of keywords) form.append("customKeywords", keyword);
  return form;
}

const envelope = (memory: Pick<Memory, "id" | "updatedAt">, state: RecipeResponse["state"]): RecipeResponse => ({
  memoryId: memory.id,
  updatedAt: memory.updatedAt,
  state,
  ...(state.status === "ready" ? { revision: expect.stringMatching(/^[0-9a-f]{64}$/) } : {}),
});

describe("recipe capability", () => {
  it("is advertised in /api/me alongside the existing capabilities, with Claude on or off", async () => {
    expect(RECIPE_CAPABILITY).toBe("recipe-v1");
    for (const ai of [true, false]) {
      const api = await setup({ ai });
      const me = await json<MeResponse>(await api.get("/api/me"));
      expect(me.aiEnabled).toBe(ai);
      expect(me.capabilities).toEqual(
        expect.arrayContaining([
          KEYWORD_CAPTURE_CAPABILITY,
          KEYWORD_RENAME_CAPABILITY,
          PHOTO_TEXT_CAPABILITY,
          RECIPE_CAPABILITY,
        ]),
      );
      await teardown();
    }
  });
});

describe("capturing a note tagged Recipe", () => {
  it("answers before the card is made, ignores a replay, and leaves the note and its ordinary tags alone", async () => {
    const api = await setup();
    const hold = claude().holdNextRecipe();
    const capture = { body: PANCAKES, clientId: "pancakes-client-1", customKeywords: ["Recipe", "Breakfast"] };

    // The save answers while the recipe call is still held open: it never waits for Claude.
    const first = await api.postJson("/api/memories", capture);
    expect(first.status).toBe(201);
    const memory = await json<Memory>(first);
    await hold.called;
    expect(recipeCalls().map((request) => request.content)).toEqual([PANCAKES]);
    const [job] = jobs();
    expect(job).toMatchObject({ memory_id: memory.id, kind: "recipe", state: "pending" });

    // A retried save of the same capture returns it as saved: no second memory, request or call.
    const replay = await api.postJson("/api/memories", capture);
    expect(replay.status).toBe(200);
    expect((await json<Memory>(replay)).id).toBe(memory.id);
    expect(c().store.counts().memories).toBe(1);
    expect(jobs()).toEqual([job]);

    // Polling while the card is pending.
    const polled = await api.get(recipePath(memory.id));
    expect(polled.status).toBe(200);
    expect(polled.headers.get("cache-control")).toBe("no-store");
    expect(await polled.json()).toEqual(envelope(memory, { status: "pending" }));

    // Ordinary auto-tagging runs as its own call, as before.
    await enricher!.idle();
    expect(tagCalls()).toHaveLength(1);
    const tagged = c().store.require(memory.id);
    expect(tagged).toMatchObject({ body: PANCAKES, tags: ["breakfast"], category: "hobbies" });

    hold.release();
    await worker!.idle();
    const ready = await api.get(recipePath(memory.id));
    expect(ready.status).toBe(200);
    const text = await ready.text();
    expect(JSON.parse(text)).toEqual(envelope(memory, { status: "ready", card: cardFor(PANCAKES) }));
    for (const secret of [job!.request_id, job!.source_digest, "requestId", "request_id", "digest"]) {
      expect(text).not.toContain(secret);
    }

    // One recipe call, of the saved note alone; formatting changed nothing on the memory.
    expect(recipeCalls().map((request) => request.content)).toEqual([PANCAKES]);
    expect(tagCalls()).toHaveLength(1);
    expect(c().store.require(memory.id)).toEqual(tagged);
    expect(jobs()).toEqual([{ ...job, state: "ready" }]);
  });

  it("formats a multipart capture with a photo from its saved note alone, and ignores its replay", async () => {
    const api = await setup();
    const fields = { body: TOAST, clientId: "toast-client-01", photos: 1 };
    const res = await api.postForm("/api/memories", recipeForm(fields, ["recipe"]));
    expect(res.status).toBe(201);
    const memory = await json<Memory>(res);
    expect(memory.photos).toHaveLength(1);
    await settle();

    const replay = await api.postForm("/api/memories", recipeForm(fields, ["recipe"]));
    expect(replay.status).toBe(200);
    expect((await json<Memory>(replay)).id).toBe(memory.id);
    await settle();

    expect(await json(await api.get(recipePath(memory.id)))).toEqual(
      envelope(memory, { status: "ready", card: cardFor(TOAST) }),
    );
    expect(recipeCalls().map((request) => request.content)).toEqual([TOAST]);
    expect(jobs()).toEqual([expect.objectContaining({ memory_id: memory.id, state: "ready" })]);
  });

  it("queues nothing for photo-only captures, other keywords, or anything a client asks for", async () => {
    const api = await setup();
    const kick = vi.spyOn(worker!, "kick");

    expect((await api.postForm("/api/memories", recipeForm({ photos: 1 }, ["Recipe"]))).status).toBe(201);
    const payloads = [
      { body: PANCAKES, customKeywords: ["Recipes", "family recipe"] },
      { body: `${TOAST}\nA recipe from Grandma.`, customKeywords: [] },
      { body: TEA, requestRecipe: true, smartTags: ["recipe"], recipe: true },
      { body: WAFFLES, customKeywords: ["Tea"], requestRecipe: true },
    ];
    for (const payload of payloads) expect((await api.postJson("/api/memories", payload)).status).toBe(201);
    const form = recipeForm({ body: SCONES }, ["Baking"]);
    form.append("requestRecipe", "true");
    expect((await api.postForm("/api/memories", form)).status).toBe(201);
    await settle();

    expect(jobs()).toEqual([]);
    expect(recipeCalls()).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
    // Ordinary tagging still ran for the notes.
    expect(tagCalls().length).toBeGreaterThan(0);
  });

  it("keeps the capture when waking the worker fails, and the request waits for the worker's next drain", async () => {
    const api = await setup({ brokenKick: true });
    const res = await api.postJson("/api/memories", { body: PANCAKES, customKeywords: ["Recipe"] });
    expect(res.status).toBe(201);
    const memory = await json<Memory>(res);
    await enricher!.idle();
    expect(c().store.require(memory.id).body).toBe(PANCAKES);
    expect(await json(await api.get(recipePath(memory.id)))).toEqual(envelope(memory, { status: "pending" }));
    expect(recipeCalls()).toEqual([]);
    expect(appLog).toEqual([expect.stringContaining("recipe worker")]);
    expect(appLog.join("\n")).not.toContain("Pancakes");

    // The worker's start (or its 15-minute sweep) picks the request up from the queue.
    worker!.start();
    await worker!.idle();
    expect(await json(await api.get(recipePath(memory.id)))).toEqual(
      envelope(memory, { status: "ready", card: cardFor(PANCAKES) }),
    );
    expect(recipeCalls()).toHaveLength(1);
  });

  it("with Claude off, saves normally, queues nothing, and nothing is backfilled when a worker starts later", async () => {
    const api = await setup({ ai: false });
    const viaJson = await api.postJson("/api/memories", {
      body: PANCAKES,
      clientId: "pancakes-offline-1",
      customKeywords: ["Recipe"],
      requestRecipe: true,
    });
    expect(viaJson.status).toBe(201);
    const memory = await json<Memory>(viaJson);
    expect(memory).toMatchObject({ body: PANCAKES, customKeywords: ["Recipe"] });
    const viaForm = await api.postForm("/api/memories", recipeForm({ body: TOAST, photos: 1 }, ["Recipe"]));
    expect(viaForm.status).toBe(201);
    expect(jobs()).toEqual([]);

    const read = await api.get(recipePath(memory.id));
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json()).toEqual(envelope(memory, { status: "idle" }));

    const format = await api.postJson(recipePath(memory.id), { expectedUpdatedAt: memory.updatedAt });
    expect(format.status).toBe(503);
    expect(await format.json()).toEqual({ error: "recipe_unavailable", message: expect.any(String) });
    expect(jobs()).toEqual([]);

    // Later a server with a key starts: its worker only works from the queue, never from the notes themselves.
    worker = new SmartTagWorker({ smartTags: c().store.smartTags, llm: claude(), usage: new UsageLog(c().db) });
    worker.start();
    await worker.idle();
    expect(claude().requests).toEqual([]);
    expect(jobs()).toEqual([]);
    expect(await json(await api.get(recipePath(memory.id)))).toEqual(envelope(memory, { status: "idle" }));
  });

  it("with Claude but no recipe worker, saves normally and Format recipe is unavailable", async () => {
    const api = await setup({ worker: false });
    const res = await api.postJson("/api/memories", { body: PANCAKES, customKeywords: ["Recipe"] });
    expect(res.status).toBe(201);
    const memory = await json<Memory>(res);
    await settle();
    expect(jobs()).toEqual([]);
    expect(recipeCalls()).toEqual([]);
    const format = await api.postJson(recipePath(memory.id), { expectedUpdatedAt: memory.updatedAt });
    expect(format.status).toBe(503);
    expect(jobs()).toEqual([]);
  });
});

describe("Format recipe", () => {
  it("asks for the current saved version once: 202 while pending, then 200 once ready", async () => {
    const api = await setup();
    const kick = vi.spyOn(worker!, "kick");

    // An older note, tagged Recipe later: neither the save nor the keyword edit asks for a card.
    const saved = await json<Memory>(await api.postJson("/api/memories", { body: PANCAKES }));
    c().clock.now += 60_000;
    const tagged = await json<Memory>(await api.patch(`/api/memories/${saved.id}`, { customKeywords: ["Recipe"] }));
    expect(tagged.updatedAt).toBeGreaterThan(saved.updatedAt);
    await settle();
    expect(jobs()).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
    expect(await json(await api.get(recipePath(saved.id)))).toEqual(envelope(tagged, { status: "idle" }));

    // The version shown before the keyword edit is no longer the saved one.
    const stale = await api.postJson(recipePath(saved.id), { expectedUpdatedAt: saved.updatedAt });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "changed", message: expect.any(String) });
    expect(jobs()).toEqual([]);
    expect(kick).not.toHaveBeenCalled();

    const hold = claude().holdNextRecipe();
    const first = await api.postJson(recipePath(saved.id), { expectedUpdatedAt: tagged.updatedAt });
    expect(first.status).toBe(202);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.json()).toEqual(envelope(tagged, { status: "pending" }));
    expect(kick).toHaveBeenCalled();
    await hold.called;
    const [job] = jobs();
    expect(job).toMatchObject({ memory_id: saved.id, state: "pending" });

    // Asking again while it is pending changes nothing and sends nothing more.
    const again = await api.postJson(recipePath(saved.id), { expectedUpdatedAt: tagged.updatedAt });
    expect(again.status).toBe(202);
    expect(await again.json()).toEqual(envelope(tagged, { status: "pending" }));
    expect(jobs()).toEqual([job]);

    hold.release();
    await worker!.idle();
    const done = await api.postJson(recipePath(saved.id), { expectedUpdatedAt: tagged.updatedAt });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual(envelope(tagged, { status: "ready", card: cardFor(PANCAKES) }));
    await worker!.idle();
    expect(recipeCalls().map((request) => request.content)).toEqual([PANCAKES]);
    expect(jobs()).toEqual([{ ...job, state: "ready" }]);
    // Asking for a card never changes the memory.
    expect(c().store.require(saved.id).updatedAt).toBe(tagged.updatedAt);
    expect(await json(await api.get(recipePath(saved.id)))).toEqual(
      envelope(tagged, { status: "ready", card: cardFor(PANCAKES) }),
    );
  });

  it("shows a failure safely, keeps GET a pure read, and retries only when asked", async () => {
    const api = await setup();
    answers.set(PANCAKES, new Error(`provider said: ${PANCAKES} sk-ant-api03-secret`));
    const memory = await json<Memory>(
      await api.postJson("/api/memories", { body: PANCAKES, customKeywords: ["Recipe"] }),
    );
    await settle();
    const [failed] = jobs();
    expect(failed).toMatchObject({ memory_id: memory.id, state: "failed" });
    const table = () => c().db.prepare(`SELECT * FROM smart_tag_jobs`).all();
    const tableBefore = table();
    const memoryBefore = c().store.require(memory.id);
    const kick = vi.spyOn(worker!, "kick");

    for (let read = 0; read < 2; read++) {
      const res = await api.get(recipePath(memory.id));
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual(envelope(memory, { status: "failed", reason: "unavailable" }));
      for (const secret of ["provider said", "sk-ant", "Pancakes", failed!.request_id, failed!.source_digest]) {
        expect(text).not.toContain(secret);
      }
    }
    // Reads wrote nothing and woke nothing; a drain doesn't resend a failure either.
    expect(kick).not.toHaveBeenCalled();
    expect(table()).toEqual(tableBefore);
    expect(c().store.require(memory.id)).toEqual(memoryBefore);
    worker!.kick();
    await worker!.idle();
    expect(recipeCalls()).toHaveLength(1);
    expect(table()).toEqual(tableBefore);

    answers.delete(PANCAKES);
    const retry = await api.postJson(recipePath(memory.id), { expectedUpdatedAt: memory.updatedAt });
    expect(retry.status).toBe(202);
    expect(await retry.json()).toEqual(envelope(memory, { status: "pending" }));
    await worker!.idle();
    expect(recipeCalls().map((request) => request.content)).toEqual([PANCAKES, PANCAKES]);
    expect(jobs()).toEqual([expect.objectContaining({ memory_id: memory.id, state: "ready" })]);
    expect(jobs()[0]!.request_id).not.toBe(failed!.request_id);
    expect(await json(await api.get(recipePath(memory.id)))).toEqual(
      envelope(memory, { status: "ready", card: cardFor(PANCAKES) }),
    );
    expect(c().store.require(memory.id)).toEqual(memoryBefore);
  });

  it("rejects malformed requests, missing memories, and changed, outdated, empty or untagged notes", async () => {
    const api = await setup();
    const untagged = await json<Memory>(
      await api.postJson("/api/memories", { body: PANCAKES, customKeywords: ["Breakfast", "family recipe"] }),
    );
    const photoOnly = await json<Memory>(await api.postForm("/api/memories", recipeForm({ photos: 1 }, ["Recipe"])));
    // A note tagged Recipe and saved before recipe cards existed.
    const { memory: older } = await c().store.create({ body: TOAST, customKeywords: ["Recipe"] });
    const { memory: removed } = await c().store.create({ body: TEA, customKeywords: ["Recipe"] });
    expect((await api.delete(`/api/memories/${removed.id}`)).status).toBe(204);
    await settle();
    const kick = vi.spyOn(worker!, "kick");
    const post = (id: number | string, body: string) =>
      api.send(recipePath(id), { method: "POST", headers: { "content-type": "application/json" }, body });
    const current = older.updatedAt;

    const malformed = [
      "",
      "{",
      "null",
      "[]",
      "{}",
      `[${current}]`,
      JSON.stringify({ expectedUpdatedAt: String(current) }),
      JSON.stringify({ expectedUpdatedAt: null }),
      JSON.stringify({ expectedUpdatedAt: current + 0.5 }),
      JSON.stringify({ expectedUpdatedAt: -1 }),
      `{"expectedUpdatedAt": 1e400}`,
      JSON.stringify({ expectedUpdatedAt: current, body: PANCAKES }),
      JSON.stringify({ expectedUpdatedAt: current, customKeywords: ["Recipe"] }),
      JSON.stringify({ expectedUpdatedAt: current, retry: true }),
    ];
    for (const body of malformed) {
      const res = await post(older.id, body);
      expect(res.status, body).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_request" });
    }

    for (const id of [removed.id, 999_999, "abc"]) {
      const read = await api.get(recipePath(id));
      expect(read.status).toBe(404);
      expect(await read.json()).toMatchObject({ error: "not_found" });
      const format = await post(id, JSON.stringify({ expectedUpdatedAt: current }));
      expect(format.status).toBe(404);
      expect(await format.json()).toMatchObject({ error: "not_found" });
    }

    const conflicts: [string, number, number, string][] = [
      ["a changed note", older.id, current - 1, "changed"],
      ["a note without the Recipe keyword", untagged.id, untagged.updatedAt, "untagged"],
      ["a photo-only note", photoOnly.id, photoOnly.updatedAt, "empty_note"],
    ];
    c().clock.now += 1000;
    const outdated = await json<Memory>(await api.patch(`/api/memories/${older.id}`, { archived: true }));
    conflicts.push(
      ["an outdated note", older.id, outdated.updatedAt, "outdated"],
      ["the version before it was marked outdated", older.id, current, "changed"],
    );
    for (const [name, id, expectedUpdatedAt, error] of conflicts) {
      const res = await post(id, JSON.stringify({ expectedUpdatedAt }));
      expect(res.status, name).toBe(409);
      const answer = await json<{ error: string; message: string }>(res);
      expect(answer, name).toEqual({ error, message: expect.any(String) });
      for (const note of ["Pancakes", "Toast", "2 cups"]) expect(answer.message).not.toContain(note);
    }

    expect(jobs()).toEqual([]);
    expect(recipeCalls()).toEqual([]);
    expect(kick).not.toHaveBeenCalled();
  });

  it("with Claude off, answers a ready card, keeps it readable when outdated, and needs Claude only for new or retried work", async () => {
    const api = await setup({ ai: false });
    const smartTags = c().store.smartTags;
    /** Saves an outcome as a server that still had Claude would have. */
    const finishWith = (memoryId: number, outcome: Parameters<typeof smartTags.finish>[1]) => {
      expect(smartTags.request(memoryId, "recipe")).toMatchObject({ status: "requested" });
      const job = smartTags.pending("recipe").find((each) => each.memoryId === memoryId);
      expect(smartTags.finish(job!, outcome)).toBe(true);
    };
    const { memory } = await c().store.create({ body: PANCAKES, customKeywords: ["Recipe"] });
    const { memory: failed } = await c().store.create({ body: TOAST, customKeywords: ["Recipe"] });
    const { memory: idle } = await c().store.create({ body: TEA, customKeywords: ["Recipe"] });
    const { memory: untagged } = await c().store.create({ body: WAFFLES, customKeywords: ["Breakfast"] });
    finishWith(memory.id, { status: "ready", card: cardFor(PANCAKES) });
    finishWith(failed.id, { status: "failed", reason: "unavailable" });
    const ready = { status: "ready", card: cardFor(PANCAKES) } as const;
    const table = () => c().db.prepare(`SELECT * FROM smart_tag_jobs ORDER BY memory_id`).all();
    const tableBefore = table();
    const memoryBefore = c().store.require(memory.id);
    const post = (target: Pick<Memory, "id" | "updatedAt">, expectedUpdatedAt = target.updatedAt) =>
      api.postJson(recipePath(target.id), { expectedUpdatedAt });

    const read = await api.get(recipePath(memory.id));
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual(envelope(memory, ready));

    // Format recipe on a note whose card is already ready needs no processing: the same envelope, twice.
    for (let attempt = 0; attempt < 2; attempt++) {
      const format = await post(memory);
      expect(format.status).toBe(200);
      expect(format.headers.get("cache-control")).toBe("no-store");
      expect(await format.json()).toEqual(envelope(memory, ready));
    }

    // Retrying a failure or making a first card needs Claude.
    for (const target of [failed, idle]) {
      const format = await post(target);
      expect(format.status).toBe(503);
      expect(await format.json()).toEqual({ error: "recipe_unavailable", message: expect.any(String) });
    }
    expect(await json(await api.get(recipePath(failed.id)))).toEqual(
      envelope(failed, { status: "failed", reason: "unavailable" }),
    );

    // Version and eligibility are checked whether or not Claude is available.
    const stale = await post(memory, memory.updatedAt - 1);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: "changed" });
    const notTagged = await post(untagged);
    expect(notTagged.status).toBe(409);
    expect(await notTagged.json()).toMatchObject({ error: "untagged" });
    expect(table()).toEqual(tableBefore);
    expect(c().store.require(memory.id)).toEqual(memoryBefore);

    c().clock.now += 1000;
    const outdated = await json<Memory>(await api.patch(`/api/memories/${memory.id}`, { archived: true }));
    expect(outdated.archivedAt).toBe(c().clock.now);
    expect(await json(await api.get(recipePath(memory.id)))).toEqual(envelope(outdated, ready));
    // Still readable, but an outdated note isn't formatted.
    const onOutdated = await post(outdated);
    expect(onOutdated.status).toBe(409);
    expect(await onOutdated.json()).toMatchObject({ error: "outdated" });
    expect(table()).toEqual(tableBefore);
    expect(llm!.requests).toEqual([]);
  });
});

describe("manual corrections to ready recipe cards", () => {
  const edit = {
    ...cardFor(PANCAKES), title: "Sunday pancakes", servings: "6", prepTime: "5 min", cookTime: "12 min",
    ingredients: ["1½ cups flour", "1 egg", "1 egg"], steps: ["Mix.", "Cook."], notes: ["Try berries."],
    ingredientHeadings: [{ start: 0, heading: "Batter" }, { start: 2, heading: "Topping" }],
  };

  async function fixture() {
    const api = await setup({ ai: false });
    const { store } = c();
    const { memory } = await store.create({ body: PANCAKES, customKeywords: ["Recipe"] });
    const tags = store.smartTags;
    const path = recipePath(memory.id);
    const read = async () => json<RecipeResponse>(await api.get(path));
    const put = (body: unknown) => api.send(path, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    const ready = async () => {
      tags.request(memory.id, "recipe");
      tags.finish(tags.pending("recipe")[0]!, { status: "ready", card: cardFor(PANCAKES) });
      return { expectedUpdatedAt: memory.updatedAt, expectedRevision: (await read()).revision!, card: edit };
    };
    return { api, store, memory, tags, path, read, put, ready };
  }

  it("edits with Claude off, preserves the note, keeps v1 readable and exports corrected sections", async () => {
    const { api, store, memory, path, ready, read, put } = await fixture();
    const input = await ready();
    const before = jobs();
    const saved = await put(input);
    expect(saved.status).toBe(200);
    expect(saved.headers.get("cache-control")).toBe("no-store");
    const response = await json<RecipeResponse>(saved);
    const { ingredientHeadings, ...card } = edit;
    expect(response).toEqual({ ...envelope(memory, { status: "ready", card }), ingredientHeadings });
    expect(response.revision).not.toBe(input.expectedRevision);
    expect(await read()).toEqual(response);
    expect(await json(await api.postJson(path, { expectedUpdatedAt: memory.updatedAt }))).toEqual(response);
    expect(store.require(memory.id)).toEqual(memory);
    expect(jobs()).toEqual(before);
    expect(claude().requests).toEqual([]);
    const { memories, recipes } = exportSnapshot(store);
    const exported = exportJson(memories, 0, "UTC", recipes);
    expect(JSON.parse(exported).memories[0]).toMatchObject({ body: PANCAKES, recipe: edit });
    expect(exported).not.toContain(response.revision);
    const markdown = exportMarkdown(memories, 0, "UTC", recipes);
    expect(markdown).toContain("**Batter**\n\n- 1½ cups flour\n- 1 egg");
    expect(markdown).toContain("**Topping**\n\n- 1 egg");
    expect(markdown).toContain("1. Mix.\n2. Cook.");
  });

  it("replays a lost save safely and rejects stale changes to either the card or source", async () => {
    const { api, memory, ready, read, put } = await fixture();
    const input = await ready();
    expect((await put(input)).status).toBe(200);
    const saved = await read();
    expect(await json(await put(input))).toEqual(saved);
    const next = { ...input, card: { ...edit, title: "Brunch", ingredientHeadings: [] } };
    expect((await put(next)).status).toBe(409);
    expect(await read()).toEqual(saved);
    expect((await put({ ...next, expectedRevision: saved.revision })).status).toBe(200);
    const newest = await read();
    expect(newest.ingredientHeadings).toEqual([]);
    const note = await json<Memory>(await api.patch(`/api/memories/${memory.id}`, { body: TOAST }));
    expect((await put({ ...input, expectedRevision: newest.revision })).status).toBe(409);
    expect((await put({ ...input, expectedRevision: newest.revision, expectedUpdatedAt: note.updatedAt })).status).toBe(409);
    expect((await read()).state.status).toBe("idle");
  });

  it("rejects malformed cards, invalid section offsets, and unversioned edits without changing anything", async () => {
    const { ready, read, put } = await fixture();
    const input = await ready();
    const before = await read();
    for (const patch of [
      { ingredients: [] }, { steps: ["  "] }, { notes: Array(101).fill("x") }, { title: "x".repeat(20_000) },
      { extra: true }, { ingredientHeadings: undefined }, { ingredientHeadings: [{ start: -1, heading: "a" }] },
      { ingredientHeadings: [{ start: 3, heading: "a" }] }, { ingredientHeadings: [{ start: 0, heading: " " }] },
      { ingredientHeadings: [{ start: 1, heading: "a" }, { start: 1, heading: "b" }] },
      { ingredientHeadings: [{ start: 2, heading: "a" }, { start: 0, heading: "b" }] },
      { ingredientHeadings: [{ start: 0, heading: "x".repeat(20_000) }] },
    ]) expect((await put({ ...input, card: { ...edit, ...patch } })).status).toBe(400);
    for (const patch of [{ expectedRevision: null }, { expectedUpdatedAt: undefined }, { card: undefined }, { body: "" }]) {
      expect((await put({ ...input, ...patch })).status).toBe(400);
    }
    expect(await read()).toEqual(before);
  });

  it("never creates, retries or replaces unfinished, failed, archived or deleted work", async () => {
    const { api, memory, tags, read, put } = await fixture();
    const input = { expectedUpdatedAt: memory.updatedAt, expectedRevision: "0".repeat(64), card: edit };
    expect((await put(input)).status).toBe(409);
    tags.request(memory.id, "recipe");
    expect((await put(input)).status).toBe(409);
    tags.finish(tags.pending("recipe")[0]!, { status: "failed", reason: "not_recipe" });
    expect((await put(input)).status).toBe(409);
    expect((await read()).state.status).toBe("failed");
    tags.request(memory.id, "recipe", { retry: true });
    tags.finish(tags.pending("recipe")[0]!, { status: "ready", card: cardFor(PANCAKES) });
    const path = `/api/memories/${memory.id}`;
    await api.patch(path, { archived: true });
    const old = await read();
    expect((await put({ ...input, expectedUpdatedAt: old.updatedAt, expectedRevision: old.revision })).status).toBe(409);
    expect(await read()).toEqual(old);
    await api.delete(path);
    expect((await put(input)).status).toBe(404);
    expect(jobs()).toEqual([]);
  });
});

describe("recipe routes and the rest of Recall", () => {
  it("are session only: no session or a Shortcuts key gets 401, a cross-site POST 403, and Siri is unchanged", async () => {
    const api = await setup();
    const { memory } = await c().store.create({ body: PANCAKES, customKeywords: ["Recipe"] });
    const key = await json<CreatedApiToken>(await api.postJson("/api/tokens", { name: "iPhone" }));
    const body = JSON.stringify({ expectedUpdatedAt: memory.updatedAt });
    const bearer = { authorization: `Bearer ${key.token}` };
    const attempts: RequestInit[] = [
      { method: "GET" },
      { method: "POST", headers: { "content-type": "application/json" }, body },
      { method: "GET", headers: bearer },
      { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body },
      { method: "PUT", headers: { "content-type": "application/json" }, body },
      { method: "PUT", headers: { ...bearer, "content-type": "application/json" }, body },
    ];
    for (const path of [recipePath(memory.id), recipePath(999_999)]) {
      for (const init of attempts) {
        const res = await c().app.request(path, init);
        expect(res.status, `${init.method} ${path}`).toBe(401);
      }
    }

    // The session cookie from another site.
    const crossSite = await api.send(recipePath(memory.id), {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example", host: "recall.fly.dev" },
      body,
    });
    expect(crossSite.status).toBe(403);
    expect((await api.send(recipePath(memory.id), {
      method: "PUT",
      headers: { "content-type": "application/json", origin: "https://evil.example", host: "recall.fly.dev" },
      body,
    })).status).toBe(403);

    // Siri still saves plain text: no keywords, no recipe request.
    const siri = await c().app.request("/api/capture", {
      method: "POST",
      headers: { ...bearer, "content-type": "application/json" },
      body: JSON.stringify({ text: `Recipe ${PANCAKES}` }),
    });
    expect(siri.status).toBe(201);
    await settle();
    expect(jobs()).toEqual([]);
    expect(recipeCalls()).toEqual([]);

    const sameSite = await api.send(recipePath(memory.id), {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://recall.fly.dev", host: "recall.fly.dev" },
      body,
    });
    expect(sameSite.status).toBe(202);
    await worker!.idle();
    expect(jobs()).toEqual([expect.objectContaining({ memory_id: memory.id, state: "ready" })]);
  });

  it("never asks for a card on keyword edits, reconciliation, renames, body edits or restore", async () => {
    const api = await setup();
    const tick = () => (c().clock.now += 1000);

    // A capture that asks for a card, so an edit has one to clear.
    const carded = await json<Memory>(
      await api.postJson("/api/memories", { body: SCONES, customKeywords: ["Recipe"] }),
    );
    await settle();
    expect(jobs()).toEqual([expect.objectContaining({ memory_id: carded.id, state: "ready" })]);
    const kick = vi.spyOn(worker!, "kick");

    // Keyword edit.
    const plain = await json<Memory>(await api.postJson("/api/memories", { body: PANCAKES }));
    tick();
    expect((await api.patch(`/api/memories/${plain.id}`, { customKeywords: ["Recipe"] })).status).toBe(200);

    // Rename.
    const renamed = await json<Memory>(
      await api.postJson("/api/memories", { body: TOAST, customKeywords: ["Recipes"] }),
    );
    tick();
    expect((await api.postJson("/api/keywords/rename", { from: "Recipes", to: "Recipe" })).status).toBe(200);
    expect(c().store.require(renamed.id).customKeywords).toEqual(["Recipe"]);

    // Reconciliation of a capture an older server saved without its keywords.
    const { memory: held } = await c().store.create({ body: TEA, clientId: "held-capture-1" });
    c().db.prepare(`DELETE FROM capture_receipts WHERE client_id = ?`).run("held-capture-1");
    tick();
    const reconciled = await json<ReconcileResponse>(
      await api.postJson("/api/memories/reconcile", {
        clientId: "held-capture-1",
        customKeywords: ["Recipe"],
        expectedUpdatedAt: held.updatedAt,
      }),
    );
    expect(reconciled.status).toBe("reconciled");
    expect(reconciled.memory?.customKeywords).toEqual(["Recipe"]);

    // Outdated, then restored.
    const { memory: restored } = await c().store.create({ body: WAFFLES, customKeywords: ["Recipe"] });
    tick();
    expect((await api.patch(`/api/memories/${restored.id}`, { archived: true })).status).toBe(200);
    tick();
    expect((await api.patch(`/api/memories/${restored.id}`, { archived: false })).status).toBe(200);

    // Body edits: one clears the card made from the old text, the other just saves.
    tick();
    expect((await api.patch(`/api/memories/${carded.id}`, { body: CREPES })).status).toBe(200);
    tick();
    expect((await api.patch(`/api/memories/${plain.id}`, { body: `${PANCAKES}\nServe warm.` })).status).toBe(200);
    await settle();

    expect(kick).not.toHaveBeenCalled();
    expect(jobs()).toEqual([]);
    expect(recipeCalls().map((request) => request.content)).toEqual([SCONES]);
    for (const id of [carded.id, plain.id, renamed.id, held.id, restored.id]) {
      const res = await api.get(recipePath(id));
      expect(((await res.json()) as RecipeResponse).state).toEqual({ status: "idle" });
    }
  });
});
