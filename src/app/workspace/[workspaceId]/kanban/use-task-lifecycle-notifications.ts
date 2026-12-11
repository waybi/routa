"use client";

/**
 * Turns `kanban:task-lifecycle` SSE events into user-visible notifications.
 *
 * Three surfaces, deliberately:
 * - toast: for the user who is looking at the board right now
 * - notification center (bell): so the event survives a tab switch
 * - OS notification: only while the tab is hidden, which is exactly the case
 *   the board could not cover before (you walk away, the agent finishes, and
 *   nothing tells you)
 */

import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "@/i18n";
import { toast } from "@/client/components/toast";
import { useNotifications, type AppNotification } from "@/client/components/notification-center";
import type { KanbanTaskLifecyclePayload } from "@/client/hooks/use-kanban-events";
import { KANBAN_DETAIL_TAB_QUERY_KEY, requestKanbanDetailTab } from "./kanban-detail-tab-request";

type LifecyclePhase = KanbanTaskLifecyclePayload["phase"];

/**
 * Only states the human must act on. `needs_review` and `started` are still
 * replayed from frames persisted by older builds, so they are filtered here.
 */
const NOTIFIED_PHASES: ReadonlySet<LifecyclePhase> = new Set<LifecyclePhase>([
  "completed",
  "blocked",
  "rejected",
  "failed",
]);

/**
 * How far behind the mount time a lifecycle frame may be and still count as
 * live. Covers clock skew and a frame that lands right after a reload; a frame
 * older than this came from the fresh-load replay window and stays bell-only.
 */
const REPLAY_TOLERANCE_MS = 15_000;

function formatTitle(template: string, taskTitle: string): string {
  return template.replace("{title}", taskTitle);
}

/**
 * Deep link that opens the card on its board (read by kanban-tab's URL state).
 * Completed cards open on the completion report tab (consumed once by the detail).
 */
export function buildTaskNotificationLink(
  event: Pick<KanbanTaskLifecyclePayload, "workspaceId" | "taskId" | "boardId"> & { phase?: LifecyclePhase },
): string {
  const params = new URLSearchParams();
  if (event.boardId) params.set("boardId", event.boardId);
  params.set("taskId", event.taskId);
  if (event.phase === "completed") params.set(KANBAN_DETAIL_TAB_QUERY_KEY, "completion");
  return `/workspace/${encodeURIComponent(event.workspaceId)}/kanban?${params.toString()}`;
}

function notificationTypeFor(phase: LifecyclePhase): AppNotification["type"] {
  return phase === "failed" ? "error" : "task";
}

export interface UseTaskLifecycleNotificationsOptions {
  /** Opens the card the notification refers to. */
  onOpenTask?: (taskId: string) => void;
  /** Escape hatch for tests and for surfaces that should stay quiet. */
  enabled?: boolean;
}

export function useTaskLifecycleNotifications({
  onOpenTask,
  enabled = true,
}: UseTaskLifecycleNotificationsOptions = {}): (event: KanbanTaskLifecyclePayload) => void {
  const { t } = useTranslation();
  const { addNotification } = useNotifications();
  const onOpenTaskRef = useRef(onOpenTask);
  // Reconnects replay recent frames; dedupe so one completion notifies once.
  const seenEventKeysRef = useRef<Set<string>>(new Set());
  /**
   * A fresh page load replays up to one hour of stored frames so the bell can
   * rebuild from server truth. Those frames are history, not news: re-toasting
   * a failure the user already saw (and dismissed) turns every reload into the
   * same wall of "执行失败". Compare the frame timestamp with this mount time
   * and keep history in the bell only. 0 means "not stamped yet"; the mount
   * effect below (or the first frame, if one beats it) stamps it.
   */
  const mountedAtRef = useRef<number>(0);

  useEffect(() => {
    if (mountedAtRef.current === 0) mountedAtRef.current = Date.now();
  }, []);

  useEffect(() => {
    onOpenTaskRef.current = onOpenTask;
  }, [onOpenTask]);

  // Ask once, lazily: a permission prompt on page load is hostile, but we do
  // want the grant in place before the first long run finishes.
  useEffect(() => {
    if (!enabled) return;
    if (typeof window === "undefined" || !("Notification" in window)) return;
    if (Notification.permission !== "default") return;
    void Notification.requestPermission().catch(() => {
      // Denied or unavailable: the toast and bell still cover the in-app case.
    });
  }, [enabled]);

  return useCallback((event: KanbanTaskLifecyclePayload) => {
    if (!enabled) return;
    if (!NOTIFIED_PHASES.has(event.phase)) return;

    // The server only emits on real state changes; this key just stops an SSE
    // reconnect replaying the same frame (same timestamp) from notifying twice.
    const eventKey = `${event.taskId}:${event.phase}:${event.timestamp ?? ""}`;
    if (seenEventKeysRef.current.has(eventKey)) return;
    seenEventKeysRef.current.add(eventKey);
    if (seenEventKeysRef.current.size > 200) {
      seenEventKeysRef.current = new Set(Array.from(seenEventKeysRef.current).slice(-100));
    }

    const templates: Partial<Record<LifecyclePhase, string>> = {
      completed: t.feedback.taskCompleted,
      failed: t.feedback.taskFailed,
      blocked: t.feedback.taskBlocked,
      rejected: t.feedback.taskRejected,
    };
    const title = formatTitle(templates[event.phase] ?? t.feedback.taskCompleted, event.taskTitle);
    const description = event.lastMessagePreview;
    const openTask = () => {
      if (event.phase === "completed") requestKanbanDetailTab(event.taskId, "completion");
      onOpenTaskRef.current?.(event.taskId);
    };

    if (mountedAtRef.current === 0) mountedAtRef.current = Date.now();
    const eventAt = event.timestamp ? Date.parse(event.timestamp) : Number.NaN;
    const replayedFromHistory =
      Number.isFinite(eventAt) && eventAt < mountedAtRef.current - REPLAY_TOLERANCE_MS;

    if (event.phase === "failed") {
      if (!replayedFromHistory) {
        toast.error(title, { description, action: { label: t.feedback.openCard, onClick: openTask } });
      }
    } else if (event.phase === "completed") {
      if (!replayedFromHistory) {
        toast.success(title, { description, action: { label: t.feedback.openCard, onClick: openTask } });
      }
    } else if (!replayedFromHistory) {
      toast.info(title, { description, action: { label: t.feedback.openCard, onClick: openTask } });
    }

    addNotification({
      type: notificationTypeFor(event.phase),
      title,
      message: description ?? "",
      link: buildTaskNotificationLink(event),
      metadata: {
        taskId: event.taskId,
        boardId: event.boardId,
        sessionId: event.sessionId,
        phase: event.phase,
      },
    });

    if (
      !replayedFromHistory
      && typeof document !== "undefined"
      && document.visibilityState === "hidden"
      && typeof window !== "undefined"
      && "Notification" in window
      && Notification.permission === "granted"
    ) {
      try {
        // `tag` collapses repeats for the same card instead of stacking.
        new Notification(title, { body: description, tag: event.taskId });
      } catch {
        // Some environments expose Notification but refuse construction.
      }
    }
  }, [addNotification, enabled, t]);
}
