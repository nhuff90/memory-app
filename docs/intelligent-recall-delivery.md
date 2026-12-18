# Intelligent Recall: local verification handoff

December 18, 2026. **Local, fake-provider evidence only:** FakeLlm, FakeEmbedder,
the real in-process app and disposable SQLite. No deployment, production data,
live model call, CLI sign-in or external upload. These results do not establish
live answer quality or production readiness.

Branch: `codex/intelligent-recall`; HEAD and verification baseline:
`2736c568b51b6fb3403d90cb38532d3d75754a6e`. This note and
`server/test/intelligent-recall-flow.test.ts` are uncommitted. This verification
task changes no application behavior, dependencies, migrations or past delivery
records. The accepted flow test was preserved during this documentation follow-up.

Relevant history, confirmed with `git log` (oldest first):

- `ef48121`: editable cards and ingredient sections independent of the original.
- `9f37fe3`: recipe search text, previews and Ask filter contracts.
- `a83a389`: searchable recipe index lifecycle.
- `09ed4ab`: corrected recipe content in filtered search.
- `c1942a9`: Ask within selected collections and filters.
- `b6e73ad`: saved corrections as web Ask facts.
- `4250c9a`: filtered Ask and compact previews exposed to Recall.
- `71a7ae8`: web validation of previews and filtered Ask requests.
- `93cd56c`: collections in the Recall tab.
- `64eeb21`: corrected titles and matches in memory lists.
- `2736c56`: Ask within visible collections and filters.

## Cross-feature proof

`server/test/intelligent-recall-flow.test.ts`, **"carries generated and corrected
cards through collections, search, Ask, export and a stale editor"**, uses
`makeContext` (`server/test/helpers.ts`) for a temporary database, FakeEmbedder,
real SearchIndex and authenticated HTTP client, plus FakeLlm and SmartTagWorker.

1. POST fictional Autumn soup with `Recipe` and `Weeknight`, a Home note with
   `Recipes` (plural), Turnip mash, and an outdated Old fennel stew control.
   Normal saved-memory processing generates three recipe cards with fake replies.
2. Read the generated card and PUT its `expectedUpdatedAt` and `expectedRevision`
   with title **Fennel bisque**, **4 cups stock** and **1 fennel bulb**. Reopen the
   same ID; the original note still contains **6 cups stock** and **2 carrots**.
3. Check normal list/search, whole-keyword `ReCiPe` filtering and Recipe/Pinned
   intersection. Fennel, title and ingredient queries return the single soup ID
   with current previews, excluding Home and the outdated control.
4. POST scoped Ask for Recipe and Recipe/Pinned. Validate citation IDs against
   the supplied notes even when the fake reply invents foreign citations. The
   request contains 4 cups and fennel, with no 6 cups, carrots, outdated 9 cups
   or unrelated Home content. Recipe-only scope also supplies the other recipe.
5. Unzip the HTTP export: JSON and Markdown retain the original and corrected
   card; JSON keeps custom keywords, automatic tags and pin state distinct.
6. Save again as Saffron bisque with 3 cups and saffron. Fennel disappears from
   filtered search; list, search and Ask use the new facts. An editor holding the
   prior revision gets `409 card_changed` without overwriting the newer save.
7. Unpin the soup: empty Recipe/Pinned returns `NOTHING_FOUND` and no model call.
   Across both edits there are still only three formatting calls, unchanged job
   identity/state rows and no new document embeddings.

## Focused evidence map

These are existing assertions, inspected in source; no duplicate tests were added.
Parameterized titles below retain their exact source placeholders.

| Case | File and exact test title | What it checks |
| --- | --- | --- |
| 50/51 boundary | `server/test/scoped-ask.test.ts` — "uses the eligible threshold with %i notes, many decoys and a lexical miss" | Runs 0, 1, 50, 51 eligible notes: 50 supplies the scope; 51 with no match makes no call; decoys stay excluded. |
| Old server | `web/src/lib/scopedAsk.test.ts` — "blocks unsupported filtered Ask and leaves filtered search available for %j"; "never falls back globally after a scoped HTTP %s" | Missing capability blocks sending; 404/405/500 do not widen to global Ask. |
| AI off | `server/test/intelligent-recall-api.test.ts` — "advertises scoped Ask independently of aiEnabled (%s), and permits AI-off reads" | List/search previews work; Ask returns 503 with no provider call when disabled. |
| Shortcuts isolation | `server/test/intelligent-recall-api.test.ts` — "opts session Ask into card-only retrieval above the small-library fallback while keeping Shortcuts evidence" | Bearer requests retain original-note evidence, cannot opt into corrected cards, and reject scope. |
| Rename and archive | `server/test/scoped-ask.test.ts` — "intersects exact user keywords, category and pin, excluding renamed and archived notes" | Old keyword scope empties after rename, new scope finds the note; archived and selector-mismatched notes never enter prompt/citations. |
| Stale UI reply | `web/src/lib/scopedAsk.test.ts` — "switches Recipe to Home and ignores a late Recipe reply under the new label"; "clears a settled answer on card edit and rejects an older in-flight answer after refresh" | Late transports cannot overwrite new scope/save results, even when cancellation is ignored. |
| Restart | `server/test/recipe-index.test.ts` — "rebuilds fresh and populated v7 files using only existing valid current generated and edited cards" | Two opens rebuild valid cards, preserve persistent records/embeddings/usage, and leave user_version at 7. |

