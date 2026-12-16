import Anthropic from "@anthropic-ai/sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskScope } from "../../shared/askScope.js";
import type { Memory } from "../../shared/types.js";
import { UsageLog } from "../src/ai.js";
import { AskService, formatNotes, NOTHING_FOUND, systemPrompt } from "../src/ask.js";
import { FakeLlm } from "./fakeLlm.js";
import { DAY, fakeJpeg, makeContext, type TestContext } from "./helpers.js";

let ctx: TestContext;
afterEach(() => { vi.restoreAllMocks(); ctx?.cleanup(); });

const scope: AskScope = { keyword: " Home ", category: "things", pinned: true };
const empty = { answer: NOTHING_FOUND, usedIds: [], results: [] };

function setup(llm: FakeLlm | null = new FakeLlm(() => ({ json: { answer: "ok", used_ids: [] } }))) {
  ctx = makeContext(); // Real disposable store/search, with FakeEmbedder; no app AI provider.
  return new AskService({ store: ctx.store, search: ctx.search, llm,
    usage: new UsageLog(ctx.db, () => ctx.clock.now), now: () => ctx.clock.now, log: () => {} });
}

async function save(body: string, eligible = true, daysAgo = 0) {
  const { memory } = await ctx.store.create({ body, customKeywords: [eligible ? "HOME" : "Elsewhere"],
    createdAt: ctx.clock.now - daysAgo * DAY });
  return ctx.store.update(memory.id, { pinned: true, category: "things" });
}

async function decoys(count = 65, body = "Forbidden unrelated zebra") {
  const memories: Memory[] = [];
  for (let index = 0; index < count; index++) memories.push(await save(body, false));
  return memories;
}

