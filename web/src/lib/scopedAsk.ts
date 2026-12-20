import type { AskScope } from "../../../shared/askScope";
import { CATEGORY_LABELS } from "../../../shared/types";
import { ApiError, askRecallQuestion, errorMessage } from "../api";
import type { AnswerState } from "../components/AnswerCard";
import { recallAskBlocker, type RecallFilters } from "./intelligentRecall";

export function askScopeLabel({ keyword, selected }: RecallFilters): string {
  const filters = [
    ...(keyword === null ? [] : [`Collection “${keyword}”`]),
    ...(selected === null ? [] : [selected === "pinned" ? "Pinned" : CATEGORY_LABELS[selected]]),
  ];
  return filters.length ? `Current memories · ${filters.join(" ∩ ")}` : "All current memories";
}

export interface ScopedAnswer { key: string; state: AnswerState }

/** Clearing is an explicit browsing action; asking again always requires a separate submit. */
export function clearAskFilters(request: ScopedAskRequest, changeFilters: (filters: RecallFilters) => void) {
  request.invalidate();
  changeFilters({ keyword: null, selected: null });
}

/** Owns deliberate submissions only. Cancellation is also checked when a transport ignores AbortSignal. */
export class ScopedAskRequest {
  private key: string | null = null;
  private pending: AbortController | null = null;

  constructor(private readonly publish: (answer: ScopedAnswer | null) => void) {}

  enter(key: string) {
    this.invalidate();
    this.key = key;
  }

  invalidate() {
    this.key = null;
    this.pending?.abort();
    this.pending = null;
    this.publish(null);
  }

  async submit(key: string, question: string, options: { me: unknown; scope?: AskScope }) {
    if (this.key !== key || this.pending || !question.trim() || recallAskBlocker(options.me, options.scope)) return;
    const controller = new AbortController();
    this.pending = controller;
    const current = () => this.key === key && this.pending === controller && !controller.signal.aborted;
    const publish = (state: AnswerState) => { if (current()) this.publish({ key, state }); };
    question = question.trim();
    publish({ question, status: "loading" });
    try {
      const response = await askRecallQuestion(question, { ...options, signal: controller.signal });
      // Older servers can return citations after all their matching results have disappeared.
      if (response.usedIds.length && !response.results.some((memory) => response.usedIds.includes(memory.id))) {
        publish({ question, status: "changed" });
        return;
      }
      publish({ question, status: "done", response });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && error.code === "ask_sources_changed") {
        publish({ question, status: "changed" });
        return;
      }
      const unsupported = options.scope !== undefined && error instanceof ApiError && [404, 405].includes(error.status);
      publish({ question, status: "error", message: unsupported
        ? "This server doesn't support filtered questions. Use search, or clear the filters before asking again."
        : errorMessage(error) });
    } finally {
      if (current()) this.pending = null;
    }
  }
}
