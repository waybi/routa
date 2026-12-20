/**
 * HttpSessionStore - In-memory store for ACP sessions and SSE delivery.
 *
 * Tracks sessions for UI listing and delivers `session/update` notifications
 * from opencode processes to the browser via Server-Sent Events.
 *
 * - Buffers notifications until SSE connects (avoids losing early updates)
 * - Supports multiple concurrent sessions with independent SSE streams
 * - Stores user messages for history preservation
 * - Consolidates consecutive agent_message_chunk notifications for efficient storage
 * - Records Agent Trace with file ranges and VCS context
 * - Uses Provider Adapters to normalize different provider message formats
 */

import { randomUUID } from "node:crypto";
import { getProviderAdapter } from "./provider-adapter";
import { TraceRecorder } from "./provider-adapter/trace-recorder";
import { appendSessionNotificationEvent, hydrateSessionsFromDb, loadSessionFromDb } from "./session-db-persister";
import { AgentEventBridge, makeStartedEvent } from "./agent-event-bridge";
import type { WorkspaceAgentEvent } from "./agent-event-bridge";
import type { NormalizedSessionUpdate } from "./provider-adapter/types";
import { getRoutaSystem } from "../routa-system";
import { EventBus, AgentEventType } from "../events/event-bus";
import type { McpServerProfile } from "../mcp/mcp-server-profiles";
import { getKanbanEventBroadcaster } from "../kanban/kanban-event-broadcaster";
import { SessionTailPublisher } from "../kanban/session-tail-publisher";
import { SessionActivityPublisher } from "../kanban/session-activity-publisher";

export type AcpSessionStatus = "connecting" | "ready" | "error";

export interface RoutaSessionRecord {
  sessionId: string;
  /** User-editable display name */
  name?: string;
  cwd: string;
  /** Git branch the session is scoped to (optional) */
  branch?: string;
  workspaceId: string;
  routaAgentId?: string;
  provider?: string;
  role?: string;
  toolMode?: "essential" | "full";
  mcpProfile?: McpServerProfile;
  allowedNativeTools?: string[];
  modeId?: string;
  /** Model used for this session (e.g. "claude-sonnet-4-20250514") */
  model?: string;
  reasoningEffort?: string;
  createdAt: string;
  /** Whether the first prompt has been sent (for coordinator prompt injection) */
  firstPromptSent?: boolean;
  /** Parent session ID for crafter subtasks */
  parentSessionId?: string;
  /** The custom specialist ID used for this session (if any) */
  specialistId?: string;
  executionMode?: "embedded" | "runner";
  ownerInstanceId?: string;
  leaseExpiresAt?: string;
  /** Sandbox session context used for permission delegation fallbacks. */
  sandboxId?: string;
  /** Pre-built system prompt header for the specialist (systemPrompt + roleReminder) */
  specialistSystemPrompt?: string;
  /** ACP process lifecycle status: connecting → ready | error */
  acpStatus?: AcpSessionStatus;
  /** Error message when acpStatus is "error" */
  acpError?: string;
}

type Controller = ReadableStreamDefaultController<Uint8Array>;

export interface SessionUpdateNotification {
  sessionId: string;
  eventId?: string;
  update?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RoutaSessionActivity {
  sessionId: string;
  createdAt: string;
  lastActivityAt: string;
  lastMeaningfulActivityAt: string;
  lastEventType?: string;
  /** Tool named by the latest tool_call/tool_call_update; cleared by any other event. */
  lastToolName?: string;
  lastToolStatus?: string;
  terminalState?: "completed" | "failed" | "timed_out";
  terminalReason?: string;
  terminalAt?: string;
}

function isRecoverablePromptTimeoutStatus(
  session: RoutaSessionRecord | undefined,
): boolean {
  return session?.acpStatus === "error"
    && typeof session.acpError === "string"
    && session.acpError.includes("Timeout waiting for session/prompt");
}

function isExplicitErrorNotification(notification: SessionUpdateNotification): boolean {
  const update = notification.update as Record<string, unknown> | undefined;
  return update?.sessionUpdate === "error"
    || update?.sessionUpdate === "acp_status"
    || (notification as Record<string, unknown>).type === "error";
}

/**
 * Consolidates consecutive agent_message_chunk notifications into a single message.
 * This reduces storage overhead from hundreds of small chunks to a single entry.
 */
export function consolidateMessageHistory(
  notifications: SessionUpdateNotification[]
): SessionUpdateNotification[] {
  if (notifications.length === 0) return [];

  const result: SessionUpdateNotification[] = [];
  let currentChunks: string[] = [];
  let currentSessionId: string | null = null;

  const flushChunks = () => {
    if (currentChunks.length > 0 && currentSessionId) {
      // Create a consolidated agent_message notification
      result.push({
        sessionId: currentSessionId,
        update: {
          sessionUpdate: "agent_message",
          content: { type: "text", text: currentChunks.join("") },
        },
      });
      currentChunks = [];
    }
  };

  for (const notification of notifications) {
    const update = notification.update as Record<string, unknown> | undefined;
    const sessionUpdate = update?.sessionUpdate;

    if (sessionUpdate === "agent_message_chunk") {
      // Accumulate chunks
      const content = update?.content as { type?: string; text?: string } | undefined;
      if (content?.text) {
        if (currentSessionId !== notification.sessionId) {
          flushChunks();
          currentSessionId = notification.sessionId;
        }
        currentChunks.push(content.text);
      }
    } else {
      // Non-chunk notification - flush any pending chunks first
      flushChunks();
      currentSessionId = notification.sessionId;
      result.push(notification);
    }
  }

  // Flush any remaining chunks
  flushChunks();

  return result;
}

function ensureNotificationEventId(
  notification: SessionUpdateNotification,
): SessionUpdateNotification {
  if (typeof notification.eventId === "string" && notification.eventId.length > 0) {
    return notification;
  }

  notification.eventId = randomUUID();
  return notification;
}

function estimateNotificationBytes(notification: SessionUpdateNotification): number {
  try {
    return Buffer.byteLength(JSON.stringify(notification), "utf8");
  } catch {
    return 0;
  }
}

/** Keep at most maxBytes from the tail of a UTF-8 string without splitting code points. */
function truncateUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  return bytes
    .subarray(bytes.length - maxBytes)
    .toString("utf8")
    .replace(/^\uFFFD+/, "");
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}


type PersistedSessionRow = NonNullable<Awaited<ReturnType<typeof loadSessionFromDb>>>;

