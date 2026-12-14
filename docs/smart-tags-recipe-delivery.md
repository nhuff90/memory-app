# Recipe Smart Tag: local delivery record

Prepared December 14, 2026 for the first Smart Tags epic, tasks 01–09. This is **local implementation and fake-provider evidence only**, not release readiness. No deployment, production data, Fly or Litestream commands, live model calls, real cost measurements, browser visual validation or physical iPhone checks were performed. `RECALL_LIVE_AI` was absent from the check environment.

- Repository: `C:/Users/Nate/repos/memory-app`; branch: `feature/smart-tags-recipes`.
- Implementation: `e8e12dc` (contract), `18a5307` (storage), `ef55c60` (capture/lifecycle), `7b4c7bc` (worker), `b37aff9` (API), `f15858f` (export), `69b2098` (client), `cce6a1b` (sheet), `e800cfc` (capture discovery/usage copy), on top of `df53d6a`.
- HEAD at inspection: `e800cfc7979c874feac0555a6aa801c5ee46f67c`. This documentation task adds only this file. No source, tests, migrations or older delivery records are changed.
- The saved implementation handoff contained source reads, but no edits or executed gates. Results below belong to this run; earlier delivery records are not evidence for this branch.

## One capture, from note to export

1. **Remember and the keyword.** Type a note and explicitly attach `Recipe`, either through Keywords or the **+ Recipe** shortcut. The shortcut only adds an ordinary pill; it neither saves nor calls a provider. It requires `recipe-v1`, AI enabled, nonblank draft text, valid unfinished keyword input, space below the ten-keyword limit, and no upload in progress. Typed Recipe works through the usual pill/Save path. The explanation says an extra text-only Claude pass happens after sync and preserves the original (`web/src/components/RememberTab.tsx`, `web/src/lib/recipe.ts`).

   `shared/keywords.ts` trims, splits pasted commas, ignores empty values, deduplicates case-insensitively, keeps display spelling, and rejects more than ten keywords or any keyword over forty characters. Identity is trim + lowercase. Only the exact normalized custom keyword `recipe` selects the processor: `RECIPE` matches; `recipes`, `family recipe`, `#recipe`, a body mention, category or automatic tag do not (`shared/recipe.ts`). No keyword is inferred or attached automatically.

2. **Immediate capture, durable request.** The ordinary outbox retains the body, keywords and stable `clientId` through offline capture/replay (`web/src/lib/outbox.ts`, `web/src/api.ts`). `POST /api/memories` handles JSON and multipart captures. When the server has both an LLM and recipe worker, it passes its own `requestRecipe` option to `MemoryStore.create`; client fields cannot enable it. A new nonblank saved body with Recipe commits its memory, photos, keyword assignments, capture receipt and one pending job in the same transaction. After commit the route kicks the worker and returns the memory (201) without waiting for formatting. A repeated `clientId` returns the existing memory (200), without another request, retry or replacement (`server/src/app.ts`, `server/src/memories.ts`).

3. **One extra text-only pass.** `SmartTagWorker` sends only the complete saved body, at most 10,000 characters, through the shared `LlmClient`. No photos, captions, extracted photo text, keywords, automatic tags or other memories enter this request. Blank/oversized source is rejected rather than truncated. `RECIPE_PROMPT` treats the body as untrusted source and asks for verbatim excerpts without invention, correction, conversion or scaling; `RECIPE_SCHEMA` requires `isRecipe` and all card fields, with no extras; the output budget is 4,096 tokens (`server/src/recipe.ts`). This is separate from ordinary auto-tagging, which still runs as before.

