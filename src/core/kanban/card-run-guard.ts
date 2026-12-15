/**
 * Single-card wall-clock budget and Dev rework-round circuit breaker (P1).
 *
 * Pure policy helpers evaluated by KanbanWorkflowOrchestrator:
 * - Wall-clock budget (default 120 min / 2 hours): bounds total elapsed time
 *   of a card since its first automated lane session in the current cycle.
 * - Dev rework circuit breaker (default 2 rounds): counts distinct Dev-lane
 *   stays (leaving Dev and re-entering Dev = a new round; watchdog retries
 *   within the same Dev stay collapse into 1 round).
 * - Reset boundary: any session in Blocked or a user-triggered manual_rerun
 *   starts a fresh cycle so owner intervention is never immediately re-blocked.
 */

import type { KanbanCardRunGuardConfig, KanbanColumnStage } from "../models/kanban";
import type { Task, TaskLaneSession } from "../models/task";
import {
  isEnvironmentFailureLaneSession,
  isRetryableEnvironmentFailureLaneSession,
} from "./environment-failure";
import { isUserCancelledLaneSession } from "./lane-cancel-origin";

export const WALL_CLOCK_BUDGET_ATTENTION_REASON = "attention:wall_clock_budget";
export const DEV_REWORK_LIMIT_ATTENTION_REASON = "attention:dev_rework_limit";

export function isCardRunGuardAttentionReason(reason: string | undefined): boolean {
  return reason === WALL_CLOCK_BUDGET_ATTENTION_REASON
    || reason === DEV_REWORK_LIMIT_ATTENTION_REASON;
}

/**
 * Returns the slice of `laneSessions` belonging to the current automated cycle
 * (everything strictly after the latest Blocked-column session, or starting
 * from the latest manual_rerun session, whichever is more recent).
 */
export function getCardGuardWindowSessions(
  task: Pick<Task, "laneSessions"> | undefined,
  blockedColumnId?: string,
): TaskLaneSession[] {
  const sessions = task?.laneSessions ?? [];
  if (sessions.length === 0) return [];

  let startIndex = 0;
  for (let index = sessions.length - 1; index >= 0; index -= 1) {
    const entry = sessions[index];
    if (blockedColumnId && entry.columnId === blockedColumnId) {
      startIndex = index + 1;
      break;
    }
    if (entry.recoveryReason === "manual_rerun") {
      startIndex = index;
      break;
    }
  }

  return sessions.slice(startIndex);
}

function isNonCountedDevSession(entry: TaskLaneSession): boolean {
  return isEnvironmentFailureLaneSession(entry)
    || isRetryableEnvironmentFailureLaneSession(entry)
    || isUserCancelledLaneSession(entry);
}

/**
 * Counts distinct Dev-lane rounds in the current guard window.
 *
 * Consecutive Dev sessions (e.g. a watchdog retry inside the same Dev stay)
 * collapse into a single round. Leaving Dev (a session in another column such
 * as Review) and re-entering Dev starts a new round.
 */
export function countDevReworkRounds(
  task: Pick<Task, "laneSessions"> | undefined,
  devColumnId: string,
  blockedColumnId?: string,
): number {
  const windowSessions = getCardGuardWindowSessions(task, blockedColumnId);
  let rounds = 0;
  let inDevRun = false;

  for (const entry of windowSessions) {
    if (isNonCountedDevSession(entry)) {
      continue;
    }
    if (entry.columnId === devColumnId) {
      if (!inDevRun) {
        rounds += 1;
        inDevRun = true;
      }
    } else if (entry.columnId) {
      inDevRun = false;
    }
  }

  return rounds;
}

export interface DevReworkCircuitBreakerResult {
  tripped: boolean;
  devRounds: number;
  maxDevReworkRounds: number;
  attentionReason: string;
  lastSyncError?: string;
  conclusion?: string;
}