function toRoutaSessionRecord(s: PersistedSessionRow | {
  id: string;
  name?: string;
  cwd: string;
  branch?: string;
  workspaceId: string;
  routaAgentId?: string;
  provider?: string;
  role?: string;
  modeId?: string;
  model?: string;
  reasoningEffort?: string;
  parentSessionId?: string;
  executionMode?: "embedded" | "runner";
  ownerInstanceId?: string;
  leaseExpiresAt?: string;
  createdAt: Date | null;
}): RoutaSessionRecord {
  return {
    sessionId: s.id,
    name: s.name,
    cwd: s.cwd,
    branch: s.branch,
    workspaceId: s.workspaceId,
    routaAgentId: s.routaAgentId,
    provider: s.provider,
    role: s.role,
    modeId: s.modeId,
    model: s.model,
    reasoningEffort: s.reasoningEffort,
    parentSessionId: s.parentSessionId,
    executionMode: s.executionMode,
    ownerInstanceId: s.ownerInstanceId,
    leaseExpiresAt: s.leaseExpiresAt,
    createdAt: s.createdAt?.toISOString() ?? new Date().toISOString(),
  };
}
/**
 * HttpSessionStore uses Provider Adapters to handle different provider behaviors.
 * Trace recording is delegated to TraceRecorder which handles deferred input patterns.
 *
 * Memory-aware cleanup for Vercel serverless:
 * - Limits message history size per session (max 500 messages)
 * - Removes stale sessions (inactive for > 1 hour)
 * - Provides cleanup methods for memory pressure situations
 */
export interface HttpSessionStoreOptions {
  /** Max serialized bytes of messageHistory per session (default 2 MB). */
  maxHistoryBytes?: number;
  /** Max serialized bytes of buffered pending notifications per session (default 2 MB). */
  maxPendingBytes?: number;
  /** Max bytes of captured assistant output per session (default 1 MB). */
  maxAssistantOutputBytes?: number;
  /** Max number of sessions kept in memory (LRU eviction, skipping active ones). */
  maxSessions?: number;
  /** Max sessions hydrated from the database on startup. */
  hydrateLimit?: number;
  now?: () => number;
}

export class HttpSessionStore {
  private sessions = new Map<string, RoutaSessionRecord>();
  private sessionActivities = new Map<string, RoutaSessionActivity>();
  private sseControllers = new Map<string, Controller>();
  private pendingNotifications = new Map<string, SessionUpdateNotification[]>();
  /** Store all notifications per session for history replay */
  private messageHistory = new Map<string, SessionUpdateNotification[]>();
  /** Running serialized byte count for each session's messageHistory. */
  private messageHistoryBytes = new Map<string, number>();
  /** TraceRecorder handles all trace recording with provider-specific normalization */
  private traceRecorder = new TraceRecorder();
  /** AgentEventBridge instances per session for semantic event conversion */
  private agentEventBridges = new Map<string, AgentEventBridge>();
  /** Subscribers for WorkspaceAgentEvents per session */
  private agentEventSubscribers = new Map<string, Set<(event: WorkspaceAgentEvent) => void>>();
  /** Optional bridge to the global EventBus for lifecycle events. */
  private eventBus?: EventBus;
  /**
   * Pushes the newest agent line to the Kanban SSE channel (debounced), so
   * the board no longer polls /tail every 10 s per live session.
   */
  private sessionTailPublisher = new SessionTailPublisher(getKanbanEventBroadcaster());
  /**
   * Pushes "process status + last activity" per session (throttled), so a
   * board card can show working / quiet / errored without being opened.
   */
  private sessionActivityPublisher = new SessionActivityPublisher(getKanbanEventBroadcaster());
  /** AG-UI notification interceptors per session (for protocol bridging) */
  private notificationInterceptors = new Map<string, Set<(n: SessionUpdateNotification) => void>>();
  /** Capture assistant output per session for workflow step chaining */
  private sessionAssistantOutput = new Map<string, string>();
  /**
   * Sessions currently streaming a prompt response via their own SSE body.
   * While in streaming mode, pushNotification() stores to history/trace but
   * does NOT forward to the persistent EventSource SSE controller — that would
   * cause the same event to appear twice in the browser (once via the prompt
   * response stream and once via the EventSource GET stream).
   */
  private streamingSessionIds = new Set<string>();

  // ─── Memory-aware limits ─────────────────────────────────────────────────
  private static readonly MAX_HISTORY_PER_SESSION = 500; // Max messages per session
  private static readonly MAX_HISTORY_BYTES = 2 * 1024 * 1024; // 2 MB serialized history per session
  private static readonly MAX_PENDING_NOTIFICATIONS = 100; // Max buffered notifications
  private static readonly MAX_PENDING_BYTES = 2 * 1024 * 1024; // 2 MB buffered notifications
  private static readonly MAX_ASSISTANT_OUTPUT_BYTES = 1024 * 1024; // 1 MB captured assistant output
  private static readonly MAX_MEMORY_SESSIONS = 100; // LRU cap for in-memory session records
  private static readonly MAX_HYDRATED_SESSIONS = 100; // Max sessions loaded from DB on hydrate
  private static readonly STALE_SESSION_MS = 60 * 60 * 1000; // 1 hour
  private static readonly CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
  private lastCleanupTime = 0;
  private lastAccessTime = new Map<string, number>();
  private readonly maxHistoryBytes: number;
  private readonly maxPendingBytes: number;
  private readonly maxAssistantOutputBytes: number;
  private readonly maxSessions: number;
  private readonly hydrateLimit: number;
  private readonly now: () => number;

  constructor(options: HttpSessionStoreOptions = {}) {
    this.maxHistoryBytes = options.maxHistoryBytes
      ?? readPositiveIntEnv("ROUTA_SESSION_HISTORY_MAX_BYTES", HttpSessionStore.MAX_HISTORY_BYTES);
    this.maxPendingBytes = options.maxPendingBytes
      ?? readPositiveIntEnv("ROUTA_SESSION_PENDING_MAX_BYTES", HttpSessionStore.MAX_PENDING_BYTES);
    this.maxAssistantOutputBytes = options.maxAssistantOutputBytes
      ?? readPositiveIntEnv("ROUTA_SESSION_ASSISTANT_OUTPUT_MAX_BYTES", HttpSessionStore.MAX_ASSISTANT_OUTPUT_BYTES);
    this.maxSessions = options.maxSessions
      ?? readPositiveIntEnv("ROUTA_SESSION_STORE_MAX_SESSIONS", HttpSessionStore.MAX_MEMORY_SESSIONS);
    this.hydrateLimit = options.hydrateLimit
      ?? readPositiveIntEnv("ROUTA_SESSION_HYDRATE_LIMIT", HttpSessionStore.MAX_HYDRATED_SESSIONS);
    this.now = options.now ?? Date.now;
  }