4. **Validate before guarded completion.** A card has exactly seven fields: string `title`, `servings`, `prepTime`, `cookTime`; string arrays `ingredients`, `steps`, `notes`. Missing details are empty strings or empty notes; at least one ingredient and step are required. Each list is limited to 100 entries, total text to 20,000 characters; invalid cards are rejected, never shortened (`shared/recipe.ts`).

   The reply parser collapses whitespace and normalizes Unicode to NFC, then checks every nonempty field against source excerpts, case-sensitively. Word/quantity boundaries reject partial numbers, fractions and ranges, including wrapped quantities. Fractions, units, temperatures and free-text amounts must remain as written. Refusal, token cutoff, malformed output or invented text becomes `invalid_reply`; a correctly empty negative reply becomes `not_recipe`. These are mechanical checks, **not proof that every ingredient or instruction was extracted or correctly assigned**. The validator does not establish semantic completeness, ordering fidelity or safe cooking advice (`server/src/recipe.ts`).

   Dispatch, completion and reads check the saved source and keyword again. Completion is a conditional update of the matching pending request, guarded by opaque request ID, format version, SHA-256 body digest and eligibility. A changed, untagged, outdated or deleted source cannot receive a late result, even if a memory ID is reused (`server/src/smartTags.ts`).

5. **Read in the recipe sheet.** `/api/me` advertises **`recipe-v1`**, including when AI is off so existing cards remain readable. `GET /api/memories/:id/recipe` returns `{ memoryId, updatedAt, state }`, with state `idle`, `pending`, `ready` plus card, or `failed` plus safe reason. It is a pure read. `POST` to that path accepts only `{ expectedUpdatedAt }`, rechecks the saved version and eligibility transactionally, requests idle work or retries a failure, and answers 202 pending or 200 ready without waiting for Claude. Pending/ready repeats do not make another attempt. Both responses are `no-store`. Missing memory is 404; changed/outdated/untagged/empty source is 409; unavailable processing is 503. Ready active cards can be returned without AI. **Both routes are session-only:** no session or a Shortcuts bearer key gets 401; cross-site POST gets 403. Siri remains limited to its existing capture/Ask routes (`server/src/app.ts`, `server/src/auth.ts`).

   The sheet appears only for a saved Recipe keyword on a capable server. It shows the card before **Original recipe note**, with title fallback, supplied yield/times, individual ingredient checkboxes, numbered instructions and optional notes. Rendering is React text, not model HTML. Ingredient ticks are temporary component state, keyed by memory/version/card and ingredient position (duplicate lines tick separately); they are not persisted or exported. **Edit original note** focuses the existing editor. Formatting is blocked while that editor is dirty or another action is busy; corrections use its existing Save/Cancel and discard protection. Pinning remains independent (`web/src/components/MemorySheet.tsx`, `RecipePanel.tsx`). These are source/model-test observations, not visual or accessibility validation.

   `RecipeController` validates response shape, memory ID and `updatedAt`, ignores late replies, aborts on context change/unmount, and polls pending status about every three seconds for at most twenty automatic reads. **Check again** is a GET; **Format recipe** / **Try again** is an explicit POST, never automatically retried. Network errors, version conflicts, unsupported replies and the three safe failure reasons have distinct handling; raw provider text is not shown (`web/src/lib/recipe.ts`, `web/src/api.ts`).

6. **Both files inside the ZIP.** Export remains one `recall-export-<date>.zip`, containing `memories.json`, `memories.md` and photo files, not two separate ZIP archives. `exportSnapshot` reads memories and current ready cards in one read transaction with a bulk card lookup. JSON adds an optional `recipe` card; Markdown appends **Formatted recipe** with details, ingredients, steps and notes after the intact original and existing metadata. Model-derived Markdown is escaped. Pending, failed, stale, malformed, unknown-version and untagged results are omitted; valid finished cards on outdated memories remain included. Neither file includes request IDs, source digests, failure state or temporary ingredient ticks. Export never requests or retries work. `customKeywords`, automatic tags and pin state remain distinct (`server/src/export.ts`).

**Usage and unchanged paths.** Each returned recipe reply, including unusable or stale replies, is recorded once as `usage.record("enrich", result)` during normal operation. A thrown provider call has no returned usage to record. `ai_usage` is unchanged; recipe and tagging calls share its enrichment count, so Settings says **note processing calls**, not recipes made or notes tagged. Settings explains the extra pass and that earlier notes require manual formatting. A usage-write error is logged safely and does not prevent saving the card; there is no durable retry of that usage write (`server/src/smartTagWorker.ts`, `web/src/components/SettingsSheet.tsx`, `web/src/lib/recipe.ts`). Fake token counts are test data, not real usage or cost estimates.

