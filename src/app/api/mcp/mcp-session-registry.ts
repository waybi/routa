/**
 * In-memory registry for Streamable HTTP MCP sessions served by /api/mcp.
 *
 * Keeps the global session table bounded:
 * - idle sessions expire after a TTL (default 30 minutes, ROUTA_MCP_SESSION_TTL_MS)
 * - total capacity is capped (default 64, ROUTA_MCP_MAX_SESSIONS) with LRU eviction
 * - a periodic sweep timer runs with .unref() so it never keeps the process alive
 * - every eviction/close releases both transport.close() and server.close()
 */

import type { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

export interface ClosableMcpServer {
  close(): Promise<void> | void;
}

export interface McpSessionEntry {
  sessionId: string;
  workspaceId: string;
  transport: WebStandardStreamableHTTPServerTransport;
  server: ClosableMcpServer;
  lastAccessedAt: number;
  /** True once the transport's onsessioninitialized callback fired. */
  registered: boolean;
  /** True once closeEntry() started closing this entry. */
  closed: boolean;
  /** Shared promise so concurrent closers can await the same shutdown. */
  closingPromise?: Promise<void>;
}

export interface McpSessionRegistryOptions {
  ttlMs?: number;
  maxSessions?: number;
  cleanupIntervalMs?: number;
  now?: () => number;
}

export const DEFAULT_MCP_SESSION_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_MCP_MAX_SESSIONS = 64;
export const DEFAULT_MCP_CLEANUP_INTERVAL_MS = 60 * 1000;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export class McpSessionRegistry {
  private readonly sessions = new Map<string, McpSessionEntry>();
  readonly ttlMs: number;
  readonly maxSessions: number;
  readonly cleanupIntervalMs: number;
  private readonly nowFn: () => number;
  private cleanupTimer?: ReturnType<typeof setInterval> & { unref?: () => void };

  constructor(options: McpSessionRegistryOptions = {}) {
    this.ttlMs = options.ttlMs
      ?? readPositiveIntEnv("ROUTA_MCP_SESSION_TTL_MS", DEFAULT_MCP_SESSION_TTL_MS);
    this.maxSessions = options.maxSessions
      ?? readPositiveIntEnv("ROUTA_MCP_MAX_SESSIONS", DEFAULT_MCP_MAX_SESSIONS);
    this.cleanupIntervalMs = options.cleanupIntervalMs
      ?? readPositiveIntEnv("ROUTA_MCP_CLEANUP_INTERVAL_MS", DEFAULT_MCP_CLEANUP_INTERVAL_MS);
    this.nowFn = options.now ?? Date.now;

    if (this.cleanupIntervalMs > 0) {
      this.cleanupTimer = setInterval(() => {
        void this.sweepExpired();
      }, this.cleanupIntervalMs);
      // Never keep the Node.js process alive just for the sweep timer.
      this.cleanupTimer.unref?.();
    }
  }

  get size(): number {
    return this.sessions.size;
  }

  now(): number {
    return this.nowFn();
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** Look up a live session, touching its LRU timestamp. Expired entries are closed. */
  get(sessionId: string): McpSessionEntry | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    if (this.isExpired(entry, this.nowFn())) {
      void this.closeEntry(entry, "idle_expired");
      return undefined;
    }
    entry.lastAccessedAt = this.nowFn();
    return entry;
  }

  /** Register (or replace) a session entry, then enforce TTL/capacity bounds. */
  register(entry: McpSessionEntry): void {
    if (entry.closed) return;
    entry.registered = true;
    entry.lastAccessedAt = this.nowFn();

    const existing = this.sessions.get(entry.sessionId);
    if (existing && existing !== entry) {
      void this.closeEntry(existing, "replaced");
    }
    this.sessions.set(entry.sessionId, entry);

    this.sweepExpiredSync();
    this.evictLeastRecentlyUsed(entry.sessionId);
  }

  /** Close and remove a session by ID. Safe to call repeatedly. */
  async closeSession(sessionId: string, reason = "closed"): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    await this.closeEntry(entry, reason);
  }

  /**
   * Dispose an entry that may never have been registered (e.g. auto-init
   * failure or transport connect failure). Safe to call repeatedly.
   */
  async discard(entry: McpSessionEntry, reason = "discarded"): Promise<void> {
    await this.closeEntry(entry, reason);
  }

  /** Called from transport.onclose; closes server and removes the map entry. */
  handleTransportClosed(entry: McpSessionEntry): void {
    void this.closeEntry(entry, "transport_closed");
  }

  /** Close all idle sessions past their TTL. */
  async sweepExpired(): Promise<void> {
    const now = this.nowFn();
    const expired: McpSessionEntry[] = [];
    for (const entry of this.sessions.values()) {
      if (this.isExpired(entry, now)) expired.push(entry);
    }
    await Promise.all(expired.map((entry) => this.closeEntry(entry, "idle_expired")));
  }

  /** Close all sessions and clear the sweep timer. Primarily used by tests. */
  async dispose(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
    const entries = Array.from(this.sessions.values());
    await Promise.all(entries.map((entry) => this.closeEntry(entry, "disposed")));
  }

  private isExpired(entry: McpSessionEntry, now: number): boolean {
    return this.ttlMs > 0 && now - entry.lastAccessedAt > this.ttlMs;
  }

  private sweepExpiredSync(): void {
    const now = this.nowFn();
    for (const entry of Array.from(this.sessions.values())) {
      if (this.isExpired(entry, now)) {
        void this.closeEntry(entry, "idle_expired");
      }
    }
  }

  private evictLeastRecentlyUsed(protectedSessionId?: string): void {
    while (this.sessions.size > this.maxSessions) {
      let victim: McpSessionEntry | undefined;
      for (const entry of this.sessions.values()) {
        if (entry.sessionId === protectedSessionId && this.sessions.size > 1) {
          continue;
        }
        if (!victim || entry.lastAccessedAt < victim.lastAccessedAt) {
          victim = entry;
        }
      }
      if (!victim) return;
      void this.closeEntry(victim, "lru_eviction");
    }
  }

  private async closeEntry(entry: McpSessionEntry, reason: string): Promise<void> {
    if (entry.closed) {
      await entry.closingPromise;
      return;
    }
    entry.closed = true;
    if (this.sessions.get(entry.sessionId) === entry) {
      this.sessions.delete(entry.sessionId);
    }

    entry.closingPromise = (async () => {
      const results = await Promise.allSettled([
        Promise.resolve().then(() => entry.transport.close()),
        Promise.resolve().then(() => entry.server.close()),
      ]);
      for (const result of results) {
        if (result.status === "rejected") {
          console.warn(
            `[MCP Route] Error closing session ${entry.sessionId} (${reason}):`,
            result.reason,
          );
        }
      }
      console.log(
        `[MCP Route] Session closed: ${entry.sessionId} (${reason}, active: ${this.sessions.size})`,
      );
    })();
    await entry.closingPromise;
  }
}

const GLOBAL_KEY = "__routa_mcp_session_registry__";

export function getMcpSessionRegistry(): McpSessionRegistry {
  const g = globalThis as Record<string, unknown>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = new McpSessionRegistry();
  }
  return g[GLOBAL_KEY] as McpSessionRegistry;
}