  enterStreamingMode(sessionId: string): void {
    this.streamingSessionIds.add(sessionId);
    this.updateAccessTime(sessionId);
  }

  exitStreamingMode(sessionId: string): void {
    this.streamingSessionIds.delete(sessionId);
    this.updateAccessTime(sessionId);
  }

  /** Returns true while the session's prompt response is actively streaming. */
  isSessionStreaming(sessionId: string): boolean {
    return this.streamingSessionIds.has(sessionId);
  }

  private updateAccessTime(sessionId: string): void {
    this.lastAccessTime.set(sessionId, this.now());
  }

  upsertSession(record: RoutaSessionRecord) {
    const existing = this.sessions.get(record.sessionId);
    if (existing?.name && !record.name) {
      this.sessions.set(record.sessionId, {
        ...record,
        name: existing.name,
      });
      this.updateAccessTime(record.sessionId);
      this.enforceSessionCapacity(record.sessionId);
      return;
    }
    this.sessions.set(record.sessionId, record);
    this.updateAccessTime(record.sessionId);
    this.enforceSessionCapacity(record.sessionId);
    if (!this.sessionActivities.has(record.sessionId)) {
      const createdAt = record.createdAt ?? new Date().toISOString();
      this.sessionActivities.set(record.sessionId, {
        sessionId: record.sessionId,
        createdAt,
        lastActivityAt: createdAt,
        lastMeaningfulActivityAt: createdAt,
      });
    }

    // Initialize AgentEventBridge for new sessions
    if (!this.agentEventBridges.has(record.sessionId)) {
      const bridge = new AgentEventBridge(record.sessionId);
      this.agentEventBridges.set(record.sessionId, bridge);
      // Emit agent_started event, preserving record.createdAt when valid so
      // hydrated or backdated sessions do not have their activity clock reset.
      const startedEvent = makeStartedEvent(record.sessionId, record.provider ?? "unknown");
      const parsedCreatedAt = record.createdAt ? new Date(record.createdAt) : undefined;
      if (parsedCreatedAt && Number.isFinite(parsedCreatedAt.getTime())) {
        startedEvent.timestamp = parsedCreatedAt;
      }
      this.dispatchAgentEvent(record.sessionId, startedEvent);
    }

    // Periodic cleanup check (runs every 5 minutes)
    this.maybeCleanup();
  }

  setEventBus(eventBus: EventBus): void {
    this.eventBus = eventBus;
  }

  listSessions(): RoutaSessionRecord[] {
    return Array.from(this.sessions.values()).sort(
      (a, b) =>
        new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    );
  }

  getSession(sessionId: string): RoutaSessionRecord | undefined {
    const session = this.sessions.get(sessionId);
    if (session) {
      this.updateAccessTime(sessionId);
    }
    return session;
  }

  /**
   * Resolve a session from memory, falling back to the database on demand.
   * Hydrated sessions are loaded lazily and inserted into the bounded map.
   */
  async getSessionOrLoad(sessionId: string): Promise<RoutaSessionRecord | undefined> {
    const existing = this.getSession(sessionId);
    if (existing) return existing;

    const persisted = await loadSessionFromDb(sessionId);
    if (!persisted) return undefined;

    const record = toRoutaSessionRecord(persisted);
    this.upsertSession(record);
    return this.getSession(sessionId) ?? record;
  }

  deleteSession(sessionId: string): boolean {
    // Clean up every per-session map so eviction/sweep never leaves ghost keys.
    this.traceRecorder.cleanupSession(sessionId);
    this.messageHistory.delete(sessionId);
    this.messageHistoryBytes.delete(sessionId);
    this.sessionActivities.delete(sessionId);
    this.pendingNotifications.delete(sessionId);
    this.sessionAssistantOutput.delete(sessionId);
    this.agentEventBridges.get(sessionId)?.cleanup();
    this.agentEventBridges.delete(sessionId);
    this.agentEventSubscribers.delete(sessionId);
    this.notificationInterceptors.delete(sessionId);
    this.sessionTailPublisher.forget(sessionId);
    this.sessionActivityPublisher.forget(sessionId);
    this.sseControllers.delete(sessionId);
    this.streamingSessionIds.delete(sessionId);
    this.lastAccessTime.delete(sessionId);
    return this.sessions.delete(sessionId);
  }

  getSessionActivity(sessionId: string): RoutaSessionActivity | undefined {
    const activity = this.sessionActivities.get(sessionId);
    return activity ? { ...activity } : undefined;
  }

  markSessionTimedOut(sessionId: string, reason: string): RoutaSessionActivity | undefined {
    return this.setSessionTerminalState(sessionId, "timed_out", reason);
  }

  markSessionFailed(sessionId: string, reason: string): RoutaSessionActivity | undefined {
    return this.setSessionTerminalState(sessionId, "failed", reason);
  }

  /**
   * Subscribe to WorkspaceAgentEvents for a session.
   * Returns an unsubscribe function.
   */
  subscribeToAgentEvents(
    sessionId: string,
    handler: (event: WorkspaceAgentEvent) => void
  ): () => void {
    let subscribers = this.agentEventSubscribers.get(sessionId);
    if (!subscribers) {
      subscribers = new Set();
      this.agentEventSubscribers.set(sessionId, subscribers);
    }
    subscribers.add(handler);
    return () => subscribers!.delete(handler);
  }

  /**
   * Add a notification interceptor for AG-UI protocol bridging.
   * The interceptor receives a copy of every notification for the given session.
   */
  addNotificationInterceptor(
    sessionId: string,
    handler: (n: SessionUpdateNotification) => void
  ): void {
    let interceptors = this.notificationInterceptors.get(sessionId);
    if (!interceptors) {
      interceptors = new Set();
      this.notificationInterceptors.set(sessionId, interceptors);
    }
    interceptors.add(handler);
  }

