import { createHash } from "node:crypto";
import {
  type HerdrPort,
  type HerdrSubscription,
  type HerdrTab,
  type PaneInfo,
} from "./herdr";
import { occupantChanged } from "./notifier";
import { type EndedAgent, type ReconnectPane, planPaneReconnects } from "./reconnect";
import { recoverSessions } from "./route-recovery";
import type { Store } from "./store";
import type { EndedIdentity, HerdrPaneView, HerdrTopologySnapshot } from "./types";

export interface HerdrTopologyOptions {
  herdr: HerdrPort;
  store: Store;
  onChange: (snapshot: HerdrTopologySnapshot) => void;
  /** Runs after a refresh changes a participant route. */
  onRoutesChanged?: () => void;
}

const HERDR_SUBSCRIPTION_RETRY_MS = 5_000;

export function workspaceChannelName(id: string): string {
  const suffix = createHash("sha256").update(id).digest("hex").slice(0, 28);
  return `ws-${suffix}`;
}

function workspaceIdForPane(pane: PaneInfo): string | null {
  if (pane.workspaceId !== undefined) return pane.workspaceId;
  const separator = pane.paneId.indexOf(":");
  return separator <= 0 ? null : pane.paneId.slice(0, separator);
}

export class HerdrTopology {
  private readonly herdr: HerdrPort;
  private readonly store: Store;
  private readonly onChange: (snapshot: HerdrTopologySnapshot) => void;
  private readonly onRoutesChanged: (() => void) | null;
  private current: HerdrTopologySnapshot = { workspaces: [] };
  private currentPanes: readonly PaneInfo[] = [];
  private serialized = JSON.stringify(this.current);
  private inFlight: Promise<boolean> | null = null;
  private subscription: HerdrSubscription | null = null;
  private subscriptionStarting = false;
  private subscriptionRetry: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private lifecycleGeneration = 0;

  constructor(options: HerdrTopologyOptions) {
    this.herdr = options.herdr;
    this.store = options.store;
    this.onChange = options.onChange;
    this.onRoutesChanged = options.onRoutesChanged ?? null;
  }

  snapshot(): HerdrTopologySnapshot {
    return this.current;
  }

  /** The successful raw pane read used for server-side identity checks. */
  livePanes(): readonly PaneInfo[] {
    return this.currentPanes;
  }

  /** True while the Herdr socket is delivering lifecycle events. */
  isWatching(): boolean {
    return this.subscription !== null && !this.subscription.closed;
  }

  /** Starts the event-driven refresh path. The notifier remains a fallback. */
  start(): void {
    this.stopped = false;
    this.lifecycleGeneration += 1;
    void this.connectSubscription(this.lifecycleGeneration);
  }

  stop(): void {
    this.stopped = true;
    this.lifecycleGeneration += 1;
    if (this.subscriptionRetry !== null) {
      clearTimeout(this.subscriptionRetry);
      this.subscriptionRetry = null;
    }
    this.subscription?.close();
    this.subscription = null;
  }

