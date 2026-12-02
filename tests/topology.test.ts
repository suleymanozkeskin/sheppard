import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeHerdr, herdrCallFailed } from "../src/herdr";
import { openDatabase } from "../src/db";
import { Store } from "../src/store";
import { HerdrTopology } from "../src/topology";

function fixture() {
  const db = openDatabase(":memory:").unwrap();
  const herdr = new FakeHerdr();
  herdr.workspaces = [{ id: "w1", label: "Backend" }];
  const store = new Store(db);
  return { db, herdr, store };
}

describe("read-only topology discovery", () => {
  test("keeps an occupied external pane visible without provisioning access", async () => {
    const { db, herdr, store } = fixture();
    const scratch = mkdtempSync(join(tmpdir(), "msgr-topology-readonly-"));
    const previousTokenDirectory = process.env.MSGR_TOKEN_DIR;
    process.env.MSGR_TOKEN_DIR = scratch;
    try {
      herdr.withPane({
        paneId: "w1:p1",
        terminalId: "term-external",
        workspaceId: "w1",
        label: "external-agent",
        agent: "claude",
        agentStatus: "idle",
      });
      const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

      expect(await topology.refresh()).toBe(true);

      const pane = topology.snapshot().workspaces[0]?.panes[0];
      expect(pane).toMatchObject({
        paneId: "w1:p1",
        agentKind: "claude",
        participant: null,
        participantRouteState: null,
      });
      expect(store.listParticipants()).toEqual([]);
      expect(store.listChannels("workspace")).toEqual([]);
      const memberships = db
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM memberships")
        .get();
      expect(memberships?.count).toBe(0);
      const enrollments = db
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM auto_enrollments")
        .get();
      expect(enrollments?.count).toBe(0);
      expect(herdr.prompts).toHaveLength(0);
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      if (previousTokenDirectory === undefined) {
        delete process.env.MSGR_TOKEN_DIR;
      } else {
        process.env.MSGR_TOKEN_DIR = previousTokenDirectory;
      }
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("refreshes from a Herdr lifecycle event without waiting for a tick", async () => {
    const { herdr, store } = fixture();
    const snapshots: string[] = [];
    const topology = new HerdrTopology({
      herdr,
      store,
      onChange: (snapshot) => snapshots.push(JSON.stringify(snapshot)),
    });

    topology.start();
    await Bun.sleep(10);
    expect(herdr.subscribeCalls).toBe(1);
    expect(topology.isWatching()).toBe(true);

    herdr.emitEvent("workspace.created");
    await Bun.sleep(10);

    expect(topology.snapshot().workspaces.map((workspace) => workspace.id)).toEqual(["w1"]);
    expect(snapshots.length).toBeGreaterThan(0);
    topology.stop();
    expect(topology.isWatching()).toBe(false);
  });
});

function staleRouted(store: Store, handle: string): number {
  const created = store.createAgent(handle).unwrap();
  store.bindRoute(created.participant.id, {
    terminalId: `term-${handle}`,
    paneId: "w1:p1",
    occupantAgent: "claude",
  });
  store.markRouteStale(created.participant.id);
  return created.participant.id;
}

describe("stale route reconciliation", () => {
  test("does not choose between two stale identities on the same terminal", async () => {
    const { herdr, store } = fixture();
    const first = staleRouted(store, "first");
    const second = store.createAgent("second").unwrap().participant;
    store.bindRoute(second.id, { terminalId: "term-first", paneId: "w1:p1", occupantAgent: "claude" });
    store.markRouteStale(second.id);
    herdr.withPane({ paneId: "w1:p7", terminalId: "term-first", workspaceId: "w1", agent: "claude" });
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    expect(await topology.refresh()).toBe(true);

    expect(store.findById(first)?.routeState).toBe("stale");
    expect(store.findById(second.id)?.routeState).toBe("stale");
    expect(store.findActiveAgentByTerminal("term-first")).toBeNull();
  });

  test("reactivates a stale route whose pane is live, without the participant acting", async () => {
    const { herdr, store } = fixture();
    staleRouted(store, "scout");
    herdr.withPane({
      paneId: "w1:p7",
      terminalId: "term-scout",
      workspaceId: "w1",
      agent: "claude",
      agentStatus: "working",
    });
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    expect(store.findByHandle("scout")?.routeState).toBe("stale");
    expect(store.findByHandle("scout")?.paneId).toBe("w1:p1");
    await topology.refresh();

    expect(store.findByHandle("scout")?.routeState).toBe("active");
    expect(store.findByHandle("scout")?.paneId).toBe("w1:p7");
    expect(store.staleRoutedParticipants()).toHaveLength(0);
  });

  test("leaves a stale route stale when no pane carries its terminal", async () => {
    const { herdr, store } = fixture();
    staleRouted(store, "ranger");
    herdr.withPane({
      paneId: "w1:p8",
      terminalId: "term-someone-else",
      workspaceId: "w1",
      agent: "claude",
      agentStatus: "working",
    });
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    await topology.refresh();

    expect(store.findByHandle("ranger")?.routeState).toBe("stale");
    expect(store.staleRoutedParticipants()).toHaveLength(1);
  });

  test("leaves a stale route stale when its pane carries a different occupant", async () => {
    const { herdr, store } = fixture();
    staleRouted(store, "surveyor");
    herdr.withPane({
      paneId: "w1:p3",
      terminalId: "term-surveyor",
      workspaceId: "w1",
      agent: "codex",
      agentStatus: "working",
    });
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    await topology.refresh();

    expect(store.findByHandle("surveyor")?.routeState).toBe("stale");
    expect(store.staleRoutedParticipants()).toHaveLength(1);
  });

  test("refuses to take a terminal another active route already holds", async () => {
    const { herdr, store } = fixture();
    staleRouted(store, "first");
    const holder = store.createAgent("second").unwrap();
    store.bindRoute(holder.participant.id, {
      terminalId: "term-first",
      paneId: "w1:p9",
      occupantAgent: "claude",
    });
    herdr.withPane({
      paneId: "w1:p9",
      terminalId: "term-first",
      workspaceId: "w1",
      agent: "claude",
      agentStatus: "working",
    });
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    await topology.refresh();

    expect(store.findByHandle("first")?.routeState).toBe("stale");
    expect(store.findByHandle("second")?.routeState).toBe("active");
    expect(store.staleRoutedParticipants()).toHaveLength(1);
  });

  test("reactivating never stamps last seen, which is proof that no prompt was read", async () => {
    const { herdr, store } = fixture();
    staleRouted(store, "quiet");
    herdr.withPane({
      paneId: "w1:p4",
      terminalId: "term-quiet",
      workspaceId: "w1",
      agent: "claude",
      agentStatus: "working",
    });
    const before = store.findByHandle("quiet")?.lastSeenAt ?? null;
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    await topology.refresh();

    expect(store.findByHandle("quiet")?.routeState).toBe("active");
    expect(store.findByHandle("quiet")?.lastSeenAt ?? null).toBe(before);
    expect(herdr.prompts).toHaveLength(0);
  });

  test("binds one ended identity when its pane is live and the terminal is new", async () => {
    const { herdr, store } = fixture();
    staleRouted(store, "scout");
    const before = store.findByHandle("scout")?.lastSeenAt ?? null;
    herdr.withPane({
      paneId: "w1:p1",
      terminalId: "term-new",
      workspaceId: "w1",
      agent: "claude",
      agentStatus: "working",
    });
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    await topology.refresh();

    expect(store.findByHandle("scout")).toMatchObject({
      routeState: "active",
      terminalId: "term-new",
      paneId: "w1:p1",
    });
    expect(store.findByHandle("scout")?.lastSeenAt ?? null).toBe(before);
    expect(topology.snapshot().workspaces[0]?.panes[0]).toMatchObject({
      participant: "scout",
      previousIdentity: { kind: "none" },
    });
    expect(herdr.prompts).toHaveLength(0);
  });

  test("binds the pane-id identity when the pane label names a different handle", async () => {
    const { herdr, store } = fixture();
    staleRouted(store, "horsies-lead");
    const lead = store.createAgent("lead").unwrap().participant;
    store.bindRoute(lead.id, { terminalId: "term-lead", paneId: "w9:p1", occupantAgent: "claude" });
    store.markRouteStale(lead.id);
    herdr.withPane({
      paneId: "w1:p1",
      terminalId: "term-new",
      workspaceId: "w1",
      label: "lead",
      agent: "claude",
      agentStatus: "working",
    });
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    await topology.refresh();

    expect(store.findByHandle("horsies-lead")).toMatchObject({
      routeState: "active",
      terminalId: "term-new",
      paneId: "w1:p1",
    });
    expect(store.findByHandle("lead")?.routeState).toBe("stale");
    expect(topology.snapshot().workspaces[0]?.panes[0]?.participant).toBe("horsies-lead");
  });

  test("binds the pane-id identity when the label is not a handle", async () => {
    const { herdr, store } = fixture();
    staleRouted(store, "horsies-lead");
    herdr.withPane({
      paneId: "w1:p1",
      terminalId: "term-new",
      workspaceId: "w1",
      label: "contracts-lead",
      agent: "claude",
      agentStatus: "working",
    });
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    await topology.refresh();

    expect(store.findByHandle("horsies-lead")).toMatchObject({
      routeState: "active",
      terminalId: "term-new",
      paneId: "w1:p1",
    });
    expect(topology.snapshot().workspaces[0]?.panes[0]).toMatchObject({
      participant: "horsies-lead",
      previousIdentity: { kind: "none" },
    });
  });

  test("moves a stale identity to the pane that reports its recorded session", async () => {
    const { herdr, store } = fixture();
    const id = staleRouted(store, "horsies-lead");
    const before = store.lastSeenAt(id);
    store.saveSessionMapping({
      terminal_id: "term-horsies-lead",
      harness: "claude",
      session_id: "sess-1",
      session_path: "/tmp/sess-1.jsonl",
      confidence: "exact",
      cwd: "/work",
    });
    herdr.withPane({
      paneId: "w9:p2",
      terminalId: "term-new",
      workspaceId: "w1",
      agent: "claude",
      agentStatus: "working",
      agentSession: { kind: "reported", agent: "claude", reference: { kind: "id", id: "sess-1" } },
    });
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    await topology.refresh();

    expect(store.findByHandle("horsies-lead")).toMatchObject({
      routeState: "active",
      terminalId: "term-new",
      paneId: "w9:p2",
    });
    expect(store.findSessionMapping("term-new")).toMatchObject({ session_id: "sess-1", confidence: "exact" });
    expect(store.lastSeenAt(id)).toBe(before);
    expect(herdr.prompts).toHaveLength(0);
  });

  test("reconciles nothing when the pane list fails, so an outage clears no marks", async () => {
    const { herdr, store } = fixture();
    staleRouted(store, "offline");
    herdr.withPane({
      paneId: "w1:p5",
      terminalId: "term-offline",
      workspaceId: "w1",
      agent: "claude",
      agentStatus: "working",
    });
    herdr.listFailure = herdrCallFailed("herdr is unreachable", "pane list");
    const topology = new HerdrTopology({ herdr, store, onChange: () => undefined });

    await topology.refresh();

    expect(store.findByHandle("offline")?.routeState).toBe("stale");
    expect(store.staleRoutedParticipants()).toHaveLength(1);
  });
});