  /**
   * Remove a previously registered notification interceptor.
   */
  removeNotificationInterceptor(
    sessionId: string,
    handler: (n: SessionUpdateNotification) => void
  ): void {
    const interceptors = this.notificationInterceptors.get(sessionId);
    if (interceptors) {
      interceptors.delete(handler);
      if (interceptors.size === 0) {
        this.notificationInterceptors.delete(sessionId);
      }
    }
  }

  /**
   * Flush and trace any remaining buffered agent message/thought content.
   * Call this when a prompt completes or session ends.
   */
  flushAgentBuffer(sessionId: string): void {
    const sessionRecord = this.sessions.get(sessionId);
    const cwd = sessionRecord?.cwd ?? process.cwd();
    const provider = sessionRecord?.provider ?? "unknown";
    this.traceRecorder.flushSession(sessionId, cwd, provider);
  }

  renameSession(sessionId: string, name: string): boolean {
    const existing = this.sessions.get(sessionId);
    if (!existing) return false;
    existing.name = name;
    return true;
  }

  markFirstPromptSent(sessionId: string) {
    const existing = this.sessions.get(sessionId);
    if (!existing) return;
    this.sessions.set(sessionId, {
      ...existing,
      firstPromptSent: true,
    });
  }

  updateSessionMode(sessionId: string, modeId: string) {
    const existing = this.sessions.get(sessionId);
    if (!existing) return;
    this.sessions.set(sessionId, {
      ...existing,
      modeId,
    });
  }

  /**
   * Update the ACP process lifecycle status for a session.
   * Sends an SSE notification so the client can react (e.g. show spinner → ready).
   */
  updateSessionAcpStatus(sessionId: string, status: AcpSessionStatus, error?: string) {
    const changed = this.setSessionAcpStatus(sessionId, status, error);
    if (!changed) return;

    // Push a synthetic notification so the client knows the status changed
    this.pushNotification({
      sessionId,
      update: {
        sessionUpdate: "acp_status",
        status,
        error,
      },
    } as SessionUpdateNotification);
  }

  attachSse(sessionId: string, controller: Controller, options?: { skipPending?: boolean }) {
    this.sseControllers.set(sessionId, controller);
    if (!options?.skipPending) {
      this.flushPending(sessionId);
    }
  }

  detachSse(sessionId: string) {
    this.sseControllers.delete(sessionId);
  }

  /**
   * Push a notification directly into history without SSE delivery or trace recording.
   * Used when restoring history from DB on cold start.
   */
  pushNotificationToHistory(sessionId: string, notification: SessionUpdateNotification) {
    ensureNotificationEventId(notification);
    this.appendHistoryEntry(sessionId, notification);
  }

  private appendHistoryEntry(sessionId: string, notification: SessionUpdateNotification): void {
    const history = this.messageHistory.get(sessionId) ?? [];
    let bytes = this.messageHistoryBytes.get(sessionId);
    if (bytes === undefined) {
      bytes = history.reduce((sum, entry) => sum + estimateNotificationBytes(entry), 0);
    }
    history.push(notification);
    this.messageHistory.set(sessionId, history);
    this.messageHistoryBytes.set(sessionId, bytes + estimateNotificationBytes(notification));
    this.limitHistorySize(sessionId);
  }

  /**
   * Store a user message in history. This is called when user sends a prompt.
   * User messages are stored with sessionUpdate: "user_message" for easy identification.
   */
  pushUserMessage(sessionId: string, prompt: string) {
    const notification: SessionUpdateNotification = {
      sessionId,
      update: {
        sessionUpdate: "user_message",
        content: { type: "text", text: prompt },
      },
    };
    this.appendHistoryEntry(sessionId, notification);

    // ── Trace: user_message using Provider Adapter ──
    const sessionRecord = this.sessions.get(sessionId);
    const cwd = sessionRecord?.cwd ?? process.cwd();
    const provider = sessionRecord?.provider ?? "unknown";

    // Normalize and record trace using adapter
    const adapter = getProviderAdapter(provider);
    const normalized = adapter.normalize(sessionId, notification);
    if (normalized) {
      const updates = Array.isArray(normalized) ? normalized : [normalized];
      for (const update of updates) {
        this.traceRecorder.recordFromUpdate(update, cwd);
      }
    }
  }

  /**
   * Push a session/update notification. If SSE isn't connected yet, buffer it.
   *
   * Accepts the raw notification params from opencode (which may have different shapes).
   * Uses Provider Adapters to normalize messages and handle provider-specific behaviors.
   */
  pushNotification(notification: SessionUpdateNotification) {
    const enriched = ensureNotificationEventId(notification);
    const sessionId = enriched.sessionId;
    this.updateAccessTime(sessionId);

    const currentSession = this.sessions.get(sessionId);
    if (isRecoverablePromptTimeoutStatus(currentSession) && !isExplicitErrorNotification(enriched)) {
      this.updateSessionAcpStatus(sessionId, "ready");
    }

    // Child agent notifications (with childAgentId) are forwarded to the parent
    // session's SSE for real-time CRAFTER progress but should NOT be stored in
    // the parent's messageHistory — they would flood out the ROUTA coordinator's
    // own messages due to the 500-entry limit.  Child agent messages are already
    // persisted in their own child session's history.
    const isChildAgentNotification = !!(notification as Record<string, unknown>).childAgentId;

    if (!isChildAgentNotification) {
      // Only store non-child-agent notifications in history
      this.appendHistoryEntry(sessionId, enriched); // Applies count + byte limits
      void appendSessionNotificationEvent(sessionId, enriched, this.sessions.get(sessionId)?.cwd);

      // ── Kanban live tail (push, not poll) ──
      // Same gate as history: child-agent lines belong to their own session.
      const workspaceId = currentSession?.workspaceId;
      if (workspaceId) {
        try {
          this.sessionTailPublisher.observe(sessionId, workspaceId, enriched);
        } catch {
          // A caption update must never break the notification pipeline.
        }
      }
    }

    // ── Notify AG-UI interceptors (protocol bridging) ──
    const interceptors = this.notificationInterceptors.get(sessionId);
    if (interceptors && interceptors.size > 0) {
      for (const handler of interceptors) {
        try {
          handler(notification);
        } catch {
          // interceptor errors must not break the notification pipeline
        }
      }
    }

    // ── Trace recording using Provider Adapter pattern ──
    const sessionRecord = this.sessions.get(sessionId);
    const cwd = sessionRecord?.cwd ?? process.cwd();
    const provider = sessionRecord?.provider ?? "unknown";

    // Get the appropriate adapter for this provider
    const adapter = getProviderAdapter(provider);

    // Normalize the raw notification using the provider adapter
    const normalized = adapter.normalize(sessionId, notification);

    // Record traces and dispatch semantic events from normalized messages
    if (normalized) {
      const updates = Array.isArray(normalized) ? normalized : [normalized];
      const bridge = this.agentEventBridges.get(sessionId);
      for (const update of updates) {
        this.recordSessionActivity(sessionId, update.eventType, update.timestamp, update.toolCall);
        this.traceRecorder.recordFromUpdate(update, cwd);
        // Convert to semantic WorkspaceAgentEvents and dispatch to subscribers
        if (bridge) {
          const agentEvents = bridge.process(update);
          for (const agentEvent of agentEvents) {
            this.dispatchAgentEvent(sessionId, agentEvent);
          }
        }
      }
      // Update BackgroundTask progress if this session is linked to one
      void this.updateBackgroundTaskProgress(sessionId, updates);
      this.syncRuntimeErrorState(sessionId, updates);
    }

    // Skip SSE push while a prompt stream is actively delivering events via
    // its own HTTP response body — prevents each event being dispatched twice.
    // Exception: child agent notifications (with childAgentId) are NOT part of
    // the prompt response stream — they arrive only via pushNotification(), so
    // they must always be forwarded to the SSE controller to enable real-time
    // CRAFTER progress in the UI.
    const isChildAgentUpdate = !!(notification as Record<string, unknown>).childAgentId;
    if (this.streamingSessionIds.has(sessionId) && !isChildAgentUpdate) {
      return;
    }

    const controller = this.sseControllers.get(sessionId);

    if (controller) {
      this.writeSse(controller, {
        jsonrpc: "2.0",
        method: "session/update",
        params: enriched,
      });
      return;
    }

    const pending = this.pendingNotifications.get(sessionId) ?? [];
    pending.push(enriched);
    this.pendingNotifications.set(sessionId, pending);
    this.limitPendingSize(sessionId); // Apply memory limit
  }