Recipe job writes do not change the source body, timestamps, automatic tags/category, captions/photo text, keywords, receipts, embeddings or FTS. Cards are not added to search, Ask or Related inputs. Capture/outbox/reconciliation, normal enrichment, photo-text opt-in, keyword filtering, editor Save/Cancel, pinning and exports of originals retain their existing paths. Body edits still invoke their normal enrichment/indexing behavior; keyword-only edits still do not. This batch does not automatically consume photo text: a user can explicitly add it to the note, save, then format the saved source.

## Storage, recovery and lifecycle

`server/src/migrations/007_smart_tags.ts`, appended in `migrations/index.ts`, advances **v6 to v7**. Migration 007 adds only `smart_tag_jobs`: one row per `(memory_id, kind)`, foreign key cascading on memory deletion, unique request ID, source digest, format version, state, result JSON or safe failure code, requested/finished timestamps and a pending-work index. Constraints enforce consistent pending/ready/failed rows. The current processor is `recipe`, result format **1**. Prior migrations, memory/FTS schema and `ai_usage` remain unchanged. Startup applies missing migrations transactionally with `PRAGMA user_version`; populated v6 and fresh database fixtures exercise this. Upgrade does not backfill Recipe jobs.

- **Recovery:** the worker drains persisted pending jobs at startup, on kicks and every fifteen minutes, serially within one process. It never scans old notes to invent work. Ready and failed jobs are not re-sent. A failed attempt stays failed until explicit retry creates a fresh request ID; changing and saving the body clears the old attempt, then the user must format again.
- **Storage trouble:** an outcome that cannot be saved is held in memory for another drain, avoiding another provider call in that process. Unknown future formats/kinds are not processed; future-format rows are not overwritten by ordinary current-version operations. Malformed current-version stored results read as a safe invalid-reply failure.
- **Crash window:** there is no provider exactly-once guarantee. A crash/stop after a provider call starts but before its outcome is durably saved leaves pending work that can be called again on restart. In-memory unsaved outcomes are lost. Usage recording and completion are not atomic with the external call, so recorded counts can also miss or duplicate an attempt across that window. The stop/reopen test demonstrates recovery with fakes; no real process-kill/provider experiment was run.
- **Body correction:** a real saved-body change clears pending, failed or ready work in the edit transaction. It does not automatically reformat. Saving the same body does not invalidate a card. The original remains the editable source; there is no separate card-editing workflow.
- **Keyword change:** removing Recipe clears its job/card. Case-only respelling, reordering or unrelated keyword changes preserve it. Adding Recipe to an existing memory or reconciling a held capture never queues work; choose Format recipe afterward.
- **Rename/merge:** renaming Recipe away, or merging it into another keyword, clears its work across affected memories, including outdated ones. Renaming/merging into Recipe does not request work and preserves cards on memories that already had Recipe. Renaming back is not a retry.
- **Archive/delete:** marking outdated cancels pending work but preserves a valid ready card for reads/exports; finished failures remain stored but do not show as eligible while outdated. Restore queues nothing. Deletion cascades all jobs, and a late completion cannot recreate them. Pin, category and photo changes do not invalidate a text-only card.

**Compatibility and backup implication.** New clients hide recipe features on missing/malformed capabilities; Recipe remains an ordinary keyword, and capture keeps its existing keyword-capability/reconciliation safeguards. With AI off, existing cards can be read but new ones are not queued, and later enabling AI does not backfill them. Old clients can continue using unchanged memory endpoints and ignore the additional capability; an old client that sends Recipe on a new text capture can still trigger the server's automatic request. No old browser binary was run against this server.

`server/src/db.ts` refuses a database whose `user_version` exceeds the binary's migration count. Thus an older v6 binary refuses the upgraded v7 database instead of silently opening it. That conclusion follows from the unchanged guard and its newer-schema test, not an execution of the older binary. Binary rollback alone is insufficient: any separately authorized rollback needs a compatible matched pre-upgrade database/photo backup and an explicit decision about post-backup writes, queued captures and drafts. A database-only replica does not back up photos; a ZIP export is not a database restore. No down-migration, backup operation, restore, deployment or rollback was performed here.

## Evidence map

