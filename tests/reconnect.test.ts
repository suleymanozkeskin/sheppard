import { describe, expect, test } from "bun:test";
import { type EndedAgent, type ReconnectPane, planPaneReconnects, proofForHandle } from "../src/reconnect";

const ended = (
  handle: string,
  paneId: string,
  occupantAgent = "claude",
  id = handle.length,
  terminalId = `term-${handle}`,
): EndedAgent => ({
  id,
  handle,
  paneId,
  occupantAgent,
  terminalId,
});

const pane = (paneId: string, agent = "claude", terminalId = `term-${paneId}`): ReconnectPane => ({
  paneId,
  terminalId,
  agent,
});

const live = (...terminalIds: string[]): ReadonlySet<string> => new Set(terminalIds);

describe("planPaneReconnects", () => {
  test("binds the one stale identity whose pane id and occupant match", () => {
    const bindings = planPaneReconnects(
      [ended("horsies-lead", "w2T:pG", "claude", 1, "term-old")],
      [pane("w2T:pG", "claude", "term-new")],
      live("term-new"),
    );
    expect(bindings).toEqual([
      { participantId: 1, terminalId: "term-new", paneId: "w2T:pG", occupantAgent: "claude" },
    ]);
  });

  test("binds that identity when the pane label would name a different handle", () => {
    const bindings = planPaneReconnects(
      [ended("horsies-lead", "w2T:pG", "claude", 1, "term-old"), ended("lead", "w9:p1", "claude", 2, "term-lead")],
      [pane("w2T:pG", "claude", "term-new")],
      live("term-new"),
    );
    expect(bindings).toEqual([
      { participantId: 1, terminalId: "term-new", paneId: "w2T:pG", occupantAgent: "claude" },
    ]);
  });

  test("binds neither identity when two stale identities share the pane", () => {
    expect(planPaneReconnects(
      [ended("first", "w1:p1", "claude", 1), ended("second", "w1:p1", "claude", 2)],
      [pane("w1:p1", "claude", "term-new")],
      live("term-new"),
    )).toEqual([]);
  });

  test("binds nothing when the occupant agent kind differs", () => {
    expect(planPaneReconnects(
      [ended("agy", "w2T:p17", "agy", 1, "term-old")],
      [pane("w2T:p17", "claude", "term-new")],
      live("term-new"),
    )).toEqual([]);
  });

  test("binds nothing when the recorded terminal is still live", () => {
    expect(planPaneReconnects(
      [ended("horsies-lead", "w2T:pG", "claude", 1, "term-old")],
      [pane("w2T:pG", "claude", "term-new")],
      live("term-old", "term-new"),
    )).toEqual([]);
  });

  test("binds nothing when no identity recorded this pane id", () => {
    expect(planPaneReconnects(
      [ended("ranger", "w1:p1")],
      [pane("w1:p8", "claude", "term-someone-else")],
      live("term-someone-else"),
    )).toEqual([]);
  });

  test("binds neither pane when one identity is the only match for two panes", () => {
    const agent = ended("horsies-lead", "w2T:pG", "claude", 1, "term-old");
    expect(planPaneReconnects(
      [agent],
      [pane("w2T:pG", "claude", "term-a"), pane("w2T:pG", "claude", "term-b")],
      live("term-a", "term-b"),
    )).toEqual([]);
  });
});

describe("proofForHandle", () => {
  const agents = [ended("horsies-lead", "w2T:pG", "claude", 1, "term-old")];
  const current = pane("w2T:pG", "claude", "term-new");

  test("adopts the named handle when the pane-id rule holds", () => {
    expect(proofForHandle(agents, current, "horsies-lead", live("term-new"))).toEqual({
      kind: "adopt",
      agent: agents[0],
    });
  });

  test("adopts nothing for a different handle", () => {
    expect(proofForHandle(agents, current, "lead", live("term-new"))).toEqual({ kind: "none" });
  });

  test("adopts nothing when the current terminal is not in the live set", () => {
    expect(proofForHandle(agents, current, "horsies-lead", live("term-old"))).toEqual({ kind: "none" });
  });
});
