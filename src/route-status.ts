/**
 * The caller's route as stored, including a stale route.
 *
 * This is a read. It does not bind a terminal, stamp `last_seen_at`, or
 * create an identity. A requested handle reports that identity. With no
 * handle, the active owner of the current terminal wins, then the one stale
 * identity for that pane and occupant.
 */

import type { Store } from "./store";
import type { Participant, Route, RouteState } from "./types";

export interface RouteStatusReport {
  handle: string | null;
  routeState: RouteState | "none";
  storedPaneId: string | null;
  storedTerminalId: string | null;
  currentPaneId: string | null;
  currentTerminalId: string | null;
  occupantAgent: string | null;
}

/** The route report for one local status read. */
export function routeStatusReport(
  store: Store,
  current: Route | null,
  requestedHandle: string | null,
): RouteStatusReport {
  const participant = participantForStatus(store, current, requestedHandle);
  const currentPaneId = current?.paneId ?? null;
  const currentTerminalId = current?.terminalId ?? null;
  if (participant === null || participant.deactivated) {
    return {
      handle: participant?.handle ?? requestedHandle,
      routeState: "none",
      storedPaneId: null,
      storedTerminalId: null,
      currentPaneId,
      currentTerminalId,
      occupantAgent: current?.occupantAgent ?? null,
    };
  }
  return {
    handle: participant.handle,
    routeState: participant.routeState,
    storedPaneId: participant.paneId,
    storedTerminalId: participant.terminalId,
    currentPaneId,
    currentTerminalId,
    occupantAgent: current?.occupantAgent ?? participant.occupantAgent,
  };
}

function participantForStatus(
  store: Store,
  current: Route | null,
  requestedHandle: string | null,
): Participant | null {
  if (requestedHandle !== null) return store.findByHandle(requestedHandle);
  if (current === null) return null;
  const active = store.findActiveAgentByTerminal(current.terminalId);
  if (active !== null) return active;
  if (current.occupantAgent === null) return null;
  const ended = store.endedIdentityForPane(current.paneId, current.occupantAgent);
  switch (ended.kind) {
    case "none":
      return null;
    case "ended":
      return store.findByHandle(ended.handle);
  }
}
