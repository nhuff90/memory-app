import type { LlmClient, LlmRequest, LlmResult, UsageLog } from "./ai.js";
import { buildRecipeRequest, parseRecipeReply } from "./recipe.js";
import type { RecipeOutcome, SmartTagJob, SmartTagStore } from "./smartTags.js";

/** The recovery sweep runs on the same cadence as auto-tagging's. */
const SWEEP_EVERY_MS = 15 * 60 * 1000;

const UNAVAILABLE: RecipeOutcome = { status: "failed", reason: "unavailable" };
const INVALID_REPLY: RecipeOutcome = { status: "failed", reason: "invalid_reply" };

/**
 * A short label for an error that never includes its message: an HTTP status, a storage or system code, or the
 * error's class. Provider messages, request bodies and credentials can't reach the log this way.
 */
function errorLabel(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const { status, code } = error as { status?: unknown; code?: unknown };
    if (typeof status === "number" && Number.isInteger(status)) return `status ${status}`;
    if (typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code;
  }
  if (error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name)) return error.name;
  return "unknown error";
}

/**
 * Turns pending recipe requests into recipe cards in the background, one at a time, after the capture that asked for
 * them has been saved. It only ever works from the persisted queue in `smart_tag_jobs` (never by scanning memories):
 * on `start`, after each `kick`, and on a recovery sweep every 15 minutes, so work left pending by a restart is
 * picked up again. Across a crash a request may be sent once more; within one process it is sent at most once.
 *
 * Each request is checked again just before it is sent, and sends only the saved note. Every reply Claude returns is
 * recorded as usage once, and the outcome (a card, `not_recipe`, `invalid_reply`, or `unavailable` when the call
 * failed) is saved through the store's guarded completion, so a note edited, untagged, marked outdated or deleted
 * during the call never receives it. Failures stay failed until the user asks again. A note never depends on this:
 * nothing here touches the memory, its tags, captions or embeddings, and an error only delays the work.
 */
export class SmartTagWorker {
  private running: Promise<void> | null = null;
  /** A kick arrived during a drain, so another drain follows it. */
  private again = false;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /**
   * Outcomes Claude already returned whose saving failed, by request ID. They are saved again at the start of each
   * drain and their requests are never sent again, so a storage error costs no second call.
   */
  private readonly unsaved = new Map<string, { job: SmartTagJob; outcome: RecipeOutcome }>();

  constructor(
    private readonly deps: {
      smartTags: SmartTagStore;
      llm: LlmClient;
      usage: UsageLog;
      /** Receives short messages only: memory IDs, outcomes and error labels, never notes, prompts or replies. */
      log?: (message: string) => void;
    },
  ) {}

  /** Works through pending requests now, then sweeps for them every 15 minutes until `stop`. */
  start(): void {
    if (this.stopped) return;
    if (!this.timer) {
      this.timer = setInterval(() => this.kick(), SWEEP_EVERY_MS);
      this.timer.unref();
    }
    this.kick();
  }

  /**
   * Asks for pending requests to be worked through soon. Returns at once: the drain starts after the caller's
   * synchronous work (its transaction included) has finished. During a drain, it makes sure another one follows.
   */
  kick(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.again = false;
    this.running = Promise.resolve()
      .then(() => this.drain())
      .catch((error: unknown) => this.log(`Recipe cards paused until the next sweep (${errorLabel(error)})`))
      .finally(() => {
        this.running = null;
        if (this.again) this.kick();
      });
  }

  /** Resolves once no drain is running or due to follow. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /**
   * Stops for good: no new drain, no sweep, and nothing more is read or written, even when a call that is already
   * under way returns. Its request stays pending for the next process to pick up.
   */
  stop(): void {
    this.stopped = true;
    this.again = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.unsaved.clear();
  }

  private log(message: string): void {
    try {
      (this.deps.log ?? console.error)(message);
    } catch {
      // A failing logger must not stop the work or leave a rejection behind.
    }
  }

  private async drain(): Promise<void> {
    if (this.stopped) return;
    this.saveUnsaved();
    // Requests tried in this drain. One that couldn't be read is not tried again until the next drain.
    const tried = new Set<string>();
    for (;;) {
      if (this.stopped) return;
      const skipped = tried.size + this.unsaved.size;
      const job = this.deps.smartTags
        .pending("recipe", skipped + 1)
        .find((each) => !tried.has(each.requestId) && !this.unsaved.has(each.requestId));
      if (!job) return;
      tried.add(job.requestId);
      try {
        await this.process(job);
      } catch (error) {
        if (this.stopped) return;
        this.log(`Recipe card for memory ${job.memoryId} skipped until the next sweep (${errorLabel(error)})`);
      }
    }
  }

  /** One request: checked again, sent once, its reply recorded and its outcome saved if it still applies. */
  private async process(job: SmartTagJob): Promise<void> {
    const { smartTags, llm, usage } = this.deps;
    const dispatch = smartTags.dispatch(job);
    if (!dispatch) return;
    let request: LlmRequest;
    try {
      request = buildRecipeRequest(dispatch.body);
    } catch {
      // Notes are never longer than a recipe card reads, so this isn't expected; nothing is sent.
      this.save(job, INVALID_REPLY);
      return;
    }

    let result: LlmResult;
    try {
      result = await llm.complete(request);
    } catch (error) {
      if (this.stopped) return;
      this.log(`Recipe card for memory ${job.memoryId} unavailable (${errorLabel(error)})`);
      this.save(job, UNAVAILABLE);
      return;
    }
    if (this.stopped) return;

    try {
      usage.record("enrich", result);
    } catch (error) {
      this.log(`Couldn't record usage for the recipe card for memory ${job.memoryId} (${errorLabel(error)})`);
    }
    let outcome: RecipeOutcome;
    try {
      outcome = parseRecipeReply(result, dispatch.body);
    } catch {
      outcome = INVALID_REPLY;
    }
    if (outcome.status === "failed") {
      this.log(`No recipe card for memory ${job.memoryId}: ${outcome.reason} (stop reason: ${stopLabel(result)})`);
    }
    this.save(job, outcome);
  }

  /** Saves an outcome over its own request only. A storage error keeps it for the next drain instead. */
  private save(job: SmartTagJob, outcome: RecipeOutcome): void {
    try {
      this.deps.smartTags.finish(job, outcome);
      this.unsaved.delete(job.requestId);
    } catch (error) {
      this.unsaved.set(job.requestId, { job, outcome });
      this.log(`Couldn't save the recipe card for memory ${job.memoryId}; trying again later (${errorLabel(error)})`);
    }
  }

  private saveUnsaved(): void {
    for (const { job, outcome } of [...this.unsaved.values()]) {
      if (this.stopped) return;
      this.save(job, outcome);
    }
  }
}

/** The reply's stop reason when it is a plain identifier, so nothing from the reply itself reaches the log. */
function stopLabel(result: LlmResult): string {
  const reason = result.stopReason;
  return typeof reason === "string" && /^[a-z_]{1,40}$/.test(reason) ? reason : "other";
}
