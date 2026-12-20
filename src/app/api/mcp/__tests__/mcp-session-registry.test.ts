/**
 * Unit tests for the bounded /api/mcp session registry:
 * idle TTL eviction, LRU capacity eviction, and safe idempotent closing.
 *
 * @vitest-environment node
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  McpSessionRegistry,
  type McpSessionEntry,
} from "../mcp-session-registry";

function makeEntry(sessionId: string) {
  const transport = {
    close: vi.fn().mockResolvedValue(undefined),
    sessionId,
  } as unknown as WebStandardStreamableHTTPServerTransport;
  const server = {
    close: vi.fn().mockResolvedValue(undefined),
  };
  const entry: McpSessionEntry = {
    sessionId,
    workspaceId: "ws-1",
    transport,
    server,
    lastAccessedAt: 0,
    registered: false,
    closed: false,
  };
  return { entry, transport, server };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("McpSessionRegistry", () => {
  const registries: McpSessionRegistry[] = [];

  function createRegistry(options: ConstructorParameters<typeof McpSessionRegistry>[0]) {
    const registry = new McpSessionRegistry(options);
    registries.push(registry);
    return registry;
  }

  afterEach(async () => {
    await Promise.all(registries.splice(0).map((registry) => registry.dispose()));
  });

  it("closes sessions idle past their TTL and refreshes TTL on access", async () => {
    let now = 1_000;
    const registry = createRegistry({
      ttlMs: 1_000,
      maxSessions: 10,
      cleanupIntervalMs: 0,
      now: () => now,
    });

    const a = makeEntry("session-a");
    const b = makeEntry("session-b");
    registry.register(a.entry);

    now = 1_800;
    expect(registry.get("session-a")).toBe(a.entry); // touches lastAccessedAt -> 1800

    now = 2_000;
    registry.register(b.entry);

    now = 2_850; // a: 1050ms idle (expired), b: 850ms idle (alive)
    await registry.sweepExpired();

    expect(registry.hasSession("session-a")).toBe(false);
    expect(registry.hasSession("session-b")).toBe(true);
    expect(a.transport.close).toHaveBeenCalledTimes(1);
    expect(a.server.close).toHaveBeenCalledTimes(1);
    expect(b.transport.close).not.toHaveBeenCalled();
    expect(b.server.close).not.toHaveBeenCalled();

    expect(registry.get("session-a")).toBeUndefined();
  });

  it("evicts the least recently used session when capacity is exceeded", async () => {
    let now = 1_000;
    const registry = createRegistry({
      ttlMs: 60_000,
      maxSessions: 2,
      cleanupIntervalMs: 0,
      now: () => now,
    });

    const a = makeEntry("session-a");
    const b = makeEntry("session-b");
    const c = makeEntry("session-c");

    registry.register(a.entry);
    now = 2_000;
    registry.register(b.entry);
    now = 2_500;
    expect(registry.get("session-a")).toBe(a.entry); // a becomes more recent than b
    now = 3_000;
    registry.register(c.entry);
    await flushMicrotasks();

    expect(registry.size).toBe(2);
    expect(registry.hasSession("session-a")).toBe(true);
    expect(registry.hasSession("session-b")).toBe(false);
    expect(registry.hasSession("session-c")).toBe(true);
    expect(b.transport.close).toHaveBeenCalledTimes(1);
    expect(b.server.close).toHaveBeenCalledTimes(1);
    expect(a.transport.close).not.toHaveBeenCalled();
    expect(c.transport.close).not.toHaveBeenCalled();
  });

  it("safely closes both transport and server exactly once even when close throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const registry = createRegistry({
      ttlMs: 60_000,
      maxSessions: 10,
      cleanupIntervalMs: 0,
      now: () => 1_000,
    });

    const transportClose = vi.fn(() => {
      throw new Error("transport close failed");
    });
    const serverClose = vi.fn().mockRejectedValue(new Error("server close failed"));
    const entry: McpSessionEntry = {
      sessionId: "broken",
      workspaceId: "ws-1",
      transport: { close: transportClose, sessionId: "broken" } as unknown as WebStandardStreamableHTTPServerTransport,
      server: { close: serverClose },
      lastAccessedAt: 0,
      registered: false,
      closed: false,
    };

    await expect(registry.discard(entry, "test")).resolves.toBeUndefined();
    await expect(registry.discard(entry, "test-again")).resolves.toBeUndefined();

    expect(transportClose).toHaveBeenCalledTimes(1);
    expect(serverClose).toHaveBeenCalledTimes(1);
    expect(entry.closed).toBe(true);
    warn.mockRestore();
  });

  it("removes the session and closes resources when transport fires onclose", async () => {
    const registry = createRegistry({
      ttlMs: 60_000,
      maxSessions: 10,
      cleanupIntervalMs: 0,
      now: () => 1_000,
    });
    const { entry, transport, server } = makeEntry("closed-by-transport");
    transport.close = vi.fn(async () => {
      registry.handleTransportClosed(entry);
    }) as unknown as WebStandardStreamableHTTPServerTransport["close"];

    registry.register(entry);
    expect(registry.size).toBe(1);

    await transport.close();
    await flushMicrotasks();

    expect(registry.size).toBe(0);
    expect(entry.closed).toBe(true);
    expect(server.close).toHaveBeenCalledTimes(1);
  });
});