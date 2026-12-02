import { describe, expect, test } from "bun:test";
import { openDatabase } from "../src/db";
import { authenticate } from "../src/http";
import { Store } from "../src/store";

const SOCKET = "/tmp/msgr-proof.sock";

function staleLead() {
  const store = new Store(openDatabase(":memory:").unwrap());
  const participant = store.createAgent("horsies-lead").unwrap().participant;
  store.bindRoute(participant.id, {
    terminalId: "term-old",
    paneId: "w2T:pG",
    occupantAgent: "claude",
  });
  store.markRouteStale(participant.id);
  return { store, participant };
}

function request(headers: Record<string, string>): Request {
  return new Request("http://127.0.0.1/api/inbox", { headers });
}

function prove(
  store: Store,
  headers: Record<string, string>,
  live: readonly string[],
) {
  return authenticate(
    request({
      "x-msgr-terminal-id": "term-new",
      "x-msgr-pane-id": "w2T:pG",
      "x-msgr-occupant": "claude",
      "x-msgr-herdr-socket-path": SOCKET,
      ...headers,
    }),
    store,
    SOCKET,
    true,
    { kind: "local" },
    new Set(live),
  );
}

describe("pane proof", () => {
  test("adopts the named handle and does not stamp last seen", () => {
    const { store, participant } = staleLead();
    const before = store.lastSeenAt(participant.id);

    const result = prove(store, { "x-msgr-handle": "horsies-lead" }, ["term-new"]);

    expect(result.isOk()).toBe(true);
    expect(store.findByHandle("horsies-lead")).toMatchObject({
      routeState: "active",
      terminalId: "term-new",
      paneId: "w2T:pG",
    });
    expect(store.lastSeenAt(participant.id)).toBe(before);
  });

  test("refuses a different handle", () => {
    const { store } = staleLead();

    const result = prove(store, { "x-msgr-handle": "lead" }, ["term-new"]);

    expect(result.isErr()).toBe(true);
    expect(store.findByHandle("horsies-lead")?.routeState).toBe("stale");
  });

  test("refuses when the handle header is absent", () => {
    const { store } = staleLead();

    const result = prove(store, {}, ["term-new"]);

    expect(result.isErr()).toBe(true);
    expect(store.findByHandle("horsies-lead")?.routeState).toBe("stale");
  });

  test("refuses when two stale identities share the pane", () => {
    const { store } = staleLead();
    const other = store.createAgent("other-lead").unwrap().participant;
    store.bindRoute(other.id, { terminalId: "term-other", paneId: "w2T:pG", occupantAgent: "claude" });
    store.markRouteStale(other.id);

    const result = prove(store, { "x-msgr-handle": "horsies-lead" }, ["term-new"]);

    expect(result.isErr()).toBe(true);
    expect(store.findByHandle("horsies-lead")?.routeState).toBe("stale");
    expect(store.findByHandle("other-lead")?.routeState).toBe("stale");
  });

  test("refuses when the occupant agent kind differs", () => {
    const { store } = staleLead();

    const result = authenticate(
      request({
        "x-msgr-terminal-id": "term-new",
        "x-msgr-pane-id": "w2T:pG",
        "x-msgr-occupant": "codex",
        "x-msgr-herdr-socket-path": SOCKET,
        "x-msgr-handle": "horsies-lead",
      }),
      store,
      SOCKET,
      true,
      { kind: "local" },
      new Set(["term-new"]),
    );

    expect(result.isErr()).toBe(true);
    expect(store.findByHandle("horsies-lead")?.routeState).toBe("stale");
  });

  test("refuses when the recorded terminal is still live", () => {
    const { store } = staleLead();

    const result = prove(store, { "x-msgr-handle": "horsies-lead" }, ["term-old", "term-new"]);

    expect(result.isErr()).toBe(true);
    expect(store.findByHandle("horsies-lead")?.routeState).toBe("stale");
  });

  test("refuses when the current terminal is not in the live set", () => {
    const { store } = staleLead();

    const result = prove(store, { "x-msgr-handle": "horsies-lead" }, []);

    expect(result.isErr()).toBe(true);
    expect(store.findByHandle("horsies-lead")?.terminalId).toBe("term-old");
  });

  test("refuses when an active identity already holds the terminal", () => {
    const { store } = staleLead();
    const holder = store.createAgent("holder").unwrap().participant;
    store.bindRoute(holder.id, { terminalId: "term-new", paneId: "w9:p1", occupantAgent: "claude" });

    const result = prove(store, { "x-msgr-handle": "horsies-lead" }, ["term-new"]);

    expect(result.isErr()).toBe(true);
    expect(store.findByHandle("horsies-lead")?.routeState).toBe("stale");
    expect(store.findByHandle("holder")?.routeState).toBe("active");
  });
});