  /** Refreshes the live view and reports whether both herdr reads succeeded. */
  async refresh(): Promise<boolean> {
    if (this.inFlight !== null) return this.inFlight;
    this.inFlight = this.refreshNow();
    try {
      return await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  private async connectSubscription(generation: number): Promise<void> {
    if (
      this.stopped ||
      generation !== this.lifecycleGeneration ||
      this.subscription !== null ||
      this.subscriptionStarting
    ) {
      return;
    }
    this.subscriptionStarting = true;
    const listedPanes = await this.herdr.paneList();
    const paneIds = listedPanes.isOk() ? listedPanes.value.map((pane) => pane.paneId) : [];
    const subscribed = await this.herdr.subscribe({
      paneIds,
      onEvent: (event) => {
        void this.handleTopologyEvent(event.type, generation);
      },
      onError: () => {
        if (generation !== this.lifecycleGeneration || this.stopped) return;
        this.subscription = null;
        this.scheduleSubscriptionRetry(generation);
      },
    });
    this.subscriptionStarting = false;
    if (this.stopped || generation !== this.lifecycleGeneration) {
      if (subscribed.isOk()) subscribed.value.close();
      if (!this.stopped && generation !== this.lifecycleGeneration) {
        void this.connectSubscription(this.lifecycleGeneration);
      }
      return;
    }
    if (subscribed.isErr()) {
      this.scheduleSubscriptionRetry(generation);
      return;
    }
    if (subscribed.value.closed) {
      this.scheduleSubscriptionRetry(generation);
      return;
    }
    this.subscription = subscribed.value;
    void this.refresh();
  }

  private async handleTopologyEvent(eventType: string, generation: number): Promise<void> {
    if (generation !== this.lifecycleGeneration || this.stopped) return;
    await this.refresh();
    switch (eventType) {
      case "pane.created":
      case "pane.closed":
      case "pane.moved":
      case "pane.exited":
        this.restartSubscription(generation);
        return;
      default:
        return;
    }
  }

  private restartSubscription(generation: number): void {
    if (generation !== this.lifecycleGeneration || this.stopped) return;
    this.lifecycleGeneration += 1;
    this.subscription?.close();
    this.subscription = null;
    void this.connectSubscription(this.lifecycleGeneration);
  }

  private scheduleSubscriptionRetry(generation: number): void {
    if (this.stopped || generation !== this.lifecycleGeneration || this.subscriptionRetry !== null) {
      return;
    }
    this.subscriptionRetry = setTimeout(() => {
      this.subscriptionRetry = null;
      void this.connectSubscription(generation);
    }, HERDR_SUBSCRIPTION_RETRY_MS);
  }

  private async refreshNow(): Promise<boolean> {
    const listed = await this.herdr.workspaceList();
    if (listed.isErr()) return false;

    const panes = await this.herdr.paneList();
    if (panes.isErr()) return false;

    const tabs = await this.herdr.tabList();
    if (tabs.isErr()) return false;

    this.currentPanes = [...panes.value];

    this.repairRoutes(panes.value);

    const viewForPane = (pane: PaneInfo): HerdrPaneView => {
      const routedParticipant = this.store.agentRouteForTerminal(pane.terminalId);
      const participant = routedParticipant?.routeState === "active" ? routedParticipant : null;
      const lifecycle = this.store.lifecycleAgentForTerminal(pane.terminalId);
      const paneWorkspaceId = workspaceIdForPane(pane);
      const role =
        lifecycle !== null &&
        paneWorkspaceId !== null &&
        lifecycle.workspaceId === paneWorkspaceId &&
        lifecycle.harness === pane.agent &&
        participant?.id === lifecycle.participantId
          ? lifecycle.role
          : null;
      return {
        paneId: pane.paneId,
        label: pane.label ?? null,
        title: pane.terminalTitle ?? null,
        agentKind: pane.agent,
        agentStatus: pane.agentStatus,
        focused: pane.focused,
        participant: participant?.handle ?? null,
        participantRouteState: participant?.routeState ?? null,
        role,
        previousIdentity: this.previousIdentity(pane, participant),
      };
    };

    const panesForWorkspace = (workspaceId: string): PaneInfo[] =>
      panes.value.filter((pane) => workspaceIdForPane(pane) === workspaceId);

    const tabsForWorkspace = (workspaceId: string, workspacePanes: PaneInfo[]): HerdrTab[] => {
      const listedTabs = tabs.value.filter((tab) => tab.workspaceId === workspaceId);
      const knownIds = new Set(listedTabs.map((tab) => tab.id));
      const paneTabs = workspacePanes
        .map((pane) => pane.tabId)
        .filter((tabId): tabId is string => tabId !== undefined && !knownIds.has(tabId));
      const derivedTabs = [...new Set(paneTabs)].map((id) => ({
        id,
        workspaceId,
        label: null,
      }));
      return [...listedTabs, ...derivedTabs];
    };

    const next: HerdrTopologySnapshot = {
      workspaces: listed.value.map((workspace) => ({
        id: workspace.id,
        label: workspace.label,
        panes: panesForWorkspace(workspace.id).map(viewForPane),
        tabs: tabsForWorkspace(workspace.id, panesForWorkspace(workspace.id)).map((tab) => ({
          id: tab.id,
          label: tab.label,
          panes: panesForWorkspace(workspace.id)
            .filter((pane) => pane.tabId === tab.id)
            .map(viewForPane),
        })),
      })),
    };
    const serialized = JSON.stringify(next);
    if (serialized === this.serialized) return true;

    this.current = next;
    this.serialized = serialized;
    this.onChange(next);
    return true;
  }

  /**
   * Restores ended routes from the live pane list, then tells subscribers.
   * Same-terminal healing runs before routes whose terminals are gone are
   * marked stale, so a live terminal is not ended and then adopted.
   * A recorded harness session is applied before the pane-id rule. The pane-id
   * rule then binds an identity that has no recorded session.
   */
  private repairRoutes(panes: readonly PaneInfo[]): void {
    const reconciled = this.reconcileStaleRoutes(panes);
    const ended = this.store.endRoutesWithoutTerminal(new Set(panes.map((pane) => pane.terminalId)));
    const moved = recoverSessions(this.store, panes);
    const adopted = this.reconnectEndedPanes(panes);
    if (reconciled || ended.length > 0 || moved || adopted) this.onRoutesChanged?.();
  }

  /**
   * Restores a unique stale identity when its terminal has a matching occupant.
   * Active owners and ambiguous stale identities prevent recovery. A pane move
   * updates the public pane ID. Memberships, cursors, and last seen stay unchanged.
   * Returns whether a route moved.
   */
  private reconcileStaleRoutes(panes: readonly PaneInfo[]): boolean {
    let changed = false;
    for (const route of this.store.staleRoutedParticipants()) {
      if (route.terminalId === null || route.paneId === null) continue;
      const pane = panes.find((candidate) => candidate.terminalId === route.terminalId);
      if (pane === undefined || occupantChanged(route.occupantAgent, pane.agent)) continue;
      const identity = this.store.identityForRoute({
        terminalId: route.terminalId, paneId: route.paneId, occupantAgent: pane.agent,
      });
      if (identity.kind !== "matched" || identity.participant.id !== route.id) continue;
      if (this.store.reactivateRoute(route.id, route.terminalId, pane.paneId)) changed = true;
    }
    return changed;
  }

  /**
   * Binds one ended identity to a live pane whose terminal is new.
   * The recorded pane id and occupant must match, and the recorded terminal
   * must no longer be live. A pane label is not evidence. Returns whether a
   * route moved.
   */
  private reconnectEndedPanes(panes: readonly PaneInfo[]): boolean {
    const ended: EndedAgent[] = [];
    for (const participant of this.store.staleRoutedParticipants()) {
      if (
        participant.kind !== "agent" ||
        participant.paneId === null ||
        participant.occupantAgent === null ||
        participant.terminalId === null
      ) continue;
      ended.push({
        id: participant.id,
        handle: participant.handle,
        paneId: participant.paneId,
        occupantAgent: participant.occupantAgent,
        terminalId: participant.terminalId,
      });
    }
    const claims: ReconnectPane[] = [];
    for (const pane of panes) {
      if (pane.agent === null || this.store.findActiveAgentByTerminal(pane.terminalId) !== null) continue;
      claims.push({
        paneId: pane.paneId,
        terminalId: pane.terminalId,
        agent: pane.agent,
      });
    }
    const liveTerminalIds = new Set(panes.map((pane) => pane.terminalId));
    let changed = false;
    for (const binding of planPaneReconnects(ended, claims, liveTerminalIds)) {
      if (this.store.adoptEndedPane(
        binding.participantId, binding.terminalId, binding.paneId, binding.occupantAgent,
      )) {
        changed = true;
      }
    }
    return changed;
  }

  /**
   * The ended identity a human can reconnect, when automatic bind did not run.
   * The pane label does not hide the identity that last used this pane id.
   */
  private previousIdentity(pane: PaneInfo, participant: { handle: string } | null): EndedIdentity {
    if (participant !== null || pane.agent === null) return { kind: "none" };
    return this.store.endedIdentityForPane(pane.paneId, pane.agent);
  }

}
