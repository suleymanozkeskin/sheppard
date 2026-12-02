import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db";
import { decodeAgentSession, paneReportedSession, type PaneInfo } from "../src/herdr";
import { recordReportedSession } from "../src/recorded-session";
import { recoverSessions } from "../src/route-recovery";
import { Store } from "../src/store";

function store(): Store {
  return new Store(openDatabase(":memory:").unwrap());
}

function staleAgent(db: Store, handle: string, terminalId: string): number {
  const participant = db.createAgent(handle).unwrap().participant;
  db.bindRoute(participant.id, { terminalId, paneId: "w1:p1", occupantAgent: "claude" });
  db.markRouteStale(participant.id);
  return participant.id;
}

const exact = {
  harness: "claude",
  session_id: "sess-1",
  session_path: "/tmp/sess-1.jsonl",
  confidence: "exact" as const,
  cwd: "/work",
};

function pane(overrides: Partial<PaneInfo> & Pick<PaneInfo, "paneId" | "terminalId">): PaneInfo {
  return {
    agent: "claude",
    agentStatus: "idle",
    agentSession: { kind: "not-reported" },
    focused: false,
    ...overrides,
  };
}

describe("decodeAgentSession", () => {
  test("reads an id reference", () => {
    expect(decodeAgentSession({ agent: "claude", kind: "id", value: "sess-1" })).toEqual({
      kind: "reported",
      agent: "claude",
      reference: { kind: "id", id: "sess-1" },
    });
  });

  test("reads a path reference", () => {
    expect(decodeAgentSession({ agent: "codex", kind: "path", value: "/tmp/session.jsonl" })).toEqual({
      kind: "reported",
      agent: "codex",
      reference: { kind: "path", path: "/tmp/session.jsonl" },
    });
  });

  test("treats a missing field as not reported", () => {
    expect(decodeAgentSession(undefined)).toEqual({ kind: "not-reported" });
    expect(decodeAgentSession(null)).toEqual({ kind: "not-reported" });
  });

  test("treats an unknown shape as unrecognised", () => {
    expect(decodeAgentSession({ agent: "claude", kind: "other", value: "sess-1" })).toEqual({
      kind: "unrecognised",
    });
  });
});

describe("staleIdentityForSession", () => {
  test("matches one exact session id", () => {
    const db = store();
    staleAgent(db, "horsies-lead", "term-old");
    db.saveSessionMapping({ terminal_id: "term-old", ...exact });

    const found = db.staleIdentityForSession("claude", { kind: "id", id: "sess-1" });

    expect(found.kind).toBe("matched");
    if (found.kind === "matched") expect(found.participant.handle).toBe("horsies-lead");
  });

  test("matches one exact session path", () => {
    const db = store();
    staleAgent(db, "horsies-lead", "term-old");
    db.saveSessionMapping({ terminal_id: "term-old", ...exact });

    const found = db.staleIdentityForSession("claude", { kind: "path", path: "/tmp/sess-1.jsonl" });

    expect(found.kind).toBe("matched");
  });

  test("ignores an inferred mapping", () => {
    const db = store();
    staleAgent(db, "horsies-lead", "term-old");
    db.saveSessionMapping({ terminal_id: "term-old", ...exact, confidence: "inferred" });

    expect(db.staleIdentityForSession("claude", { kind: "id", id: "sess-1" }).kind).toBe("none");
  });

  test("returns none when the harness differs", () => {
    const db = store();
    staleAgent(db, "horsies-lead", "term-old");
    db.saveSessionMapping({ terminal_id: "term-old", ...exact });

    expect(db.staleIdentityForSession("agy", { kind: "id", id: "sess-1" }).kind).toBe("none");
  });

  test("returns ambiguous when two identities recorded the session", () => {
    const db = store();
    staleAgent(db, "first", "term-a");
    staleAgent(db, "second", "term-b");
    db.saveSessionMapping({ terminal_id: "term-a", ...exact });
    db.saveSessionMapping({ terminal_id: "term-b", ...exact });

    expect(db.staleIdentityForSession("claude", { kind: "id", id: "sess-1" }).kind).toBe("ambiguous");
  });
});

