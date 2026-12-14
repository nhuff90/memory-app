/**
 * Smart Tags: at most one request and its result per memory and processor (`kind`), so unfinished work survives a
 * crash and a late result can be matched to the exact request that asked for it.
 *
 * - `request_id` is a fresh opaque ID for every new attempt; a result is only saved over the pending row that still
 *   carries the same ID, so a removed, replaced or retried request (or a deleted and reused memory ID) never receives
 *   a stale result.
 * - `source_digest` identifies the saved body the request read (SHA-256 of the body), so a result is never shown on a
 *   memory whose text changed. The body itself, prompts and provider errors are never stored here.
 * - `format_version` is the processor's result format. Rows of a version this app doesn't know are left as they are.
 * - Only a `ready` row has `result_json`, only a `failed` row has `failure_code` (a short safe code, never an error
 *   message), and only finished rows have `finished_at`. No row means nothing was requested (idle).
 *
 * No existing memory gets a row: work is only ever requested explicitly.
 */
export default /* sql */ `
CREATE TABLE smart_tag_jobs (
  memory_id      INTEGER NOT NULL REFERENCES memories (id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind <> ''),
  request_id     TEXT NOT NULL UNIQUE CHECK (request_id <> ''),
  source_digest  TEXT NOT NULL CHECK (source_digest <> ''),
  format_version INTEGER NOT NULL CHECK (format_version >= 1),
  state          TEXT NOT NULL CHECK (state IN ('pending', 'ready', 'failed')),
  result_json    TEXT,
  failure_code   TEXT CHECK (
    failure_code IS NULL OR (length(failure_code) BETWEEN 1 AND 40 AND failure_code NOT GLOB '*[^a-z_]*')
  ),
  requested_at   INTEGER NOT NULL,
  finished_at    INTEGER,
  PRIMARY KEY (memory_id, kind),
  CHECK ((state = 'ready') = (result_json IS NOT NULL)),
  CHECK ((state = 'failed') = (failure_code IS NOT NULL)),
  CHECK ((state = 'pending') = (finished_at IS NULL))
) WITHOUT ROWID;
CREATE INDEX smart_tag_jobs_pending ON smart_tag_jobs (kind, format_version, requested_at, memory_id)
  WHERE state = 'pending';
`;
