/**
 * Writes the harness session herdr reported for a pane onto that pane's terminal.
 *
 * An id fills `session_id`. A path fills `session_path`. The other column keeps
 * a stored value for the same harness, because herdr names only one side.
 * The table requires both columns, so a side nobody has named is an empty string.
 * This does not change the participant route or `last_seen_at`.
 */

import type { AgentSessionReference, PaneInfo } from "./herdr";
import { paneReportedSession } from "./herdr";
import type { SessionMappingRow, Store } from "./store";

type MappingDraft = Omit<SessionMappingRow, "resolved_at">;

/** Stores an exact mapping when the pane's own agent reported a session. */
export function recordReportedSession(store: Store, pane: PaneInfo): void {
  if (pane.agent === null) return;
  const reported = paneReportedSession(pane);
  switch (reported.kind) {
    case "not-reported":
      return;
    case "reported":
      store.saveSessionMapping(mappingForReport(
        pane.terminalId,
        pane.agent,
        pane.cwd ?? null,
        reported.reference,
        store.findSessionMapping(pane.terminalId),
      ));
      return;
  }
}

function mappingForReport(
  terminalId: string,
  harness: string,
  cwd: string | null,
  reference: AgentSessionReference,
  existing: SessionMappingRow | null,
): MappingDraft {
  const sameHarness = existing !== null && existing.harness === harness;
  const reportedId = reference.kind === "id" ? reference.id : "";
  const reportedPath = reference.kind === "path" ? reference.path : "";
  return {
    terminal_id: terminalId,
    harness,
    session_id: namedColumn(reportedId, sameHarness ? existing?.session_id : undefined),
    session_path: namedColumn(reportedPath, sameHarness ? existing?.session_path : undefined),
    confidence: "exact",
    cwd: cwd ?? (sameHarness ? existing?.cwd ?? null : null),
  };
}

/** The reported value wins. A blank report keeps the stored column when the harness matches. */
function namedColumn(reported: string, stored: string | undefined): string {
  if (reported.length > 0) return reported;
  if (stored !== undefined && stored.length > 0) return stored;
  return "";
}
