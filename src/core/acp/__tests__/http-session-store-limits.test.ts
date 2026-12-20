/**
 * Memory-bound tests for HttpSessionStore:
 * history byte cap, pending/assistant output bounds, hydrate limit,
 * lazy DB loading, LRU session cap (skip active), and full map cleanup.
 *
 * @vitest-environment node
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendSessionNotificationEvent: vi.fn().mockResolvedValue(undefined),
  hydrateSessionsFromDb: vi.fn().mockResolvedValue([]),
  loadSessionFromDb: vi.fn().mockResolvedValue(null),
}));

vi.mock("../session-db-persister", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session-db-persister")>()),
  appendSessionNotificationEvent: mocks.appendSessionNotificationEvent,
  hydrateSessionsFromDb: mocks.hydrateSessionsFromDb,
  loadSessionFromDb: mocks.loadSessionFromDb,
}));

import {
  HttpSessionStore,
  type SessionUpdateNotification,
} from "../http-session-store";

function serializedBytes(entries: SessionUpdateNotification[]): number {
  return entries.reduce(
    (sum, entry) => sum + Buffer.byteLength(JSON.stringify(entry), "utf8"),
    0,
  );
}

function makeNotification(sessionId: string, text: string): SessionUpdateNotification {
  return {
    sessionId,
    update: {
      sessionUpdate: "user_message",
      content: { type: "text", text },
    },
  };
}

describe("HttpSessionStore memory bounds", () => {
  beforeEach(() => {
    mocks.appendSessionNotificationEvent.mockClear();
    mocks.hydrateSessionsFromDb.mockReset();
    mocks.hydrateSessionsFromDb.mockResolvedValue([]);
    mocks.loadSessionFromDb.mockReset();
    mocks.loadSessionFromDb.mockResolvedValue(null);
  });

  it("trims oldest history messages when the per-session byte cap is exceeded", () => {
    const store = new HttpSessionStore({ maxHistoryBytes: 500 });
    const text = "x".repeat(80);
    for (let i = 0; i < 20; i++) {
      store.pushNotificationToHistory("s-byte", makeNotification("s-byte", `${i}:${text}`));
    }

    const history = store.getHistory("s-byte");
    expect(history.length).toBeGreaterThan(0);
    expect(history.length).toBeLessThan(20);
    expect(serializedBytes(history)).toBeLessThanOrEqual(500);
    expect(JSON.stringify(history[history.length - 1])).toContain("19:");
    expect(JSON.stringify(history[0])).not.toContain("0:");
    expect(store.getMemoryUsage().totalHistoryBytes).toBeLessThanOrEqual(500);
  });

  it("keeps the 500-entry history cap as a second bound", () => {
    const store = new HttpSessionStore({ maxHistoryBytes: 10 * 1024 * 1024 });
    for (let i = 0; i < 505; i++) {
      store.pushNotificationToHistory("s-count", makeNotification("s-count", `m${i}`));
    }

    const history = store.getHistory("s-count");
    expect(history.length).toBe(500);
    expect(JSON.stringify(history[0])).toContain("m5");
    expect(JSON.stringify(history[499])).toContain("m504");
  });

  it("bounds pending notifications by count and serialized bytes", () => {
    const store = new HttpSessionStore({ maxPendingBytes: 500 });
    store.upsertSession({
      sessionId: "s-pending",
      cwd: "/tmp",
      workspaceId: "ws-1",
      createdAt: new Date().toISOString(),
    });

    for (let i = 0; i < 10; i++) {
      store.pushNotification({
        sessionId: "s-pending",
        update: {
          sessionUpdate: "agent_message",
          content: { type: "text", text: `pending-${i}-${"y".repeat(120)}` },
        },
      });
    }

    const pending = (store as unknown as {
      pendingNotifications: Map<string, SessionUpdateNotification[]>;
    }).pendingNotifications.get("s-pending") ?? [];
    expect(pending.length).toBeGreaterThan(0);
    expect(pending.length).toBeLessThan(10);
    expect(serializedBytes(pending)).toBeLessThanOrEqual(500);
    expect(JSON.stringify(pending[pending.length - 1])).toContain("pending-9");
  });

  it("bounds captured assistant output", () => {
    const store = new HttpSessionStore({ maxAssistantOutputBytes: 64 });
    const internals = store as unknown as {
      captureAssistantOutput: (sessionId: string, content: string, isChunk: boolean) => void;
    };

    internals.captureAssistantOutput("s-out", "a".repeat(100), true);
    internals.captureAssistantOutput("s-out", "b".repeat(100), true);

    expect(store.getMemoryUsage().totalAssistantOutputBytes).toBeLessThanOrEqual(64);
    expect(store.getMemoryUsage().totalAssistantOutputBytes).toBeGreaterThan(0);
  });

  it("hydrates only the newest configured number of sessions", async () => {
    const base = Date.UTC(2026, 0, 1);
    mocks.hydrateSessionsFromDb.mockResolvedValue([
      { id: "old-1", cwd: "/tmp", workspaceId: "ws", createdAt: new Date(base + 1_000) },
      { id: "newest", cwd: "/tmp", workspaceId: "ws", createdAt: new Date(base + 5_000) },
      { id: "old-2", cwd: "/tmp", workspaceId: "ws", createdAt: new Date(base + 2_000) },
      { id: "second", cwd: "/tmp", workspaceId: "ws", createdAt: new Date(base + 4_000) },
      { id: "old-3", cwd: "/tmp", workspaceId: "ws", createdAt: new Date(base + 3_000) },
    ]);

    const store = new HttpSessionStore({ hydrateLimit: 2, maxSessions: 10 });
    await store.hydrateFromDb();

    expect(mocks.hydrateSessionsFromDb).toHaveBeenCalledWith({ limit: 2 });
    expect(store.listSessions().map((session) => session.sessionId)).toEqual(["newest", "second"]);
  });

  it("lazy-loads a session from the database on demand", async () => {
    mocks.loadSessionFromDb.mockResolvedValue({
      id: "lazy-1",
      cwd: "/tmp/lazy",
      workspaceId: "ws-1",
      provider: "dsh",
      model: "claude-opus-5-5",
      createdAt: new Date("2026-10-18T00:00:00.000Z"),
    });

    const store = new HttpSessionStore({ hydrateLimit: 1 });
    expect(store.getSession("lazy-1")).toBeUndefined();

    const loaded = await store.getSessionOrLoad("lazy-1");
    expect(mocks.loadSessionFromDb).toHaveBeenCalledWith("lazy-1");
    expect(loaded?.model).toBe("claude-opus-5-5");
    expect(store.getSession("lazy-1")?.cwd).toBe("/tmp/lazy");
  });

  it("evicts LRU sessions above the cap while skipping streaming / SSE-active ones", () => {
    let now = 1_000;
    const store = new HttpSessionStore({
      maxSessions: 2,
      now: () => now,
    });

    const add = (sessionId: string) => {
      store.upsertSession({
        sessionId,
        cwd: "/tmp",
        workspaceId: "ws-1",
        createdAt: new Date(now).toISOString(),
      });
      now += 1_000;
    };

    add("streaming");
    store.enterStreamingMode("streaming"); // active, must not be evicted
    add("idle-1");
    add("idle-2");

    expect(store.getSession("streaming")).toBeDefined();
    expect(store.getSession("idle-1")).toBeUndefined();
    expect(store.getSession("idle-2")).toBeDefined();
    expect(store.getMemoryUsage().sessionCount).toBe(2);

    // SSE-attached session is also protected from LRU eviction.
    let now2 = 10_000;
    const store2 = new HttpSessionStore({ maxSessions: 2, now: () => now2 });
    const upsert = (sessionId: string) => {
      store2.upsertSession({
        sessionId,
        cwd: "/tmp",
        workspaceId: "ws-1",
        createdAt: new Date(now2).toISOString(),
      });
      now2 += 1_000;
    };
    upsert("sse");
    store2.attachSse("sse", {
      enqueue: () => {},
      close: () => {},
      error: () => {},
      desiredSize: 1,
    } as unknown as ReadableStreamDefaultController<Uint8Array>);
    upsert("idle-a");
    upsert("idle-b");

    expect(store2.getSession("sse")).toBeDefined();
    expect(store2.getSession("idle-a")).toBeUndefined();
    expect(store2.getSession("idle-b")).toBeDefined();
  });

  it("sweeps stale sessions and clears every associated map", () => {
    let now = 1_000_000;
    const store = new HttpSessionStore({
      maxSessions: 10,
      now: () => now,
    });

    const sessionId = "stale-session";
    store.upsertSession({
      sessionId,
      cwd: "/tmp",
      workspaceId: "ws-1",
      createdAt: new Date(now).toISOString(),
    });
    store.pushNotificationToHistory(sessionId, makeNotification(sessionId, "hello"));
    store.pushNotification({
      sessionId,
      update: { sessionUpdate: "agent_message", content: { type: "text", text: "pending" } },
    });
    const interceptor = vi.fn();
    store.addNotificationInterceptor(sessionId, interceptor);
    store.subscribeToAgentEvents(sessionId, vi.fn());
    (store as unknown as {
      captureAssistantOutput: (id: string, content: string, isChunk: boolean) => void;
    }).captureAssistantOutput(sessionId, "partial", true);

    expect(store.getMemoryUsage()).toMatchObject({
      sessionCount: 1,
      totalHistoryMessages: 2,
      totalPendingNotifications: 1,
    });

    now += 2 * 60 * 60 * 1000; // > 1 hour stale threshold
    const removed = store.forceCleanup();

    expect(removed).toBe(1);
    expect(store.getSession(sessionId)).toBeUndefined();
    expect(store.getSessionActivity(sessionId)).toBeUndefined();
    expect(store.getHistory(sessionId)).toEqual([]);
    expect(store.getMemoryUsage()).toMatchObject({
      sessionCount: 0,
      activeSseCount: 0,
      streamingCount: 0,
      totalHistoryMessages: 0,
      totalHistoryBytes: 0,
      totalPendingNotifications: 0,
      totalAssistantOutputBytes: 0,
    });

    const internals = store as unknown as {
      sessions: Map<string, unknown>;
      lastAccessTime: Map<string, unknown>;
      messageHistory: Map<string, unknown>;
      messageHistoryBytes: Map<string, unknown>;
      pendingNotifications: Map<string, unknown>;
      sessionAssistantOutput: Map<string, unknown>;
      sessionActivities: Map<string, unknown>;
      agentEventBridges: Map<string, unknown>;
      notificationInterceptors: Map<string, unknown>;
      sseControllers: Map<string, unknown>;
    };
    expect(internals.sessions.size).toBe(0);
    expect(internals.lastAccessTime.size).toBe(0);
    expect(internals.messageHistory.size).toBe(0);
    expect(internals.messageHistoryBytes.size).toBe(0);
    expect(internals.pendingNotifications.size).toBe(0);
    expect(internals.sessionAssistantOutput.size).toBe(0);
    expect(internals.sessionActivities.size).toBe(0);
    expect(internals.agentEventBridges.size).toBe(0);
    expect(internals.notificationInterceptors.size).toBe(0);
    expect(internals.sseControllers.size).toBe(0);

    // A stale interceptor must not survive cleanup and fire on later traffic.
    store.pushNotification({
      sessionId,
      update: { sessionUpdate: "agent_message", content: { type: "text", text: "after" } },
    });
    expect(interceptor).not.toHaveBeenCalled();
  });
});