function promptIds(llm: FakeLlm) {
  return [...llm.lastContent.matchAll(/^\[#(\d+) \|/gm)].map((match) => Number(match[1]));
}

function usageCount() {
  return ctx.db.prepare("SELECT * FROM ai_usage WHERE kind = 'ask'").all().length;
}

function excludes(llm: FakeLlm, result: { results: Memory[]; usedIds: number[] }, memories: Memory[]) {
  for (const memory of memories) {
    expect(promptIds(llm)).not.toContain(memory.id);
    expect(result.results.map((item) => item.id)).not.toContain(memory.id);
    expect(result.usedIds).not.toContain(memory.id);
  }
  expect(llm.lastContent).not.toContain("Forbidden");
  expect(JSON.stringify(result)).not.toContain("Forbidden");
}

describe("scoped Ask", () => {
  it.each([0, 1, 50, 51])("uses the eligible threshold with %i notes, many decoys and a lexical miss", async (count) => {
    const llm = new FakeLlm(() => ({ json: { answer: "ok", used_ids: [] } }));
    const ask = setup(llm);
    const outside = await decoys();
    const eligible: Memory[] = [];
    for (let index = 0; index < count; index++) eligible.push(await save(`keepsake ${index}`, true, index));

    const result = await ask.ask("zebra", "UTC", { scope });
    if (count === 0 || count === 51) {
      expect(result).toEqual(empty);
      expect(llm.requests).toHaveLength(0);
      expect(usageCount()).toBe(0);
    } else {
      expect(promptIds(llm)).toEqual(eligible.map((memory) => memory.id));
      expect(llm.lastContent).toBe(`Question: zebra\n\nNotes, newest first:\n${formatNotes(eligible, "UTC")}`);
      expect(result).toEqual({ answer: "ok", usedIds: [], results: [] });
      expect(llm.requests).toHaveLength(1);
      expect(usageCount()).toBe(1);
    }
    excludes(llm, result, outside);
  });

  it("intersects exact user keywords, category and pin, excluding renamed and archived notes", async () => {
    const llm = new FakeLlm();
    const ask = setup(llm);
    const included = await save("key location");
    const outside = [await save("Forbidden Home in body", false)];
    const tagOnly = await save("Forbidden automatic label", false);
    ctx.db.prepare("UPDATE memories SET tags = ? WHERE id = ?").run(JSON.stringify(["Home"]), tagOnly.id);
    outside.push(tagOnly);
    for (const customKeywords of [["Homework"], ["Homes"], []]) {
      const note = await save("Forbidden similar keyword");
      outside.push(await ctx.store.update(note.id, { customKeywords }));
    }
    for (const change of [{ category: "work" as const }, { pinned: false }, { archived: true }]) {
      const note = await save("Forbidden selector mismatch");
      outside.push(await ctx.store.update(note.id, change));
    }
    const renamed = await save("Forbidden renamed label", false);
    await ctx.store.update(renamed.id, { customKeywords: ["Old Home"] });
    await ctx.store.renameKeyword("Old Home", "New Home");
    outside.push(ctx.store.require(renamed.id));
    llm.reply({ json: { answer: "Here.", used_ids: [outside[0]!.id, included.id, included.id, 999999] } });

    const result = await ask.ask("Home", "UTC", { scope });
    expect(promptIds(llm)).toEqual([included.id]);
    expect(result).toEqual({ answer: "Here.", usedIds: [included.id], results: [included] });
    excludes(llm, result, outside);
    expect(await ask.ask("Home", "UTC", { scope: { keyword: "Old Home" } })).toEqual(empty);
    expect(llm.requests).toHaveLength(1);
    llm.reply({ json: { answer: "Renamed.", used_ids: [renamed.id] } });
    await ask.ask("zebra", "UTC", { scope: { keyword: "New Home" } });
    expect(promptIds(llm)).toEqual([renamed.id]);
  });

  it.each([
    { keyword: "home" }, { category: "things" as const }, { pinned: true as const },
  ])("supports the individual selector %j", async (selector) => {
    const llm = new FakeLlm(() => ({ json: { answer: "ok", used_ids: [] } }));
    const ask = setup(llm);
    const included = await save("keepsake");
    const outside = await save("Forbidden keepsake", false);
    await ctx.store.update(outside.id, { pinned: false, category: "work" });
    await ask.ask("keepsake", "UTC", { scope: selector });
    expect(promptIds(llm)).toEqual([included.id]);
  });

  it.each([false, true])("filters before candidate limits and never fills space (embedding failure: %s)", async (failQueries) => {
    const llm = new FakeLlm(() => ({ json: { answer: "ok", used_ids: [] } }));
    const ask = setup(llm);
    const outside = await decoys(70, "Forbidden flashlight torch");
    for (let index = 0; index < 50; index++) await save(`keepsake ${index}`);
    const lexical = await save("flashlight", true, 10);
    const semantic = await save("torch", true, 1);
    ctx.embedder.failQueries = failQueries;
    const result = await ask.ask("flashlight", "UTC", { scope });
    expect(promptIds(llm)).toEqual(failQueries ? [lexical.id] : [semantic.id, lexical.id]);
    expect(new Set(result.results.map((memory) => memory.id)))
      .toEqual(new Set(failQueries ? [lexical.id] : [lexical.id, semantic.id]));
    excludes(llm, result, outside);
  });

  it("caps the best eligible matches at 50, validates citations against supplied notes and caps results at 20", async () => {
    const llm = new FakeLlm();
    const ask = setup(llm);
    const outside = await decoys(65, "Forbidden flashlight");
    const eligible: Memory[] = [];
    for (let index = 0; index < 51; index++) eligible.push(await save("flashlight", true, index));
    llm.reply({ json: { answer: "Found.", used_ids: [eligible[49]!.id, eligible[49]!.id, eligible[50]!.id, outside[0]!.id, 999999] } });
    const result = await ask.ask("flashlight", "UTC", { scope });
    expect(promptIds(llm)).toEqual(eligible.slice(0, 50).map((memory) => memory.id));
    expect(result.usedIds).toEqual([eligible[49]!.id]);
    expect(result.results).toHaveLength(20);
    expect(result.results[0]).toEqual(eligible[49]);
    expect(new Set(result.results.map((memory) => memory.id)).size).toBe(20);
    excludes(llm, result, outside);
  });

  it.each([false, true])("rechecks delayed hits and drops duplicate/non-cited foreign matches (refusal: %s)", async (refusal) => {
    const llm = new FakeLlm();
    const ask = setup(llm);
    const retained = await save("flashlight");
    const removed = [];
    for (let index = 0; index < 5; index++) removed.push(await save(`Forbidden flashlight ${index}`));
    const outside = await save("Forbidden flashlight foreign", false);
    // Keep the post-retrieval eligible set above 50 so the search-only path is exercised too.
    for (let index = 0; index < 51; index++) await save(`keepsake ${index}`);
    const original = ctx.search.search.bind(ctx.search);
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(ctx.search, "search").mockImplementationOnce(async (question, options) => {
      const hits = await original(question, options);
      started();
      await gate;
      return [...hits, ...hits, { id: outside.id, score: 1, keywordRank: 1, similarity: 1 }];
    });
    llm.reply(refusal ? { stopReason: "refusal" } : {
      json: { answer: "Found.", used_ids: [retained.id, retained.id, ...removed.map((memory) => memory.id), outside.id, 999999] },
    });
    const response = ask.ask("flashlight", "UTC", { scope });
    await waiting;
    await ctx.store.update(removed[0]!.id, { customKeywords: ["Former"] });
    await ctx.store.renameKeyword("Former", "Renamed");
    await ctx.store.update(removed[1]!.id, { pinned: false });
    await ctx.store.update(removed[2]!.id, { category: "work" });
    await ctx.store.update(removed[3]!.id, { archived: true });
    await ctx.store.delete(removed[4]!.id);
    release();
    const result = await response;
    expect(promptIds(llm)).toEqual([retained.id]);
    expect(result.results).toEqual([retained]);
    expect(result.usedIds).toEqual(refusal ? [] : [retained.id]);
    if (refusal) expect(result.answer).toBe("I can't help with that one.");
    excludes(llm, result, [...removed, outside]);
    expect(usageCount()).toBe(1);
  });

  it.each([0, 50, 51])("recomputes the fallback threshold after delayed search: %i remain", async (remaining) => {
    const llm = new FakeLlm(() => ({ json: { answer: "ok", used_ids: [] } }));
    const ask = setup(llm);
    const outside = await decoys();
    const eligible: Memory[] = [];
    for (let index = 0; index < 51; index++) eligible.push(await save(`keepsake ${index}`, true, index));
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = ctx.embedder.embedQuery.bind(ctx.embedder);
    vi.spyOn(ctx.embedder, "embedQuery").mockImplementationOnce(async (text) => {
      started();
      await gate;
      return original(text);
    });
    const response = ask.ask("zebra", "UTC", { scope });
    await waiting;
    for (const memory of eligible.slice(remaining)) await ctx.store.update(memory.id, { archived: true });
    release();
    const result = await response;
    if (remaining === 50) expect(promptIds(llm)).toEqual(eligible.slice(0, 50).map((memory) => memory.id));
    else {
      expect(result).toEqual(empty);
      expect(llm.requests).toHaveLength(0);
    }
    excludes(llm, result, [...outside, ...eligible.slice(remaining)]);
  });

  it.each(["rename", "grow"])("does not reuse the small-library fallback after a delayed %s", async (change) => {
    const llm = new FakeLlm();
    const ask = setup(llm);
    await decoys();
    for (let index = 0; index < 50; index++) await save(`keepsake ${index}`);
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { started = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const original = ctx.embedder.embedQuery.bind(ctx.embedder);
    vi.spyOn(ctx.embedder, "embedQuery").mockImplementationOnce(async (text) => {
      started();
      await gate;
      return original(text);
    });
    const response = ask.ask("zebra", "UTC", { scope });
    await waiting;
    if (change === "rename") await ctx.store.renameKeyword("Home", "Renamed");
    else await save("another keepsake");
    release();
    expect(await response).toEqual(empty);
    expect(llm.requests).toHaveLength(0);
    expect(usageCount()).toBe(0);
  });

  it("uses card-aware retrieval within scope without changing ordinary note formatting", async () => {
    const llm = new FakeLlm(() => ({ json: { answer: "ok", used_ids: [] } }));
    const ask = setup(llm);
    for (let index = 0; index < 51; index++) await save(`keepsake ${index}`);
    const cards: Memory[] = [];
    for (const eligible of [true, false]) {
      const memory = await save(eligible ? "Original soup" : "Forbidden soup", eligible);
      await ctx.store.update(memory.id, { customKeywords: [eligible ? "HOME" : "Elsewhere", "Recipe"] });
      const request = ctx.store.smartTags.request(memory.id, "recipe");
      if (request.status !== "requested") throw new Error("Expected recipe request");
      expect(ctx.store.smartTags.finish({ memoryId: memory.id, kind: "recipe", requestId: request.requestId }, {
        status: "ready", card: { title: "Saffron chowder", servings: "", prepTime: "", cookTime: "",
          ingredients: ["2 fennel bulbs"], steps: ["Simmer"], notes: [] },
      })).toBe(true);
      cards.push(ctx.store.require(memory.id));
    }
    const result = await ask.ask("fennel", "UTC", { scope, cardAware: true });
    expect(promptIds(llm)).toEqual([cards[0]!.id]);
    expect(llm.lastContent).toBe(`Question: fennel\n\nNotes, newest first:\n${formatNotes([cards[0]!], "UTC")}`);
    excludes(llm, result, [cards[1]!]);
  });

  it("keeps photo text caps, timezone and source records while excluding decoy photo data", async () => {
    const llm = new FakeLlm();
    const ask = setup(llm);
    const cards: Memory[] = [];
    for (const eligible of [true, false]) {
      const { memory } = await ctx.store.create({ body: eligible ? "Packing list" : "Forbidden body",
        customKeywords: [eligible ? "Home" : "Forbidden keyword"],
        photos: [{ full: fakeJpeg(), thumb: fakeJpeg() }], createdAt: Date.UTC(2026, 9, 31, 1) });
      await ctx.store.update(memory.id, { category: "things", pinned: true });
      await ctx.store.saveCaption(memory.photos[0]!.id, eligible ? "a list" : "Forbidden caption",
        eligible ? "socks boots\n".repeat(200) : "Forbidden photo text");
      cards.push(ctx.store.require(memory.id));
    }
    llm.reply({ json: { answer: "Packed.", used_ids: [cards[0]!.id, cards[1]!.id] } });
    const result = await ask.ask("Packing", "America/Los_Angeles", { scope });
    expect(llm.requests[0]!.system).toBe(systemPrompt(ctx.clock.now, "America/Los_Angeles"));
    expect(llm.lastContent).toContain("saved 2026-10-30");
    const prefix = "  text in photo (transcribed, may have errors): ";
    const text = llm.lastContent.split("\n").find((line) => line.startsWith(prefix))!.slice(prefix.length);
    expect(text.length).toBeLessThanOrEqual(1501);
    expect(text.endsWith("…")).toBe(true);
    expect(result.results).toEqual([cards[0]]);
    excludes(llm, result, [cards[1]!]);
    expect(usageCount()).toBe(1);
  });

  it("preserves AI-off, errors and one usage entry per actual reply", async () => {
    const disabled = setup(null);
    await expect(disabled.ask("anything", "UTC", { scope })).rejects.toMatchObject({ code: "ai_disabled", status: 503 });
    expect(usageCount()).toBe(0);
    const llm = new FakeLlm();
    const ask = new AskService({ store: ctx.store, search: ctx.search, llm,
      usage: new UsageLog(ctx.db), now: () => ctx.clock.now, log: () => {} });
    await save("flashlight");
    llm.reply(new Anthropic.APIConnectionError({ message: "offline" }),
      { json: null, stopReason: "max_tokens" }, { json: { answer: " ", used_ids: [] } }, { stopReason: "refusal" });
    await expect(ask.ask("flashlight", "UTC", { scope })).rejects.toMatchObject({ code: "ai_unreachable" });
    expect(usageCount()).toBe(0);
    for (let index = 0; index < 2; index++) {
      await expect(ask.ask("flashlight", "UTC", { scope })).rejects.toMatchObject({ code: "ai_failed" });
      expect(usageCount()).toBe(index + 1);
    }
    await ask.ask("flashlight", "UTC", { scope });
    expect(llm.requests).toHaveLength(4);
    expect(usageCount()).toBe(3);
  });

  it("keeps the two-argument unfiltered convention and excludes archived stale hits", async () => {
    const llm = new FakeLlm();
    const ask = setup(llm);
    const first = await save("flashlight", true, 2);
    const second = await save("flashlight elsewhere", false);
    const archived = await save("Forbidden flashlight");
    await ctx.store.update(archived.id, { archived: true });
    vi.spyOn(ctx.search, "search").mockResolvedValue([first, first, second, archived].map((memory) => ({
      id: memory.id, score: 1, keywordRank: 1, similarity: 1,
    })));
    llm.reply({ json: { answer: "Found.", used_ids: [first.id, first.id, archived.id, 999999] } });
    const result = await ask.ask("flashlight", "UTC");
    expect(llm.lastContent).toBe(`Question: flashlight\n\nNotes, newest first:\n${formatNotes([second, first], "UTC")}`);
    expect(result).toEqual({ answer: "Found.", usedIds: [first.id], results: [first, second] });
    excludes(llm, result, [archived]);
  });
});