## Data, privacy and restart behavior

`shared/recipeRecall.ts:projectRecipeText` projects current card facts; original
body stays separate. `server/src/recipeIndex.ts:recipeLexicalCandidates` combines
card and original-note lexical matches by memory ID. Original amounts remain
searchable as original evidence; a correction does not erase the note. Preview
excerpts come only from current card facts. Card edits do not regenerate
embeddings. Strict duplicate search and Related retain their original behavior.

`server/src/ask.ts:formatNotes` sends a manually edited card instead of that
memory's original body, automatic tags, captions or photo text, so those sources
cannot reintroduce superseded amounts. ID/date/category and labelled custom
keywords remain. Generated cards and ordinary notes keep original evidence,
including available captions, tags and capped transcribed photo text. Ask sends
at most 50 current notes in scope, rechecking selectors after asynchronous search;
out-of-scope and outdated notes are excluded. Show outdated affects browsing only.
Tests inspect fake requests, not a real model's compliance with the prompt.

`server/src/app.ts` enables corrected-card evidence for session Ask; scoped Ask
is session-only. Shortcuts keep global current-memory Ask over original notes,
without web filters or manual corrections. All fixtures here are fictional and
temporary; no saved personal notes or external services are used.

On each `openDb` in `server/src/db.ts`, after migrations,
`initializeRecipeIndex(db, ...readyRecipeCards())` builds `temp.recipe_fts` and
TEMP invalidation triggers. Existing valid current generated and edited cards
become searchable without reformatting, embedding or AI usage, even with AI off.
Invalid, stale, pending, failed, untagged and unknown-format cards are omitted.
Outdated cards can remain indexed for browsing but visibility filters apply.
Successful card saves replace the entry transactionally; later source changes
invalidate it. The restart test above checks this on disposable v7 files.

Migrations remain **001–007**. The Intelligent Recall commits after `ef48121`
add no persistent schema migration (confirmed by the migration diff); this task
adds none. The connection-local index disappears on close and rebuilds on open.
Saved edits live in existing `smart_tag_jobs.result_json`, not the TEMP index.
Rolling back to a v7 binary removes the newer search/Ask behavior but does not
itself delete those JSON rows; interpreting/editing them depends on that binary's
card-format support. An app knowing fewer than seven migrations refuses a v7
database under the version guard. Do not lower user_version or assume an older
binary preserves edit semantics. A pre-upgrade restore would require a separately
reviewed matched database/photo backup and could lose later writes. No old binary,
backup, restore, down-migration or rollback was exercised here.

## Local checks and remaining verification

Run from `C:/Users/Nate/repos/memory-app` with `RECALL_LIVE_AI` unset (confirmed
absent before checks). `vitest.config.ts` excludes live tests in that state.
Command output and process exits are captured by the runner; no copied logs.

| Command | This follow-up's observed result |
| --- | --- |
| `npm test -- server/test/intelligent-recall-flow.test.ts server/test/intelligent-recall-api.test.ts web/src/lib/scopedAsk.test.ts` | Exit 0; 3 files, 57 tests passed. |
| `npm test` | Exit 0; 34 files, 825 tests passed. |
| `npm run typecheck` | Exit 0; all three TypeScript projects passed. |
| `npm run build` | Exit 0; 67 modules transformed, 16 PWA precache entries; server compilation completed. |
| `git diff --check` | Exit 0, no output; tracked changes only (tracked diff is empty). |

`rg -n '[ \t]+$' server/test/intelligent-recall-flow.test.ts docs/intelligent-recall-delivery.md`
returned no matches (exit 1, ripgrep's no-match result), separately checking the
two untracked files for trailing whitespace. `git status --short` shows only
these two untracked files, with nothing staged.

The queue runner will independently rerun its four gates after this report;
those results are pending and are not claimed here. Historical round-01 results
are not substituted for current execution evidence.
Only this documentation was edited after the test runs, typecheck and build;
the application and accepted flow test stayed unchanged. No product defect was
revealed by those checks.

## Phone walkthrough — planned, not run

Use an isolated disposable local app with injected fake providers and the same
fictional fixtures; never a production login, real notes or a live AI key.

1. In Recall, open the Recipe collection, then intersect with Pinned. Confirm
   the Fennel bisque title on the same memory, with Home/outdated controls absent.
2. Type `bulb` or `fennel` into search: expect that one card and its edited
   ingredient excerpt. Reopen it and inspect the unchanged original note.
3. Ask about stock, delay the fake reply, switch from Recipe to Home, and ask
   again. Release the Home reply, then the old Recipe reply: only the Home answer
   should remain under Home. Clearing filters must not ask automatically.
4. Save the card again as Saffron bisque, 3 cups stock and saffron. Return to
   Recipe/Pinned: old answers clear, saffron finds the same memory, fennel no
   longer does. Submit again for the new facts; a stale second editor must show
   a conflict. Export and compare corrected card versus retained original.

WebKit, physical iPhone/Safari and this interactive phone walkthrough remain
unrun: request-controller/static-render tests do not prove touch, keyboard,
layout, browser lifecycle or installed-PWA behavior. Live-model checks remain
unrun and outside this task: fake answers establish plumbing and evidence
selection, not real formatting/answer quality. Old-binary rollback remains a
source-based compatibility assessment, not an operational rehearsal. These gaps
preclude claims of mobile acceptance, live quality or production readiness.