export function evaluateDevReworkCircuitBreaker(params: {
  task: Pick<Task, "laneSessions"> | undefined;
  devColumnId: string;
  targetStage: KanbanColumnStage;
  blockedColumnId?: string;
  config: KanbanCardRunGuardConfig;
}): DevReworkCircuitBreakerResult {
  const { task, devColumnId, targetStage, blockedColumnId, config } = params;
  if (!config.enabled || targetStage !== "dev") {
    return {
      tripped: false,
      devRounds: 0,
      maxDevReworkRounds: config.maxDevReworkRounds,
      attentionReason: DEV_REWORK_LIMIT_ATTENTION_REASON,
    };
  }

  const devRounds = countDevReworkRounds(task, devColumnId, blockedColumnId);
  if (devRounds < config.maxDevReworkRounds) {
    return {
      tripped: false,
      devRounds,
      maxDevReworkRounds: config.maxDevReworkRounds,
      attentionReason: DEV_REWORK_LIMIT_ATTENTION_REASON,
    };
  }

  const conclusion = `Dev 返工轮次熔断：已在 Dev 执行 ${devRounds} 轮（上限 ${config.maxDevReworkRounds} 轮）仍未通过，自动转入 Blocked 等待人工拍板`;
  return {
    tripped: true,
    devRounds,
    maxDevReworkRounds: config.maxDevReworkRounds,
    attentionReason: DEV_REWORK_LIMIT_ATTENTION_REASON,
    lastSyncError: `${DEV_REWORK_LIMIT_ATTENTION_REASON} — ${conclusion}`,
    conclusion,
  };
}

export const DEFAULT_STEP_WALL_CLOCK_LIMIT_MINUTES = 60;
export const DEFAULT_REVIEW_STEP_WALL_CLOCK_LIMIT_MINUTES = 45;
export const DEFAULT_LARGE_CARD_WALL_CLOCK_LIMIT_MINUTES = 240;
export const DEFAULT_SOFT_WARNING_MINUTES = 10;
export const DEFAULT_REVIEW_GRACE_MINUTES = 10;
export const REVIEW_GRACE_ACTIVITY_WINDOW_MS = 120_000;
export const LARGE_CARD_RUN_GUARD_LABELS = ["size:large", "card:integration"] as const;

export interface CardWallClockBudgetResult {
  exceeded: boolean;
  elapsedMinutes: number;
  limitMinutes: number;
  startedAtIso?: string;
  attentionReason: string;
  lastSyncError?: string;
  conclusion?: string;
  /** Remaining whole-card or step budget is at or below softWarningMinutes (never trips the breaker). */
  softWarning: boolean;
  /** Review-stage overrun is still inside the grace window (active output, within reviewGraceMinutes). */
  inGraceWindow: boolean;
  stepElapsedMinutes: number;
  stepLimitMinutes: number;
  stepExceeded: boolean;
  remainingMinutes: number;
  stepRemainingMinutes: number;
}

function positiveLimitOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeMinutesOr(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function parseActivityMs(value: Date | string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function resolveCardWallClockLimitMinutes(
  task: (Pick<Task, "laneSessions"> & { labels?: string[] }) | undefined,
  config: KanbanCardRunGuardConfig,
): number {
  const isLargeCard = (task?.labels ?? []).some((label) =>
    (LARGE_CARD_RUN_GUARD_LABELS as readonly string[]).includes(label));
  return isLargeCard
    ? positiveLimitOr(config.largeCardWallClockLimitMinutes, DEFAULT_LARGE_CARD_WALL_CLOCK_LIMIT_MINUTES)
    : positiveLimitOr(config.wallClockLimitMinutes, 120);
}

export function resolveStepWallClockLimitMinutes(
  stage: KanbanColumnStage,
  config: KanbanCardRunGuardConfig,
): number {
  if (typeof config.stepWallClockLimitMinutes === "number"
    && Number.isFinite(config.stepWallClockLimitMinutes)
    && config.stepWallClockLimitMinutes > 0) {
    return config.stepWallClockLimitMinutes;
  }
  return stage === "review"
    ? DEFAULT_REVIEW_STEP_WALL_CLOCK_LIMIT_MINUTES
    : DEFAULT_STEP_WALL_CLOCK_LIMIT_MINUTES;
}

function resolveCurrentStepStart(
  windowSessions: TaskLaneSession[],
  columnId: string | undefined,
  activeAutomationStartedAt: Date | undefined,
): { ms?: number; iso?: string } {
  let picked: string | undefined;
  for (let index = windowSessions.length - 1; index >= 0; index -= 1) {
    const entry = windowSessions[index];
    if (columnId && entry.columnId !== columnId) continue;
    if (Number.isFinite(Date.parse(entry.startedAt))) {
      picked = entry.startedAt;
      break;
    }
  }
  if (!picked) {
    const last = windowSessions[windowSessions.length - 1];
    if (last && Number.isFinite(Date.parse(last.startedAt))) picked = last.startedAt;
  }
  if (!picked && activeAutomationStartedAt && Number.isFinite(activeAutomationStartedAt.getTime())) {
    picked = activeAutomationStartedAt.toISOString();
  }
  if (!picked) return {};
  const ms = Date.parse(picked);
  return Number.isFinite(ms) ? { ms, iso: picked } : {};
}

export function evaluateCardWallClockBudget(params: {
  task: (Pick<Task, "laneSessions"> & { labels?: string[]; columnId?: string }) | undefined;
  stage: KanbanColumnStage;
  blockedColumnId?: string;
  activeAutomationStartedAt?: Date;
  config: KanbanCardRunGuardConfig;
  now?: number;
  /** Latest meaningful session activity; required for the Review grace window. */
  lastActivityAt?: Date | string | number;
}): CardWallClockBudgetResult {
  const { task, stage, blockedColumnId, activeAutomationStartedAt, config } = params;
  const now = params.now ?? Date.now();
  const limitMinutes = resolveCardWallClockLimitMinutes(task, config);
  const stepLimitMinutes = resolveStepWallClockLimitMinutes(stage, config);
  const zeroResult = {
    exceeded: false,
    elapsedMinutes: 0,
    limitMinutes,
    attentionReason: WALL_CLOCK_BUDGET_ATTENTION_REASON,
    softWarning: false,
    inGraceWindow: false,
    stepElapsedMinutes: 0,
    stepLimitMinutes,
    stepExceeded: false,
    remainingMinutes: limitMinutes,
    stepRemainingMinutes: stepLimitMinutes,
  };
  if (!config.enabled || stage === "done" || stage === "blocked") {
    return zeroResult;
  }

  const windowSessions = getCardGuardWindowSessions(task, blockedColumnId);
  let earliestMs: number | undefined;
  let earliestIso: string | undefined;

  for (const entry of windowSessions) {
    const parsed = Date.parse(entry.startedAt);
    if (Number.isFinite(parsed) && (earliestMs === undefined || parsed < earliestMs)) {
      earliestMs = parsed;
      earliestIso = entry.startedAt;
    }
  }

  if (earliestMs === undefined && activeAutomationStartedAt) {
    const fallbackMs = activeAutomationStartedAt.getTime();
    if (Number.isFinite(fallbackMs)) {
      earliestMs = fallbackMs;
      earliestIso = activeAutomationStartedAt.toISOString();
    }
  }

  if (earliestMs === undefined) {
    return zeroResult;
  }

  const elapsedMs = Math.max(0, now - earliestMs);
  const elapsedMinutes = Math.floor(elapsedMs / 60_000);
  const stepStart = resolveCurrentStepStart(windowSessions, task?.columnId, activeAutomationStartedAt);
  const stepElapsedMs = stepStart.ms !== undefined ? Math.max(0, now - stepStart.ms) : 0;
  const stepElapsedMinutes = Math.floor(stepElapsedMs / 60_000);
  const cardLimitMs = limitMinutes * 60_000;
  const stepLimitMs = stepLimitMinutes * 60_000;
  const cardOver = elapsedMs >= cardLimitMs;
  const stepOver = stepElapsedMs >= stepLimitMs;
  const remainingMs = cardLimitMs - elapsedMs;
  const stepRemainingMs = stepLimitMs - stepElapsedMs;
  const softMinutes = nonNegativeMinutesOr(config.softWarningMinutes, DEFAULT_SOFT_WARNING_MINUTES);
  const graceMinutes = nonNegativeMinutesOr(config.reviewGraceMinutes, DEFAULT_REVIEW_GRACE_MINUTES);
  const base = {
    elapsedMinutes,
    limitMinutes,
    startedAtIso: earliestIso,
    attentionReason: WALL_CLOCK_BUDGET_ATTENTION_REASON,
    stepElapsedMinutes,
    stepLimitMinutes,
    stepExceeded: stepOver,
    remainingMinutes: Math.max(0, Math.floor(remainingMs / 60_000)),
    stepRemainingMinutes: Math.max(0, Math.floor(stepRemainingMs / 60_000)),
  };

  if (!cardOver && !stepOver) {
    const softWarning = remainingMs <= softMinutes * 60_000 || stepRemainingMs <= softMinutes * 60_000;
    return {
      ...base,
      exceeded: false,
      inGraceWindow: false,
      softWarning,
    };
  }

  if (stage === "review") {
    const activityMs = parseActivityMs(params.lastActivityAt);
    const overrunMs = Math.max(elapsedMs - cardLimitMs, stepElapsedMs - stepLimitMs);
    const recentlyActive = activityMs !== undefined && now - activityMs <= REVIEW_GRACE_ACTIVITY_WINDOW_MS;
    if (recentlyActive && overrunMs <= graceMinutes * 60_000) {
      return {
        ...base,
        exceeded: false,
        inGraceWindow: true,
        softWarning: false,
      };
    }
  }

  const conclusion = cardOver
    ? `单卡墙钟限时熔断：已累计运行 ${elapsedMinutes} 分钟（上限 ${limitMinutes} 分钟），自动转入 Blocked 等待人工拍板`
    : `单卡墙钟限时熔断：当前步骤已运行 ${stepElapsedMinutes} 分钟（单步上限 ${stepLimitMinutes} 分钟），自动转入 Blocked 等待人工拍板`;
  return {
    ...base,
    exceeded: true,
    inGraceWindow: false,
    softWarning: false,
    lastSyncError: `${WALL_CLOCK_BUDGET_ATTENTION_REASON} — ${conclusion}`,
    conclusion,
  };
}

/** Formats a soft-warning or grace-window notice; undefined when there is nothing to log. */
export function formatCardWallClockNotice(params: {
  taskId: string;
  sessionId?: string;
  result: CardWallClockBudgetResult;
}): string | undefined {
  const { taskId, sessionId, result } = params;
  if (result.inGraceWindow) {
    return `[WorkflowOrchestrator] card ${taskId} session ${sessionId ?? "none"} wall-clock budget in Review grace window (elapsed ${result.elapsedMinutes}/${result.limitMinutes}m, step ${result.stepElapsedMinutes}/${result.stepLimitMinutes}m)`;
  }
  if (result.softWarning) {
    return `[WorkflowOrchestrator] card ${taskId} session ${sessionId ?? "none"} wall-clock soft warning (remaining ${result.remainingMinutes}/${result.limitMinutes}m, step remaining ${result.stepRemainingMinutes}/${result.stepLimitMinutes}m)`;
  }
  return undefined;
}

/** Logs each session/state notice at most once (dedup keyed by task, session and state). */
export function logCardWallClockNotice(
  seen: Set<string>,
  params: { taskId: string; sessionId?: string; result: CardWallClockBudgetResult },
): void {
  const { taskId, sessionId, result } = params;
  const state = result.inGraceWindow ? "grace" : result.softWarning ? "soft" : undefined;
  if (!state) return;
  const key = `${taskId}:${sessionId ?? "none"}:${state}`;
  if (seen.has(key)) return;
  seen.add(key);
  const notice = formatCardWallClockNotice(params);
  if (notice) console.warn(notice);
}