  /**
   * Get message history for a session (used when switching sessions).
   * Returns raw history without consolidation (for streaming playback).
   */
  getHistory(sessionId: string): SessionUpdateNotification[] {
    return this.messageHistory.get(sessionId) ?? [];
  }

  /**
   * Get consolidated message history for storage.
   * Merges consecutive agent_message_chunk notifications into single messages.
   */
  getConsolidatedHistory(sessionId: string): SessionUpdateNotification[] {
    const history = this.messageHistory.get(sessionId) ?? [];
    return consolidateMessageHistory(history);
  }

  getHistorySinceEventId(sessionId: string, lastEventId: string): SessionUpdateNotification[] {
    const history = this.messageHistory.get(sessionId) ?? [];
    const index = history.findIndex((entry) => entry.eventId === lastEventId);
    if (index < 0) return [];
    return history.slice(index + 1);
  }

  /**
   * Send a one-off "connected" event (useful for UI).
   */
  pushConnected(sessionId: string) {
    const controller = this.sseControllers.get(sessionId);
    if (!controller) return;
    this.writeSse(controller, {
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "acp_status",
          content: { type: "text", text: "Connected to ACP session." },
        },
      },
    });
  }

  private flushPending(sessionId: string) {
    const controller = this.sseControllers.get(sessionId);
    if (!controller) return;

    const pending = this.pendingNotifications.get(sessionId);
    if (!pending || pending.length === 0) return;

    for (const n of pending) {
      this.writeSse(controller, {
        jsonrpc: "2.0",
        method: "session/update",
        params: n,
      });
    }
    this.pendingNotifications.delete(sessionId);
  }

  private dispatchAgentEvent(sessionId: string, event: WorkspaceAgentEvent): void {
    this.emitLifecycleEventToEventBus(sessionId, event);

    const subscribers = this.agentEventSubscribers.get(sessionId);
    if (!subscribers || subscribers.size === 0) return;
    for (const handler of subscribers) {
      try {
        handler(event);
      } catch {
        // subscriber errors must not break the notification pipeline
      }
    }
  }

  private emitLifecycleEventToEventBus(sessionId: string, event: WorkspaceAgentEvent): void {
    const eventBus = this.eventBus;
    if (!eventBus) return;

    const sessionRecord = this.sessions.get(sessionId);
    if (!sessionRecord?.workspaceId) return;

    const baseEvent = {
      agentId: sessionRecord.routaAgentId ?? sessionId,
      workspaceId: sessionRecord.workspaceId,
      timestamp: event.timestamp,
    };

    switch (event.type) {
      case "agent_started":
        this.recordSessionActivity(sessionId, "agent_started", event.timestamp);
        eventBus.emit({
          ...baseEvent,
          type: AgentEventType.AGENT_CREATED,
          data: {
            sessionId,
            provider: event.provider,
          },
        });
        break;
      case "agent_completed": {
        // A cancelled turn (Routa restart, manual cancel) did not finish its
        // work: report it as a failed completion. It stays AGENT_COMPLETED so
        // the board queue still frees the session's slot.
        const cancelled = event.stopReason === "cancelled";
        this.setSessionTerminalState(
          sessionId,
          cancelled ? "failed" : "completed",
          event.stopReason ?? "agent_completed",
          event.timestamp,
        );
        eventBus.emit({
          ...baseEvent,
          type: AgentEventType.AGENT_COMPLETED,
          data: {
            sessionId,
            success: !cancelled,
            stopReason: event.stopReason,
            usage: event.usage,
          },
        });
        break;
      }
      case "agent_failed":
        this.setSessionTerminalState(
          sessionId,
          "failed",
          event.message ?? "agent_failed",
          event.timestamp,
        );
        eventBus.emit({
          ...baseEvent,
          type: AgentEventType.AGENT_FAILED,
          data: {
            sessionId,
            success: false,
            error: event.message,
          },
        });
        break;
      default:
        break;
    }
  }

  private writeSse(controller: Controller, payload: unknown) {
    const encoder = new TextEncoder();
    const id = this.extractSseEventId(payload);
    const event = `${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(payload)}\n\n`;
    try {
      controller.enqueue(encoder.encode(event));
    } catch {
      // controller closed - drop silently
    }
  }

  private extractSseEventId(payload: unknown): string | undefined {
    if (typeof payload !== "object" || payload === null) return undefined;
    const params = (payload as { params?: SessionUpdateNotification }).params;
    return typeof params?.eventId === "string" ? params.eventId : undefined;
  }

  private recordSessionActivity(
    sessionId: string,
    eventType: string,
    at: Date | undefined = new Date(),
    toolCall?: { name?: string; title?: string; status?: string },
  ): void {
    const stamp = at instanceof Date && Number.isFinite(at.getTime()) ? at : new Date();
    const nowIso = stamp.toISOString();
    const existing = this.sessionActivities.get(sessionId);
    const createdAt = existing?.createdAt ?? this.sessions.get(sessionId)?.createdAt ?? nowIso;
    const isToolEvent = eventType === "tool_call" || eventType === "tool_call_update";
    // tool_call_update often omits the name; keep the one from tool_call.
    const lastToolName = isToolEvent
      ? (toolCall?.title || toolCall?.name || existing?.lastToolName)
      : undefined;
    this.sessionActivities.set(sessionId, {
      sessionId,
      createdAt,
      lastActivityAt: nowIso,
      lastMeaningfulActivityAt: nowIso,
      lastEventType: eventType,
      lastToolName,
      lastToolStatus: isToolEvent ? (toolCall?.status ?? existing?.lastToolStatus) : undefined,
      terminalState: existing?.terminalState,
      terminalReason: existing?.terminalReason,
      terminalAt: existing?.terminalAt,
    });
    this.publishSessionActivity(sessionId, {
      urgent: !existing || eventType === "turn_complete" || eventType === "error",
    });
  }

  /**
   * Snapshot of what a board card needs to label a run: process status plus
   * the latest activity. Shared by the push channel and GET /api/sessions.
   */
  getSessionActivitySummary(sessionId: string) {
    const session = this.sessions.get(sessionId);
    const activity = this.sessionActivities.get(sessionId);
    return {
      acpStatus: session?.acpStatus,
      acpError: session?.acpError,
      lastActivityAt: activity?.lastMeaningfulActivityAt ?? activity?.lastActivityAt,
      lastEventType: activity?.lastEventType,
      lastToolName: activity?.lastToolName,
      lastToolStatus: activity?.lastToolStatus,
      terminalState: activity?.terminalState,
      terminalReason: activity?.terminalReason,
    };
  }

  private publishSessionActivity(sessionId: string, options: { urgent?: boolean } = {}): void {
    const workspaceId = this.sessions.get(sessionId)?.workspaceId;
    if (!workspaceId) return;
    try {
      this.sessionActivityPublisher.observe(
        { workspaceId, sessionId, ...this.getSessionActivitySummary(sessionId) },
        options,
      );
    } catch {
      // A heartbeat must never break the notification pipeline.
    }
  }

  private setSessionAcpStatus(
    sessionId: string,
    status: AcpSessionStatus,
    error?: string,
  ): boolean {
    const existing = this.sessions.get(sessionId);
    if (!existing) return false;
    if (existing.acpStatus === status && existing.acpError === error) {
      return false;
    }
    this.sessions.set(sessionId, {
      ...existing,
      acpStatus: status,
      acpError: error,
    });
    this.publishSessionActivity(sessionId, { urgent: true });
    return true;
  }

  private syncRuntimeErrorState(
    sessionId: string,
    updates: NormalizedSessionUpdate[],
  ): void {
    const runtimeError = updates.find((update) => update.eventType === "error")?.error?.message;
    if (!runtimeError) return;
    const changed = this.setSessionAcpStatus(sessionId, "error", runtimeError);
    if (!changed) return;

    // Mirror the normalized runtime error into ACP status state so dashboards
    // that only read session metadata can still surface provider failures.
    this.pushNotification({
      sessionId,
      update: {
        sessionUpdate: "acp_status",
        status: "error",
        error: runtimeError,
      },
    } as SessionUpdateNotification);
  }

  private setSessionTerminalState(
    sessionId: string,
    state: RoutaSessionActivity["terminalState"],
    reason: string,
    at = new Date(),
  ): RoutaSessionActivity | undefined {
    const nowIso = at.toISOString();
    const existing = this.sessionActivities.get(sessionId);
    if (!existing) {
      const createdAt = this.sessions.get(sessionId)?.createdAt ?? nowIso;
      const next: RoutaSessionActivity = {
        sessionId,
        createdAt,
        lastActivityAt: nowIso,
        lastMeaningfulActivityAt: nowIso,
        terminalState: state,
        terminalReason: reason,
        terminalAt: nowIso,
      };
      this.sessionActivities.set(sessionId, next);
      this.publishSessionActivity(sessionId, { urgent: true });
      return { ...next };
    }

    const next: RoutaSessionActivity = {
      ...existing,
      lastActivityAt: nowIso,
      lastMeaningfulActivityAt: nowIso,
      terminalState: state,
      terminalReason: reason,
      terminalAt: nowIso,
    };
    this.sessionActivities.set(sessionId, next);
    this.publishSessionActivity(sessionId, { urgent: true });
    return { ...next };
  }

  // ─── Memory-aware cleanup methods ─────────────────────────────────────────

  /**
   * Limit message history size for a session.
   * Enforces both the 500-entry cap and the per-session serialized byte cap,
   * dropping the oldest entries first and always keeping the newest entry.
   */
  private limitHistorySize(sessionId: string): void {
    const history = this.messageHistory.get(sessionId);
    if (!history || history.length === 0) {
      this.messageHistoryBytes.delete(sessionId);
      return;
    }

    let start = 0;
    if (history.length > HttpSessionStore.MAX_HISTORY_PER_SESSION) {
      start = history.length - HttpSessionStore.MAX_HISTORY_PER_SESSION;
    }

    let bytes = this.messageHistoryBytes.get(sessionId);
    if (bytes === undefined) {
      bytes = history.reduce((sum, entry) => sum + estimateNotificationBytes(entry), 0);
    }
    for (let i = 0; i < start; i++) {
      bytes -= estimateNotificationBytes(history[i]);
    }
    while (start < history.length - 1 && bytes > this.maxHistoryBytes) {
      bytes -= estimateNotificationBytes(history[start]);
      start++;
    }

    if (start > 0) {
      this.messageHistory.set(sessionId, history.slice(start));
      if (start > 10) {
        console.log(`[HttpSessionStore] Trimmed ${start} messages from session ${sessionId}`);
      }
    }
    this.messageHistoryBytes.set(sessionId, Math.max(0, bytes));
  }

  /**
   * Limit pending notifications buffer size (count and bytes).
   * Removes oldest entries while keeping at least the newest one.
   */
  private limitPendingSize(sessionId: string): void {
    const pending = this.pendingNotifications.get(sessionId);
    if (!pending || pending.length === 0) return;

    let start = 0;
    if (pending.length > HttpSessionStore.MAX_PENDING_NOTIFICATIONS) {
      start = pending.length - HttpSessionStore.MAX_PENDING_NOTIFICATIONS;
    }

    let bytes = 0;
    for (const entry of pending) {
      bytes += estimateNotificationBytes(entry);
    }
    for (let i = 0; i < start; i++) {
      bytes -= estimateNotificationBytes(pending[i]);
    }
    while (start < pending.length - 1 && bytes > this.maxPendingBytes) {
      bytes -= estimateNotificationBytes(pending[start]);
      start++;
    }

    if (start > 0) {
      this.pendingNotifications.set(sessionId, pending.slice(start));
      if (start > 10) {
        console.log(`[HttpSessionStore] Trimmed ${start} pending notifications for session ${sessionId}`);
      }
    }
  }

  /**
   * Periodic cleanup check. Runs automatically every 5 minutes.
   * - Removes stale sessions (inactive for > 1 hour)
   * - Limits history and pending notification sizes
   */
  private maybeCleanup(): void {
    const now = this.now();
    if (now - this.lastCleanupTime < HttpSessionStore.CLEANUP_INTERVAL_MS) {
      return;
    }
    this.lastCleanupTime = now;

    const removed = this.forceCleanup();
    if (removed > 0) {
      console.log(`[HttpSessionStore] Periodic cleanup: removed ${removed} stale sessions`);
    }
  }

  /**
   * Force cleanup of stale sessions and oversized buffers.
   * Returns the number of sessions removed.
   *
   * Called automatically by maybeCleanup() but can also be triggered
   * manually when memory pressure is detected.
   */
  /**
   * Evict least-recently-used sessions when the in-memory session map exceeds
   * its cap. Sessions with an active SSE stream or a running prompt are skipped.
   */
  private enforceSessionCapacity(protectedSessionId?: string): void {
    if (this.sessions.size <= this.maxSessions) return;

    const candidates = Array.from(this.sessions.keys())
      .filter((sessionId) =>
        sessionId !== protectedSessionId
        && !this.sseControllers.has(sessionId)
        && !this.streamingSessionIds.has(sessionId))
      .sort((a, b) => (this.lastAccessTime.get(a) ?? 0) - (this.lastAccessTime.get(b) ?? 0));

    for (const sessionId of candidates) {
      if (this.sessions.size <= this.maxSessions) break;
      this.deleteSession(sessionId);
      console.log(
        `[HttpSessionStore] Evicted LRU session ${sessionId} (max in-memory sessions: ${this.maxSessions})`,
      );
    }
  }

  forceCleanup(options?: { aggressive?: boolean }): number {
    const now = this.now();
    const staleThreshold = options?.aggressive
      ? HttpSessionStore.STALE_SESSION_MS / 2 // 30 minutes if aggressive
      : HttpSessionStore.STALE_SESSION_MS; // 1 hour normally

    let removedCount = 0;

    // Remove stale sessions
    for (const [_sessionId, lastAccess] of Array.from(this.lastAccessTime.entries())) {
      const isStale = now - lastAccess > staleThreshold;
      const hasActiveSse = this.sseControllers.has(_sessionId);
      const isStreaming = this.streamingSessionIds.has(_sessionId);

      // Only remove if stale AND not actively used
      if (isStale && !hasActiveSse && !isStreaming) {
        const session = this.sessions.get(_sessionId);

        // Protect child sessions whose parent is still active
        const isChildSession = !!session?.parentSessionId;
        const parentStillActive = isChildSession && this.sessions.has(session!.parentSessionId!);
        if (parentStillActive) {
          // Refresh access time so child stays alive while parent exists
          this.lastAccessTime.set(_sessionId, now);
          continue;
        }

        // Protect ROUTA orchestrator sessions — they are long-running and must not
        // be evicted while child CRAFTERs / GATEs could still be running.
        if (session?.role === "ROUTA") {
          this.lastAccessTime.set(_sessionId, now);
          continue;
        }

        this.deleteSession(_sessionId);
        removedCount++;
      }
    }

    // Limit buffer sizes for remaining sessions
    for (const sessionId of this.sessions.keys()) {
      this.limitHistorySize(sessionId);
      this.limitPendingSize(sessionId);
    }

    // Enforce the in-memory LRU cap as well.
    this.enforceSessionCapacity();

    return removedCount;
  }

  /**
   * Get memory usage statistics for monitoring.
   * Returns counts of stored items and buffer sizes.
   */
  getMemoryUsage(): {
    sessionCount: number;
    activeSseCount: number;
    streamingCount: number;
    totalHistoryMessages: number;
    totalHistoryBytes: number;
    totalPendingNotifications: number;
    totalAssistantOutputBytes: number;
    historyBySession: Record<string, number>;
    staleSessionCount: number;
  } {
    const historyBySession: Record<string, number> = {};
    let totalHistoryMessages = 0;
    let totalHistoryBytes = 0;
    let totalPendingNotifications = 0;
    let totalAssistantOutputBytes = 0;
    const now = this.now();
    let staleSessionCount = 0;

    for (const [sessionId, history] of this.messageHistory.entries()) {
      historyBySession[sessionId] = history.length;
      totalHistoryMessages += history.length;
      totalHistoryBytes += this.messageHistoryBytes.get(sessionId)
        ?? history.reduce((sum, entry) => sum + estimateNotificationBytes(entry), 0);
    }

    for (const pending of this.pendingNotifications.values()) {
      totalPendingNotifications += pending.length;
    }

    for (const output of this.sessionAssistantOutput.values()) {
      totalAssistantOutputBytes += Buffer.byteLength(output, "utf8");
    }

    for (const [_sessionId, lastAccess] of this.lastAccessTime.entries()) {
      if (now - lastAccess > HttpSessionStore.STALE_SESSION_MS) {
        staleSessionCount++;
      }
    }

    return {
      sessionCount: this.sessions.size,
      activeSseCount: this.sseControllers.size,
      streamingCount: this.streamingSessionIds.size,
      totalHistoryMessages,
      totalHistoryBytes,
      totalPendingNotifications,
      totalAssistantOutputBytes,
      historyBySession,
      staleSessionCount,
    };
  }

  /** Whether DB hydration has been performed */
  private hydrated = false;

  /**
   * Load sessions from the database into the in-memory store.
   * Only runs once per process lifecycle (idempotent).
   */
  async hydrateFromDb(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;

    const dbSessions = await hydrateSessionsFromDb({ limit: this.hydrateLimit });
    // Defensively cap even if a caller returns more rows than requested:
    // keep the newest `hydrateLimit` sessions, inserted oldest-first so the
    // access timestamps preserve recency order for LRU eviction.
    const newestFirst = [...dbSessions].sort(
      (a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0),
    );
    const selected = newestFirst.slice(0, this.hydrateLimit).reverse();
    let hydratedCount = 0;
    for (const s of selected) {
      if (!this.sessions.has(s.id)) {
        this.upsertSession(toRoutaSessionRecord(s));
        hydratedCount++;
      }
    }
    if (dbSessions.length > 0) {
      console.log(
        `[HttpSessionStore] Hydrated ${hydratedCount} of ${dbSessions.length} sessions from database (limit: ${this.hydrateLimit})`,
      );
    }
  }

  /**
   * Update BackgroundTask progress from ACP session notifications.
   * Called from pushNotification when normalized updates are available.
   */
  private async updateBackgroundTaskProgress(
    sessionId: string,
    updates: NormalizedSessionUpdate[]
  ): Promise<void> {
    try {
      const system = getRoutaSystem();
      const task = await system.backgroundTaskStore.findBySessionId(sessionId);
      if (!task) return; // Not a background task session

      let latestOutput = task.taskOutput ?? "";

      let toolCallCount = task.toolCallCount ?? 0;
      let inputTokens = task.inputTokens ?? 0;
      let outputTokens = task.outputTokens ?? 0;
      let currentActivity: string | undefined;
      let didComplete = false;

      for (const update of updates) {
        if (update.message?.role === "assistant" && update.message.content) {
          this.captureAssistantOutput(sessionId, update.message.content, update.message.isChunk);
        }

        // Count tool calls
        if (update.toolCall && update.eventType === "tool_call") {
          toolCallCount++;
          currentActivity = `Running: ${update.toolCall.title ?? update.toolCall.name}`;
        }

        // Update activity based on tool status
        if (update.toolCall && update.eventType === "tool_call_update") {
          if (update.toolCall.status === "running") {
            currentActivity = `Running: ${update.toolCall.title ?? update.toolCall.name}`;
          } else if (update.toolCall.status === "completed") {
            currentActivity = `Completed: ${update.toolCall.title ?? update.toolCall.name}`;
          }
        }

        // Extract token usage from turn_complete
        if (update.turnComplete?.usage) {
          inputTokens += update.turnComplete.usage.inputTokens ?? 0;
          outputTokens += update.turnComplete.usage.outputTokens ?? 0;
        }

        if (update.eventType === "agent_message" && update.message?.role === "assistant") {
          const message = update.message.content;
          if (typeof message === "string") {
            latestOutput = update.message.isChunk
              ? `${latestOutput}${message}`
              : message;
          }
        }

        // Mark task COMPLETED when the agent's turn finishes
        if (update.eventType === "turn_complete" || update.turnComplete) {
          didComplete = true;
          const taskOutput = this.getSessionAssistantOutput(sessionId);
          try {
            await system.backgroundTaskStore.updateStatus(task.id, "COMPLETED", {
              completedAt: new Date(),
              resultSessionId: sessionId,
            });
            await system.backgroundTaskStore.updateTaskOutput(task.id, taskOutput);
            console.log(`[BGWorker] Task ${task.id} COMPLETED via turn_complete event.`);
            this.sessionAssistantOutput.delete(sessionId);
          } catch {
            // best-effort
          }
        }
      }

      if (didComplete && task.workflowRunId && task.workflowStepName) {
        try {
          const run = await system.workflowRunStore.get(task.workflowRunId);
          const existingOutput = run?.stepOutputs?.[task.workflowStepName];
          const finalOutput = latestOutput.trim();
          if (!existingOutput && finalOutput !== "") {
            await system.workflowRunStore.updateStepOutput(task.workflowRunId, task.workflowStepName, finalOutput);
          }
        } catch {
          // best-effort
        }
      }

      if (latestOutput !== (task.taskOutput ?? "")) {
        await system.backgroundTaskStore.updateTaskOutput(task.id, latestOutput);
      }

      // Update progress in the store
      await system.backgroundTaskStore.updateProgress(task.id, {
        lastActivity: new Date(),
        currentActivity,
        toolCallCount,
        inputTokens,
        outputTokens,
      });
    } catch {
      // Ignore errors - progress tracking is best-effort
    }
  }

  private captureAssistantOutput(sessionId: string, content: string, isChunk: boolean): void {
    const current = this.sessionAssistantOutput.get(sessionId) ?? "";
    let next: string;
    if (isChunk) {
      next = current + content;
    } else if (current.length > 0) {
      next = `${current}\n${content}`;
    } else {
      next = content;
    }
    if (Buffer.byteLength(next, "utf8") > this.maxAssistantOutputBytes) {
      next = truncateUtf8Tail(next, this.maxAssistantOutputBytes);
    }
    this.sessionAssistantOutput.set(sessionId, next);
  }

  private getSessionAssistantOutput(sessionId: string): string {
    return this.sessionAssistantOutput.get(sessionId) ?? "";
  }
}

// Use globalThis to survive HMR in Next.js dev mode
const GLOBAL_KEY = "__http_session_store__";

export function getHttpSessionStore(): HttpSessionStore {
  const g = globalThis as Record<string, unknown>;
  if (!g[GLOBAL_KEY]) {
    g[GLOBAL_KEY] = new HttpSessionStore();
  }
  const store = g[GLOBAL_KEY] as HttpSessionStore;
  try {
    store.setEventBus(getRoutaSystem().eventBus);
  } catch {
    // Allow isolated tests / early boot without a RoutaSystem.
  }
  return store;
}

/**
 * Get memory usage statistics from the session store for monitoring.
 * This can be called by the memory monitoring API to include session store stats.
 */
export function getSessionStoreMemoryUsage(): ReturnType<HttpSessionStore["getMemoryUsage"]> {
  return getHttpSessionStore().getMemoryUsage();
}

/**
 * Force cleanup of the session store.
 * Can be called when memory pressure is detected.
 */
export function cleanupSessionStore(options?: { aggressive?: boolean }): number {
  return getHttpSessionStore().forceCleanup(options);
}
