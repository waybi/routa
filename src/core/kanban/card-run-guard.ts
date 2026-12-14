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

export interface CardWallClockBudgetResult {
  exceeded: boolean;
  elapsedMinutes: number;
  limitMinutes: number;
  startedAtIso?: string;
  attentionReason: string;
  lastSyncError?: string;
  conclusion?: string;
}

export function evaluateCardWallClockBudget(params: {
  task: Pick<Task, "laneSessions"> | undefined;
  stage: KanbanColumnStage;
  blockedColumnId?: string;
  activeAutomationStartedAt?: Date;
  config: KanbanCardRunGuardConfig;
  now?: number;
}): CardWallClockBudgetResult {
  const { task, stage, blockedColumnId, activeAutomationStartedAt, config } = params;
  const now = params.now ?? Date.now();
  if (!config.enabled || stage === "done" || stage === "blocked") {
    return {
      exceeded: false,
      elapsedMinutes: 0,
      limitMinutes: config.wallClockLimitMinutes,
      attentionReason: WALL_CLOCK_BUDGET_ATTENTION_REASON,
    };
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
    return {
      exceeded: false,
      elapsedMinutes: 0,
      limitMinutes: config.wallClockLimitMinutes,
      attentionReason: WALL_CLOCK_BUDGET_ATTENTION_REASON,
    };
  }

  const elapsedMs = Math.max(0, now - earliestMs);
  const elapsedMinutes = Math.floor(elapsedMs / 60_000);
  if (elapsedMs < config.wallClockLimitMinutes * 60_000) {
    return {
      exceeded: false,
      elapsedMinutes,
      limitMinutes: config.wallClockLimitMinutes,
      startedAtIso: earliestIso,
      attentionReason: WALL_CLOCK_BUDGET_ATTENTION_REASON,
    };
  }

  const conclusion = `单卡墙钟限时熔断：已累计运行 ${elapsedMinutes} 分钟（上限 ${config.wallClockLimitMinutes} 分钟），自动转入 Blocked 等待人工拍板`;
  return {
    exceeded: true,
    elapsedMinutes,
    limitMinutes: config.wallClockLimitMinutes,
    startedAtIso: earliestIso,
    attentionReason: WALL_CLOCK_BUDGET_ATTENTION_REASON,
    lastSyncError: `${WALL_CLOCK_BUDGET_ATTENTION_REASON} — ${conclusion}`,
    conclusion,
  };
}
