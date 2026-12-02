/**
 * Moves a stale route to the pane that reports its recorded harness session.
 *
 * The mapping must already be an exact session for that identity's terminal.
 * A session that two panes report moves nothing. The move does not stamp
 * `last_seen_at`. A route with no recorded session stays for the pane-id rule.
 */

import type { AgentSessionReference, PaneInfo } from "./herdr";
import type { Store } from "./store";

interface SessionPane {
  readonly pane: PaneInfo;
  readonly agent: string;
  readonly reference: AgentSessionReference;
}

/** Returns whether a route moved. A refused move leaves every route unchanged. */
export function recoverSessions(store: Store, panes: readonly PaneInfo[]): boolean {
  let moved = false;
  for (const candidate of uniqueSessionPanes(panes)) {
    if (store.findActiveAgentByTerminal(candidate.pane.terminalId) !== null) continue;
    const identity = store.staleIdentityForSession(candidate.agent, candidate.reference);
    switch (identity.kind) {
      case "none":
      case "ambiguous":
        continue;
      case "matched": {
        const route = {
          terminalId: candidate.pane.terminalId,
          paneId: candidate.pane.paneId,
          occupantAgent: candidate.agent,
        };
        if (store.moveStaleRouteToTerminal(identity.participant.id, route)) moved = true;
        continue;
      }
    }
  }
  return moved;
}

/** Panes whose reported session no other pane reports. */
function uniqueSessionPanes(panes: readonly PaneInfo[]): SessionPane[] {
  const byKey = new Map<string, SessionPane[]>();
  for (const pane of panes) {
    const session = pane.agentSession;
    switch (session.kind) {
      case "not-reported":
      case "unrecognised":
        continue;
      case "reported":
        break;
    }
    if (pane.agent === null || pane.agent !== session.agent) continue;
    const key = sessionKey(session.agent, session.reference);
    const group = byKey.get(key) ?? [];
    group.push({ pane, agent: session.agent, reference: session.reference });
    byKey.set(key, group);
  }
  return [...byKey.values()].flatMap((group) => (group.length === 1 ? group : []));
}

function sessionKey(agent: string, reference: AgentSessionReference): string {
  switch (reference.kind) {
    case "id":
      return JSON.stringify([agent, "id", reference.id]);
    case "path":
      return JSON.stringify([agent, "path", reference.path]);
  }
}