These are executable fixture/unit/integration tests, not a browser acceptance run. Server contexts use disposable SQLite/photo stores and `FakeEmbedder` (`server/test/helpers.ts`); `FakeLlm` returns scripted JSON and artificial token counts (`server/test/fakeLlm.ts`). Held fake calls allow deterministic races. The dense Lemon bars, Chili and repeated-ingredient Pie fixtures in `server/test/recipe.test.ts` supply expected replies; they do not ask a model to extract a recipe.

| Claim | Source and actual test coverage |
| --- | --- |
| Keyword selection, card contract, full text-only request, excerpt/quantity rejection | `shared/recipe.ts`, `server/src/recipe.ts`; `server/test/recipe.test.ts`: “matches only a custom keyword whose normalized key is recipe”, “reads a dense paragraph”, “keeps repeated ingredients, in order”, changed-amount/refusal/cutoff cases. The injection case checks a scripted reply, not live prompt resistance. |
| v6 preservation, v7 fresh startup, no migration backfill | `server/src/migrations/007_smart_tags.ts`, `server/src/db.ts`; `server/test/db.test.ts`: “upgrades a populated version 6 database to Smart Tags, keeping every row and queueing no work”, fresh-table/reopen and newer-schema refusal cases. |
| Durable requests, source guards, transactions, no side effects | `server/src/smartTags.ts`; `server/test/smart-tags.test.ts`: retry request IDs, conditional completion, stale success/failure, reused memory ID, malformed/future rows, rollback, untouched memory/search/usage and restart cases. |
| Atomic capture, duplicates, edits, keyword lifecycle | `server/src/memories.ts`; `server/test/smart-tag-lifecycle.test.ts`: transaction rollback, repeated `clientId`, real body change, keyword removal/respelling, outdated/restore/delete, rename/merge, reconciliation and keyword-only enrichment isolation. |
| Recovery, one call per attempt in-process, failures and usage | `server/src/smartTagWorker.ts`; `server/test/smart-tag-worker.test.ts`: startup drain, overlapping kicks/sweeps, late outcomes after changes, stop/reopen, storage/usage errors, no re-send of failed work and no extra enrichment/caption/embedding work. |
| Immediate save and session/version boundary | `server/src/app.ts`; `server/test/recipe-api.test.ts`: “answers before the card is made, ignores a replay, and leaves the note and its ordinary tags alone”, multipart saved-text-only input, AI off/no backfill, guarded Format recipe, pure GET, safe failure/retry, session/Siri/cross-site checks. |
| ZIP fidelity and side-effect-free snapshot | `server/src/export.ts`; `server/test/export.test.ts` downloads/unzips the actual API response, compares JSON and Markdown cards and originals, verifies photo bytes, escaped Markdown, omitted invalid states and a single transactional bulk card read without writes. |
| Client compatibility, polling, sheet models, ticks and capture discovery | `web/src/api.ts`, `web/src/lib/recipe.ts`, `web/src/components/RecipePanel.tsx`, `RememberTab.tsx`, `SettingsSheet.tsx`; `web/src/lib/recipe.test.ts` covers response validation, bounded polling/aborts/stale replies, explicit single POST, dirty-editor blockers, state reset on save, independent duplicate ingredient ticks, + Recipe/typed input/limits, old-server fallback and usage copy. Components were inspected; tests exercise helpers/controllers, not rendered DOM or touch interaction. |

## Local verification

Commands below were run on December 14, 2026 from the repository root with `RECALL_LIVE_AI` unset. `vitest.config.ts` excludes `*.live.test.ts` in this environment. The runner captures raw tool output and exit metadata; no copied transcript or historical pass is substituted. The original captured gate results are preserved below and their raw output was inspected during the walkthrough correction. Typecheck, tests and build were also rerun after adding the disposable setup, against the final implementation source; only this document's verification text was updated afterward. Final diff/whitespace inspection followed that edit. No executable source changed after any gate. Runner-controlled gates following this correction report are separate and are not yet claimed as executed.

