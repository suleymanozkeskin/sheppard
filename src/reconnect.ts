/**
 * Binds a live pane back to one ended agent identity.
 *
 * A restart can keep the pane and replace the terminal. The identity keeps
 * its channels, direct messages, and unread state. This plans the bind only.
 * It does not create an identity, write a token, or change membership.
 *
 * One stale identity binds when its recorded pane id is the live pane, the
 * occupant agent kind matches, and its recorded terminal is not in the live
 * set. Two matches bind neither. A pane label is not evidence.
 */

/** Reads at most this many stale rows for one pane. One more means the read stopped early. */
export const STALE_PANE_READ_LIMIT = 32;

export interface EndedAgent {
  id: number;
  handle: string;
  paneId: string;
  occupantAgent: string;
  terminalId: string;
}

export interface ReconnectPane {
  paneId: string;
  terminalId: string;
  agent: string;
}

export interface ReconnectBinding {
  participantId: number;
  terminalId: string;
  paneId: string;
  occupantAgent: string;
}

/** A pane listing that stopped at the read bound cannot prove a unique identity. */
export type EndedPaneListing =
  | { readonly kind: "listed"; readonly agents: readonly EndedAgent[] }
  | { readonly kind: "bounded" };

export type PaneProof =
  | { readonly kind: "adopt"; readonly agent: EndedAgent }
  | { readonly kind: "none" };

function endedForPane(
  ended: readonly EndedAgent[],
  pane: ReconnectPane,
  liveTerminalIds: ReadonlySet<string>,
): EndedAgent | null {
  const matches = ended.filter((agent) =>
    agent.paneId === pane.paneId &&
    agent.occupantAgent === pane.agent &&
    !liveTerminalIds.has(agent.terminalId),
  );
  const [only] = matches;
  if (matches.length !== 1 || only === undefined) return null;
  return only;
}

/**
 * One binding per identity.
 * `liveTerminalIds` is the terminal id of every pane in the same herdr read.
 * An identity whose recorded terminal is still in that set is not moved here.
 */
export function planPaneReconnects(
  ended: readonly EndedAgent[],
  panes: readonly ReconnectPane[],
  liveTerminalIds: ReadonlySet<string>,
): readonly ReconnectBinding[] {
  const drafts: ReconnectBinding[] = [];
  for (const pane of panes) {
    const match = endedForPane(ended, pane, liveTerminalIds);
    if (match === null) continue;
    drafts.push({
      participantId: match.id,
      terminalId: pane.terminalId,
      paneId: pane.paneId,
      occupantAgent: pane.agent,
    });
  }
  const counts = new Map<number, number>();
  for (const draft of drafts) counts.set(draft.participantId, (counts.get(draft.participantId) ?? 0) + 1);
  return drafts.filter((draft) => counts.get(draft.participantId) === 1);
}

/**
 * The named identity may take this pane when it is the one ended identity for
 * the pane id and occupant, the recorded terminal is not live, and the current
 * terminal is live. Any other handle, or two matches, adopts nothing.
 */
export function proofForHandle(
  ended: readonly EndedAgent[],
  pane: ReconnectPane,
  handle: string,
  liveTerminalIds: ReadonlySet<string>,
): PaneProof {
  if (!liveTerminalIds.has(pane.terminalId)) return { kind: "none" };
  const match = endedForPane(ended, pane, liveTerminalIds);
  if (match === null || match.handle !== handle) return { kind: "none" };
  return { kind: "adopt", agent: match };
}