describe("moveStaleRouteToTerminal", () => {
  test("moves the route and the mapping without stamping last seen", () => {
    const db = store();
    const id = staleAgent(db, "horsies-lead", "term-old");
    const before = db.lastSeenAt(id);
    db.saveSessionMapping({ terminal_id: "term-old", ...exact });

    expect(db.moveStaleRouteToTerminal(id, {
      terminalId: "term-new",
      paneId: "w9:p2",
      occupantAgent: "claude",
    })).toBe(true);

    expect(db.findByHandle("horsies-lead")).toMatchObject({
      routeState: "active",
      terminalId: "term-new",
      paneId: "w9:p2",
    });
    expect(db.findSessionMapping("term-new")).toMatchObject({ session_id: "sess-1" });
    expect(db.lastSeenAt(id)).toBe(before);
  });

  test("refuses when an active identity holds the terminal", () => {
    const db = store();
    const id = staleAgent(db, "horsies-lead", "term-old");
    const holder = db.createAgent("holder").unwrap().participant;
    db.bindRoute(holder.id, { terminalId: "term-new", paneId: "w9:p1", occupantAgent: "claude" });
    db.saveSessionMapping({ terminal_id: "term-old", ...exact });

    expect(db.moveStaleRouteToTerminal(id, {
      terminalId: "term-new",
      paneId: "w9:p2",
      occupantAgent: "claude",
    })).toBe(false);
    expect(db.findByHandle("horsies-lead")?.routeState).toBe("stale");
    expect(db.findSessionMapping("term-new")).toBeNull();
  });

  test("refuses when the route is already active", () => {
    const db = store();
    const participant = db.createAgent("horsies-lead").unwrap().participant;
    db.bindRoute(participant.id, { terminalId: "term-old", paneId: "w1:p1", occupantAgent: "claude" });

    expect(db.moveStaleRouteToTerminal(participant.id, {
      terminalId: "term-new",
      paneId: "w9:p2",
      occupantAgent: "claude",
    })).toBe(false);
    expect(db.findByHandle("horsies-lead")?.terminalId).toBe("term-old");
  });
});

describe("recoverSessions", () => {
  test("moves nothing when two panes report the same session", () => {
    const db = store();
    staleAgent(db, "horsies-lead", "term-old");
    db.saveSessionMapping({ terminal_id: "term-old", ...exact });
    const reported = {
      kind: "reported" as const,
      agent: "claude",
      reference: { kind: "id" as const, id: "sess-1" },
    };

    expect(recoverSessions(db, [
      pane({ paneId: "w1:p2", terminalId: "term-a", agentSession: reported }),
      pane({ paneId: "w1:p3", terminalId: "term-b", agentSession: reported }),
    ])).toBe(false);
    expect(db.findByHandle("horsies-lead")?.routeState).toBe("stale");
  });
});

describe("recordReportedSession", () => {
  test("stores an id and keeps a path already recorded for that harness", () => {
    const db = store();
    db.saveSessionMapping({
      terminal_id: "term-new",
      harness: "claude",
      session_id: "old",
      session_path: "/tmp/kept.jsonl",
      confidence: "inferred",
      cwd: "/old",
    });

    recordReportedSession(db, pane({
      paneId: "w2T:pG",
      terminalId: "term-new",
      cwd: "/work",
      agentSession: { kind: "reported", agent: "claude", reference: { kind: "id", id: "sess-1" } },
    }));

    expect(db.findSessionMapping("term-new")).toMatchObject({
      session_id: "sess-1",
      session_path: "/tmp/kept.jsonl",
      confidence: "exact",
      cwd: "/work",
    });
  });

  test("stores nothing when the pane reports no session", () => {
    const db = store();
    recordReportedSession(db, pane({ paneId: "w2T:p17", terminalId: "term-agy", agent: "agy" }));
    expect(db.findSessionMapping("term-agy")).toBeNull();
  });

  test("ignores a session reported for a different agent kind", () => {
    const db = store();
    const listed = pane({
      paneId: "w2T:pG",
      terminalId: "term-new",
      agent: "codex",
      agentSession: { kind: "reported", agent: "claude", reference: { kind: "id", id: "sess-1" } },
    });

    expect(paneReportedSession(listed)).toEqual({ kind: "not-reported" });
    recordReportedSession(db, listed);
    expect(db.findSessionMapping("term-new")).toBeNull();
  });
});