| Command | Observed outcome |
| --- | --- |
| `npm run typecheck` | Passed, exit 0. All three configured TypeScript projects checked; no errors printed. |
| `npm test` | Passed, exit 0. Vitest 5.0.5: **24 test files passed (24), 545 test cases passed (545)**, duration 15.74 seconds. The summary reports no skipped cases in this selected suite; live-provider files were excluded, not run. These are whole-suite counts, not counts of new Recipe tests. |
| `npm run build` | Passed, exit 0. Vite 8.3.5 built 57 modules; PWA 2.0.0 generated the service worker with 16 precache entries; server TypeScript build completed. This is compilation evidence, not installed-PWA validation. |
| `git diff --check` | Passed, exit 0, no output. It checks tracked changes only and does not cover this new untracked file. A direct `Select-String -Path docs/smart-tags-recipe-delivery.md -Pattern '[ \t]+$'` inspection also found no trailing whitespace. `git status --short` showed only this new file; nothing was staged. |

Walkthrough-correction recheck: `npm run typecheck`, `npm test`, `npm run build` and the final `git diff --check` all exited 0. The test run again passed **24 files and 545 cases**, in **20.48 seconds**; build again transformed 57 modules and generated 16 precache entries. Final whitespace inspection found no trailing whitespace in this document, and status still listed only this untracked delivery record. These repeated checks validate the unchanged application source, not execution of the new launcher or browser instructions.

Not run: live-provider tests, eval, browser rehearsal, visual/accessibility/device acceptance, installed-PWA/service-worker transition checks, production commands or backup/restore experiments. None is represented by the automated results.

## Reproducible local acceptance walkthrough — follow-up, not run

The disposable launch procedure below supplies session login, isolated SQLite/photos, **injected fake LLM and fake embedder**, and `recipe-v1`/AI enabled. It combines the worker/enricher/usage wiring in `server/test/recipe-api.test.ts` with the loopback HTTP, built-web and lost-response pattern in `scripts/verify-memory-features.mjs`. It does not run that older harness or the normal server entrypoint, load `.env`, or instantiate real providers. The instructions were checked against those source interfaces; **the launcher and browser scenarios have not been executed**. The four project gates do not execute Markdown examples.

### Disposable setup (follow-up, not run)

With the checkout's existing dependencies and Node 22+ in **PowerShell 7**, run `npm run build` from the repository root (reuse a successful build of this same source). Then paste the whole block below in that terminal. It runs JavaScript from stdin, creates only a fresh OS temporary data directory, serves `dist/web` on an OS-assigned loopback port, and prints the URL. No harness file is added to the repository. Keep that terminal running. The fake has exact scripted replies for the starter note and its butter correction; every recipe call waits for manual release. Ordinary tagging is never held.

<details>
<summary>Copyable PowerShell launcher</summary>

