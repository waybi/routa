"use client";

/**
 * The board currently open in the Kanban tab is the single source of truth for
 * the lane provider that the global tier card edits. The Kanban tab publishes
 * the effective provider here whenever the board or its default executor
 * changes; the settings card subscribes to the same value.
 *
 * Nothing in this module names a provider: callers only ever see whatever the
 * board resolved (board.autoProviderId, else the ACP selection).
 */
import { useMemo, useSyncExternalStore } from "react";

import { loadSelectedAcpProvider } from "@/client/hooks/use-acp";

export const KANBAN_BOARD_CONTEXT_STORAGE_KEY = "routa.kanban.context.v1";
export const KANBAN_BOARD_CONTEXT_EVENT = "routa:kanban-context-change";

export interface KanbanBoardContext {
  workspaceId: string;
  boardId: string;
  boardName?: string;
  providerId: string;
  updatedAt: number;
}

function normalize(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function readKanbanBoardContext(): KanbanBoardContext | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.localStorage.getItem(KANBAN_BOARD_CONTEXT_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<KanbanBoardContext>;
    const workspaceId = normalize(parsed.workspaceId);
    const boardId = normalize(parsed.boardId);
    const providerId = normalize(parsed.providerId);
    if (!workspaceId || !boardId || !providerId) return undefined;
    return {
      workspaceId,
      boardId,
      providerId,
      ...(normalize(parsed.boardName) ? { boardName: normalize(parsed.boardName) } : {}),
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return undefined;
  }
}

/** Publish the board the Kanban tab is showing; no-op without a provider. */
export function publishKanbanBoardContext(context: {
  workspaceId: string;
  boardId: string;
  boardName?: string;
  providerId: string | null | undefined;
}): void {
  if (typeof window === "undefined") return;
  const providerId = normalize(context.providerId);
  if (!providerId) return;
  const next: KanbanBoardContext = {
    workspaceId: context.workspaceId,
    boardId: context.boardId,
    ...(context.boardName ? { boardName: context.boardName } : {}),
    providerId,
    updatedAt: Date.now(),
  };
  try {
    window.localStorage.setItem(KANBAN_BOARD_CONTEXT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Storage can fail in private mode; the in-page event still updates the card.
  }
  window.dispatchEvent(new CustomEvent(KANBAN_BOARD_CONTEXT_EVENT));
}

function parseContext(raw: string | null | undefined): KanbanBoardContext | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<KanbanBoardContext>;
    const workspaceId = normalize(parsed.workspaceId);
    const boardId = normalize(parsed.boardId);
    const providerId = normalize(parsed.providerId);
    if (!workspaceId || !boardId || !providerId) return undefined;
    return {
      workspaceId,
      boardId,
      providerId,
      ...(normalize(parsed.boardName) ? { boardName: normalize(parsed.boardName) } : {}),
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return undefined;
  }
}

/**
 * Snapshot = raw board context + ACP selection. useSyncExternalStore keeps
 * same-tab and cross-tab updates in sync without setState inside an effect.
 */
const SNAPSHOT_SEPARATOR = "\u0000";

function readRawContext(): string {
  try {
    return window.localStorage.getItem(KANBAN_BOARD_CONTEXT_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function getSnapshot(): string {
  if (typeof window === "undefined") return "";
  return `${readRawContext()}${SNAPSHOT_SEPARATOR}${loadSelectedAcpProvider() ?? ""}`;
}

function subscribe(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    // Any storage change can only matter through one of the two keys; a
    // cheap re-read is safer than coupling to another module's key constant.
    if (!event.key || event.key === KANBAN_BOARD_CONTEXT_STORAGE_KEY) onStoreChange();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(KANBAN_BOARD_CONTEXT_EVENT, onStoreChange);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(KANBAN_BOARD_CONTEXT_EVENT, onStoreChange);
  };
}

/**
 * The provider the tier card must read/write: the board currently open in the
 * Kanban tab, else the user's ACP selection (same fallback the board uses when
 * it has no stored provider). Empty until the client snapshot is available so
 * the card never fetches a stale provider from the server render.
 */
export function useKanbanBoardProvider(): {
  providerId: string | undefined;
  boardId: string | undefined;
  workspaceId: string | undefined;
  boardName: string | undefined;
  fromBoard: boolean;
} {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => "");
  const parsed = useMemo(() => {
    const separator = snapshot.indexOf(SNAPSHOT_SEPARATOR);
    const rawContext = separator >= 0 ? snapshot.slice(0, separator) : "";
    const acpProviderId = separator >= 0 ? normalize(snapshot.slice(separator + 1)) : undefined;
    const context = parseContext(rawContext);
    return { context, acpProviderId };
  }, [snapshot]);

  return {
    providerId: parsed.context?.providerId ?? parsed.acpProviderId,
    boardId: parsed.context?.boardId,
    workspaceId: parsed.context?.workspaceId,
    boardName: parsed.context?.boardName,
    fromBoard: Boolean(parsed.context?.providerId),
  };
}