```powershell
@'
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { serve } from "@hono/node-server";
import { createApp } from "./dist/server/src/app.js";
import { openDb } from "./dist/server/src/db.js";
import { MemoryStore } from "./dist/server/src/memories.js";
import { PhotoStore } from "./dist/server/src/photos.js";
import { SearchIndex } from "./dist/server/src/search.js";
import { hashPasswordSync } from "./dist/server/src/password.js";
import { UsageLog } from "./dist/server/src/ai.js";
import { Enricher, ENRICH_PROMPT } from "./dist/server/src/enrich.js";
import { RECIPE_PROMPT } from "./dist/server/src/recipe.js";
import { SmartTagWorker } from "./dist/server/src/smartTagWorker.js";

if (process.env.RECALL_LIVE_AI) throw new Error("RECALL_LIVE_AI must be unset");
const dir = await mkdtemp(join(tmpdir(), "recall-recipe-fixture-"));
let tick = 0;
const now = () => (tick = Math.max(Date.now(), tick + 1));
const db = openDb(join(dir, "recall.db"));
const store = new MemoryStore(db, new PhotoStore(join(dir, "photos")), now);
const vocabulary = new Map();
const vector = (text) => {
  const v = new Float32Array(1024);
  for (const word of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (!vocabulary.has(word)) vocabulary.set(word, vocabulary.size);
    v[vocabulary.get(word) % v.length]++;
  }
  const norm = Math.hypot(...v);
  return norm ? v.map((x) => x / norm) : v;
};
const search = new SearchIndex(db, {
  model: "fixture-only", embedDocuments: async (texts) => texts.map(vector),
  embedQuery: async (text) => vector(text),
}, now);
search.attach(store);
const empty = { title: "", servings: "", prepTime: "", cookTime: "", ingredients: [], steps: [], notes: [] };
const replies = new Map([1, 2].map((amount) => [
  `Lemon toast. Serves 2. 2 slices bread, ${amount} tbsp butter, ½ lemon. Toast the bread. Spread the butter. Squeeze lemon over it.`,
  { isRecipe: true, ...empty, title: "Lemon toast", servings: "2",
    ingredients: ["2 slices bread", `${amount} tbsp butter`, "½ lemon"],
    steps: ["Toast the bread.", "Spread the butter.", "Squeeze lemon over it."] },
]));
let held = null, next = null, dropNext = false, origin;
const calls = [], creates = [];
const llm = { model: "fixture-only", complete: async (request) => {
  let json;
  if (request.system === RECIPE_PROMPT) {
    const body = String(request.content);
    const scripted = next;
    next = null;
    calls.push(body);
    await new Promise((release) => { held = { body, release }; });
    if (scripted?.mode === "unavailable") throw new Error("scripted outage");
    json = scripted?.mode === "invalid" ? null : scripted?.json ?? replies.get(body)
      ?? { isRecipe: false, ...empty };
  } else if (request.system === ENRICH_PROMPT) {
    json = { category: "hobbies", tags: ["fixture"] };
  } else throw new Error("No scripted reply for this operation");
  return { json, model: "fixture-only", inputTokens: 0, outputTokens: 0, stopReason: "end_turn" };
} };
const usage = new UsageLog(db, now);
const enricher = new Enricher({ store, llm, usage });
enricher.attach();
const worker = new SmartTagWorker({ smartTags: store.smartTags, llm, usage });
const config = {
  production: false, port: 0, dataDir: dir, modelDir: join(dir, "unused-models"),
  webDist: resolve("dist/web"), passwordHash: hashPasswordSync("fictional-local-password"),
  usingDevPassword: false, sessionSecret: "fictional-recipe-secret-at-least-32-characters",
  anthropicApiKey: null, model: llm.model, timeZone: "America/New_York",
};
const app = createApp({ config, store, search, llm, usage, enricher, recipeWorker: worker, now });
const server = serve({ hostname: "127.0.0.1", port: 0, fetch: async (request, env) => {
  const path = new URL(request.url).pathname;
  if (path === "/__fixture") {
    if (request.method !== "POST" || request.headers.get("origin") !== origin)
      return new Response("Use the fixture page console", { status: 403 });
    const command = await request.json();
    if (command.action === "release" && held) {
      const pending = held; held = null; pending.release();
    }
    if (command.action === "next") next = command.reply;
    if (command.action === "drop") dropNext = true;
    return Response.json({ held: held?.body ?? null, calls, creates, dropNext,
      jobs: db.prepare("SELECT memory_id, request_id, state FROM smart_tag_jobs ORDER BY memory_id").all(),
    }, { headers: { "cache-control": "no-store" } });
  }
  const isCreate = request.method === "POST" && path === "/api/memories";
  const drop = isCreate && dropNext;
  if (isCreate) dropNext = false;
  const copy = isCreate ? request.clone() : null;
  const response = await app.fetch(request, env);
  if (isCreate && response.ok) {
    const input = copy.headers.get("content-type")?.includes("multipart/form-data")
      ? Object.fromEntries(await copy.formData()) : await copy.json();
    const memory = await response.clone().json();
    creates.push({ clientId: input.clientId, id: memory.id, status: response.status, dropped: drop });
    if (drop) {
      await response.arrayBuffer(); // The real app has accepted and committed this capture.
      return new Response(new ReadableStream({ start(controller) {
        controller.error(new Error("fictional connection lost after acceptance"));
      } }), { status: response.status, headers: { "content-type": "application/json" } });
    }
  }
  return response;
} });
await once(server, "listening");
origin = `http://127.0.0.1:${server.address().port}`;
worker.start();
console.log({ origin, dataDirectory: dir, password: "fictional-local-password" });
'@ | node --input-type=module
```

</details>

Open the printed URL in a fresh temporary browser profile with service workers and IndexedDB allowed; use only this synthetic instance in that profile. Enter `fictional-local-password` in **Password**, click **Unlock**, and wait for Remember. Do not use an existing Recall tab or `npm run dev`. A fresh profile isolates the outbox, session cookie and service worker as well as the server's fresh database/photos.

In this page's developer-tools Console, define the fixture control (redefine it after a reload):

```javascript
window.fixture = async (action = "status", reply) => {
  const response = await fetch("/__fixture", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, reply }),
  });
  if (!response.ok) throw new Error(`Fixture control: ${response.status}`);
  return response.json();
};
await fixture();
```

After each tagged save or manual formatting request, call `await fixture()` until `held` contains that note. Inspect pending state **before** `await fixture("release")`; release answers only the currently held call. The serial worker may then hold the next queued note, so release each separately. Poll status until its job is ready/failed, then reopen the sheet (or use Check again). `calls` counts recipe attempts only; `creates` records accepted HTTP creates with their stable client IDs, memory IDs and 201/200 status; `jobs` exposes current request IDs for comparison. These fixture controls are outside the product API, loopback-only and same-origin POST-only.

Before offline testing, while online run `await navigator.serviceWorker.ready` in the Console, confirm `(await navigator.serviceWorker.getRegistration()).active.state` is `"activated"`, reload normally, and require `navigator.serviceWorker.controller !== null` to be `true`. If it is false, stop that scenario and record the failure; do not claim offline coverage. In Chromium DevTools, keep Application → Service Workers → **Bypass for network** off. Set Network → **Offline**, capture the synthetic note, then reload normally (not a cache-bypassing reload); verify Remember and the queued note survive. Restore **No throttling**, allow the app's online event/30-second outbox sync to run, and inspect fixture status once online. Do not close the fixture server or clear site data during this test.

For a response lost **after acceptance**, first finish prior queued work, then run `await fixture("drop")` while online and save one new tagged starter note. The wrapper awaits the real create response and consumes it before returning an errored response stream, as in the existing browser harness. Inspect status: the first entry for that capture must be 201 with `dropped: true` and a pending job/held call. Keep the page open for the 30-second outbox retry (or toggle Offline then No throttling). Require a second `creates` entry with the **same clientId and memory ID**, status 200, the same job request ID and no extra recipe call; release the held reply and confirm one finished card. This is separate from disconnecting before Save. For a failing manual Format/Try again request, use DevTools Network request blocking for `*/api/memories/*/recipe`, click once, unblock, and verify no automatic POST on reconnect; Check again may GET, and a new attempt requires another explicit click.

To script failure, run `await fixture("next", { mode: "invalid" })` or `await fixture("next", { mode: "unavailable" })` **before** the next save/Format/Try again; wait for `held`, then release. The override is consumed by that next recipe call, not ordinary tagging. Without an override, unknown source text gets a well-formed negative reply. For the repeated-ingredient check, copy the `PIE` source and `PIE_CARD` object from `server/test/recipe.test.ts` into the note and a Console variable `pieCard` respectively (omit the TypeScript type annotation), then run `await fixture("next", { json: { isRecipe: true, ...pieCard } })` before Save. All reply fields must match the source, because the real validator still runs.

After the walkthrough, stop the foreground launcher with Ctrl+C and close/discard the temporary browser profile. The printed temporary directory contains only this fixture's data and can be removed afterward by its exact printed path. Nothing here performs a production backup, restore or rollout.

### Browser scenarios (follow-up, not run)

Use this single-paragraph source:

> Lemon toast. Serves 2. 2 slices bread, 1 tbsp butter, ½ lemon. Toast the bread. Spread the butter. Squeeze lemon over it.

For the harness, script a positive reply with `isRecipe: true`, title `Lemon toast`, servings `2`, empty prep/cook times, ingredients `2 slices bread`, `1 tbsp butter`, `½ lemon`, the three source sentences as steps, and empty notes. This is synthetic expected data, not a quality result.

1. **Typed selection and immediate save:** type the note, type ` Recipe ` in Keywords, and Save (including a run leaving valid keyword input unfinished). Confirm one saved recall/pill and a pending card while the fake is held; saving must not wait for release. Release it, reopen and confirm the readable card, original paragraph and exact `½` amount.
2. **Shortcut:** create a second synthetic note with **+ Recipe**, verify it only attaches one pill and shows the extra-call explanation, then Save. Try already-selected `RECIPE`, comma paste and ten keywords: no duplicate or displaced pill. Compare its resulting card with the typed path.
3. **Ingredient checks and intact original:** tick/untick each ingredient. The note/editor must not change; close/reopen resets ticks. Check duplicate ingredient lines independently using the Pie fixture. Inspect narrow-screen wrapping, focus/keyboard operation and touch targets separately; these remain visual/device follow-ups.
4. **Correction and manual reformat:** choose Edit original note; change `1 tbsp butter` to `2 tbsp butter`. Verify formatting is blocked while dirty, Cancel restores the source, and pin/unpin does not save/discard the draft. Repeat and Save: old card disappears, no automatic recipe call occurs. Reopen and choose Format recipe with an updated scripted reply. Confirm the new amount and unchanged source after formatting. Attempt navigation with another unsaved edit to check discard protection.
5. **Offline replay:** with the local client loaded, disconnect, capture another tagged note, reload and verify the retained outbox data. Reconnect and let it sync: one memory and one job for the stable `clientId`. Also simulate a lost response after server acceptance and replay that capture: no duplicate job/call. An unavailable recipe POST must not be automatically replayed. Check again reads status. These browser/service-worker scenarios are unrun; server duplicate and client-controller portions have automated coverage.
6. **Non-recipe controls and failure:** save `Call the plumber about the sink.` without Recipe: no recipe request. Save it with Recipe and script `isRecipe: false` with all fields empty: a safe not-recipe message, intact note and no automatic retries. Explicit Try again should create one new attempt. Separately script malformed output and an unavailable provider to inspect their distinct messages.
7. **Export, removal and lifecycle:** export before removal and inspect both `memories.json` and `memories.md` inside the ZIP for the intact original plus matching finished card, separate custom keywords/tags/pin state and no ticks/job metadata. Remove Recipe and Save: card disappears; export again omits it while retaining the note. Re-add Recipe: manual Format recipe is required. Mark a ready copy outdated and check its card/export remains; restore must not request work. Delete a separate pending copy while its fake call is held, release it and confirm it stays deleted.

All walkthrough steps remain follow-up browser acceptance, including readability on reopen. Passing helper and API tests is not a claim that this walkthrough was executed.

## Limits and next decisions

- **Source-only corrections:** fix the original note and explicitly format again. There is no independent card editor or automatic correction/reformat loop.
- **Real fidelity remains unknown:** scripted replies cannot estimate extraction quality, instruction resistance, recipe completeness, dense-text success, provider latency or real token cost. Validate real recipes, mixed fractions, duplicated ingredients, long/dense text and incomplete recipes in a separately authorized provider task. Token cutoffs currently fail safely, without a second automatic recipe call.
- **No automatic photo ingestion:** photos/captions/OCR are excluded from recipe input. Explicitly copying text into the note is the existing bridge; it does not establish OCR fidelity.
- **No cookbook scaling:** no quantity conversion, portion scaling, meal planning or cookbook import is implemented.
- **Documents/HSA are future decisions:** preserve document originals and define privacy, consent, provider access and retention before any HSA processing. This epic implements no HSA processor or document-ingestion flow. The broader document/original storage decision remains open; the current SQLite job/card storage is not that decision.
- **Device and compatibility follow-up:** installed-PWA offline/reconnect, service-worker updates, real iPhone/Safari layout, touch/checkbox behavior and an actual old-client/new-server session remain unverified. Source compatibility and deterministic tests do not replace those checks.
- **Recovery/accounting:** decide separately whether future work needs stronger provider-call deduplication or durable usage reconciliation; current recovery can repeat a call after a crash. No such expansion is part of this delivery task.

This record describes the branch as implemented. No code gap was repaired or hidden to make the record pass. The outstanding gaps are the validation and product decisions above; this task stops without commit, push, deployment or starting another epic.
