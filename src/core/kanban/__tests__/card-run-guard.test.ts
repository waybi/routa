// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { getHttpSessionStore } from "../../acp/http-session-store";
import { AgentEventType, EventBus, type AgentEvent } from "../../events/event-bus";
import { createKanbanBoard } from "../../models/kanban";
import { createTask, TaskStatus } from "../../models/task";
import { InMemoryKanbanBoardStore } from "../../store/kanban-board-store";
import { InMemoryTaskStore } from "../../store/task-store";
import { BLOCKED_RESOLVER_SPECIALIST_ID } from "../auto-resolution-record";
import { evaluateBlockedResolverGuard } from "../blocked-resolver-guard";
import { getDefaultKanbanCardRunGuard } from "../board-session-supervision";
import {
  countDevReworkRounds,
  DEV_REWORK_LIMIT_ATTENTION_REASON,
  evaluateCardWallClockBudget,
  evaluateDevReworkCircuitBreaker,
  WALL_CLOCK_BUDGET_ATTENTION_REASON,
} from "../card-run-guard";
import { getTaskLaneSession } from "../task-lane-history";
import { KanbanWorkflowOrchestrator } from "../workflow-orchestrator";

const MINUTE_MS = 60_000;

function makeBoard(id = "board-guard-1") {
  return createKanbanBoard({
    id,
    workspaceId: "default",
    name: "Guard Board",
    isDefault: true,
    columns: [
      { id: "todo", name: "Todo", stage: "todo", position: 0 },
      {
        id: "dev",
        name: "Dev",
        stage: "dev",
        position: 1,
        automation: {
          enabled: true,
          providerId: "codex",
          role: "DEVELOPER",
          transitionType: "entry",
        },
      },
      {
        id: "review",
        name: "Review",
        stage: "review",
        position: 2,
        automation: {
          enabled: true,
          providerId: "claude",
          role: "GATE",
          specialistId: "kanban-qa-frontend",
          specialistName: "QA Frontend",
          transitionType: "entry",
        },
      },
      { id: "done", name: "Done", stage: "done", position: 3 },
      { id: "blocked", name: "Blocked", stage: "blocked", position: 4 },
    ],
  });
}

describe("card-run-guard pure policy", () => {
  it("collapses consecutive Dev retries into one round and ignores environment failures", () => {
    const now = Date.now();
    const task = createTask({
      id: "task-dev-rounds",
      title: "Dev round counting",
      objective: "Count distinct Dev stays accurately",
      workspaceId: "default",
      boardId: "board-1",
      columnId: "dev",
    });
    task.laneSessions = [
      { sessionId: "dev-1a", columnId: "dev", status: "timed_out", startedAt: new Date(now - 50 * MINUTE_MS).toISOString() },
      { sessionId: "dev-1b", columnId: "dev", status: "completed", startedAt: new Date(now - 40 * MINUTE_MS).toISOString() },
      { sessionId: "rev-1", columnId: "review", status: "completed", startedAt: new Date(now - 30 * MINUTE_MS).toISOString() },
      {
        sessionId: "dev-env",
        columnId: "dev",
        status: "failed",
        recoveryReason: "environment_failure",
        startedAt: new Date(now - 25 * MINUTE_MS).toISOString(),
      },
      { sessionId: "dev-2", columnId: "dev", status: "completed", startedAt: new Date(now - 20 * MINUTE_MS).toISOString() },
      { sessionId: "rev-2", columnId: "review", status: "completed", startedAt: new Date(now - 10 * MINUTE_MS).toISOString() },
    ];

    expect(countDevReworkRounds(task, "dev", "blocked")).toBe(2);

    const decision = evaluateDevReworkCircuitBreaker({
      task,
      devColumnId: "dev",
      targetStage: "dev",
      blockedColumnId: "blocked",
      config: getDefaultKanbanCardRunGuard(),
    });
    expect(decision.tripped).toBe(true);
    expect(decision.devRounds).toBe(2);
    expect(decision.attentionReason).toBe(DEV_REWORK_LIMIT_ATTENTION_REASON);
  });

  it("resets Dev rework count and wall-clock start after a Blocked stay or manual_rerun", () => {
    const now = Date.now();
    const task = createTask({
      id: "task-reset",
      title: "Reset after Blocked",
      objective: "Owner rescue starts a fresh guard window",
      workspaceId: "default",
      boardId: "board-1",
      columnId: "dev",
    });
    task.laneSessions = [
      { sessionId: "dev-1", columnId: "dev", status: "completed", startedAt: new Date(now - 180 * MINUTE_MS).toISOString() },
      { sessionId: "rev-1", columnId: "review", status: "completed", startedAt: new Date(now - 150 * MINUTE_MS).toISOString() },
      { sessionId: "dev-2", columnId: "dev", status: "completed", startedAt: new Date(now - 130 * MINUTE_MS).toISOString() },
      { sessionId: "blk-1", columnId: "blocked", status: "completed", startedAt: new Date(now - 15 * MINUTE_MS).toISOString() },
      { sessionId: "dev-3", columnId: "dev", status: "completed", startedAt: new Date(now - 10 * MINUTE_MS).toISOString() },
    ];

    expect(countDevReworkRounds(task, "dev", "blocked")).toBe(1);

    const wallClock = evaluateCardWallClockBudget({
      task,
      stage: "dev",
      blockedColumnId: "blocked",
      config: getDefaultKanbanCardRunGuard(),
      now,
    });
    expect(wallClock.exceeded).toBe(false);
    expect(wallClock.elapsedMinutes).toBe(10);
  });

  it("exempts Done and Blocked stages from wall-clock budget", () => {
    const now = Date.now();
    const task = createTask({
      id: "task-exempt",
      title: "Done stage exempt",
      objective: "Do not trip wall-clock in Done or Blocked",
      workspaceId: "default",
      boardId: "board-1",
      columnId: "done",
    });
    task.laneSessions = [
      { sessionId: "dev-1", columnId: "dev", status: "completed", startedAt: new Date(now - 200 * MINUTE_MS).toISOString() },
    ];

    expect(evaluateCardWallClockBudget({
      task,
      stage: "done",
      blockedColumnId: "blocked",
      config: getDefaultKanbanCardRunGuard(),
      now,
    }).exceeded).toBe(false);
    expect(evaluateCardWallClockBudget({
      task,
      stage: "blocked",
      blockedColumnId: "blocked",
      config: getDefaultKanbanCardRunGuard(),
      now,
    }).exceeded).toBe(false);
  });

  it("blocks Blocked Resolver auto-start when a card was tripped by card-run-guard", () => {
    const board = makeBoard("board-guard-resolver");
    const task = createTask({
      id: "task-resolver-stop",
      title: "Tripped card",
      objective: "Stay in Blocked for owner",
      workspaceId: "default",
      boardId: board.id,
      columnId: "blocked",
      status: TaskStatus.BLOCKED,
      lastSyncError: `${WALL_CLOCK_BUDGET_ATTENTION_REASON} — 单卡墙钟限时熔断`,
    });

    const decision = evaluateBlockedResolverGuard({
      task,
      board,
      specialistId: BLOCKED_RESOLVER_SPECIALIST_ID,
    });
    expect(decision.gate).toBe("card-run-guard");
  });
});

describe("KanbanWorkflowOrchestrator P1 guards", () => {
  it("moves a card to Blocked on the 3rd Dev entry after 2 Dev rounds without starting Dev", async () => {
    const eventBus = new EventBus();
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const createSession = vi.fn().mockResolvedValue("session-dev-3");
    const board = makeBoard("board-rework-breaker");
    await boardStore.save(board);

    const now = Date.now();
    const task = createTask({
      id: "task-rework-breaker",
      title: "Repeated review rejection",
      objective: "Auto-block after 2 Dev rounds",
      workspaceId: "default",
      boardId: board.id,
      columnId: "dev",
      status: TaskStatus.IN_PROGRESS,
    });
    task.laneSessions = [
      { sessionId: "dev-1", columnId: "dev", status: "completed", startedAt: new Date(now - 40 * MINUTE_MS).toISOString() },
      { sessionId: "rev-1", columnId: "review", status: "completed", startedAt: new Date(now - 30 * MINUTE_MS).toISOString() },
      { sessionId: "dev-2", columnId: "dev", status: "completed", startedAt: new Date(now - 20 * MINUTE_MS).toISOString() },
      { sessionId: "rev-2", columnId: "review", status: "completed", startedAt: new Date(now - 5 * MINUTE_MS).toISOString() },
    ];
    await taskStore.save(task);

    const transitions: AgentEvent[] = [];
    eventBus.on("rework-observer", (event) => {
      if (event.type === AgentEventType.COLUMN_TRANSITION) transitions.push(event);
    });

    const orchestrator = new KanbanWorkflowOrchestrator(eventBus, boardStore, taskStore, createSession);
    orchestrator.start();

    await orchestrator.processColumnTransition({
      cardId: task.id,
      cardTitle: task.title,
      boardId: board.id,
      workspaceId: "default",
      fromColumnId: "review",
      toColumnId: "dev",
    });

    expect(createSession).not.toHaveBeenCalled();
    const saved = await taskStore.get(task.id);
    expect(saved?.columnId).toBe("blocked");
    expect(saved?.status).toBe(TaskStatus.BLOCKED);
    expect(saved?.lastSyncError).toContain(DEV_REWORK_LIMIT_ATTENTION_REASON);
    expect(saved?.attentionResolution).toMatchObject({
      category: "needs_owner",
      conclusion: expect.stringContaining("Dev 返工轮次熔断"),
    });
    expect(transitions).toEqual([
      expect.objectContaining({
        data: expect.objectContaining({
          cardId: task.id,
          fromColumnId: "dev",
          toColumnId: "blocked",
        }),
      }),
    ]);
    orchestrator.stop();
  });

  it("kills an active session and moves the card to Blocked when the 2-hour wall-clock budget expires", async () => {
    const eventBus = new EventBus();
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const killSession = vi.fn().mockResolvedValue(undefined);
    const cleanupCardSession = vi.fn();
    const board = makeBoard("board-wall-clock");
    await boardStore.save(board);

    const now = Date.now();
    const task = createTask({
      id: "task-wall-clock",
      title: "Long-running active card",
      objective: "Stop active card once wall-clock hits 120 minutes",
      workspaceId: "default",
      boardId: board.id,
      columnId: "dev",
      status: TaskStatus.IN_PROGRESS,
    });
    // First lane session started 125 minutes ago; current Dev session is still actively outputting.
    task.laneSessions = [
      { sessionId: "todo-1", columnId: "todo", status: "completed", startedAt: new Date(now - 125 * MINUTE_MS).toISOString() },
    ];
    await taskStore.save(task);

    const createSession = vi.fn().mockImplementation(async () => {
      const current = await taskStore.get(task.id);
      if (current) {
        current.triggerSessionId = "session-dev-active";
        current.laneSessions.push({
          sessionId: "session-dev-active",
          columnId: "dev",
          status: "running",
          startedAt: new Date(now - 5 * MINUTE_MS).toISOString(),
        });
        await taskStore.save(current);
      }
      // Fresh activity 10 seconds ago (would NOT trigger inactivity watchdog).
      getHttpSessionStore().upsertSession({
        sessionId: "session-dev-active",
        workspaceId: "default",
        provider: "codex",
        cwd: "/tmp",
        createdAt: new Date(now - 10_000).toISOString(),
      });
      return "session-dev-active";
    });

    const timeouts: AgentEvent[] = [];
    eventBus.on("wall-clock-observer", (event) => {
      if (event.type === AgentEventType.AGENT_TIMEOUT) timeouts.push(event);
    });

    const orchestrator = new KanbanWorkflowOrchestrator(eventBus, boardStore, taskStore, createSession, killSession);
    orchestrator.setCleanupCardSession(cleanupCardSession);
    orchestrator.setResolveDevSessionSupervision(async () => ({
      mode: "watchdog_retry",
      inactivityTimeoutMinutes: 30,
      maxRecoveryAttempts: 2,
      completionRequirement: "turn_complete",
    }));
    // First disable guard briefly to let the active session start, then enable 120-min guard for the scan.
    let guardEnabled = false;
    orchestrator.setResolveCardRunGuard(async () => ({
      enabled: guardEnabled,
      wallClockLimitMinutes: 120,
      maxDevReworkRounds: 2,
    }));
    orchestrator.start();

    await orchestrator.processColumnTransition({
      cardId: task.id,
      cardTitle: task.title,
      boardId: board.id,
      workspaceId: "default",
      fromColumnId: "todo",
      toColumnId: "dev",
    });
    expect(createSession).toHaveBeenCalledTimes(1);

    guardEnabled = true;
    await (orchestrator as unknown as { scanForInactiveSessions: () => Promise<void> }).scanForInactiveSessions();

    expect(killSession).toHaveBeenCalledWith("session-dev-active");
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(cleanupCardSession).toHaveBeenCalledWith(task.id);
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0].data).toMatchObject({
      sessionId: "session-dev-active",
      wallClockBudgetExceeded: true,
    });

    const saved = await taskStore.get(task.id);
    expect(saved?.columnId).toBe("blocked");
    expect(saved?.status).toBe(TaskStatus.BLOCKED);
    expect(saved?.triggerSessionId).toBeUndefined();
    expect(saved?.lastSyncError).toContain(WALL_CLOCK_BUDGET_ATTENTION_REASON);
    expect(saved?.attentionResolution).toMatchObject({
      category: "needs_owner",
      conclusion: expect.stringContaining("单卡墙钟限时熔断"),
    });
    expect(getTaskLaneSession(saved!, "session-dev-active")).toMatchObject({
      status: "timed_out",
      recoveryReason: "wall_clock_budget",
    });
    expect(orchestrator.getAutomationForCard(task.id)).toBeUndefined();
    orchestrator.stop();
  });

  it("blocks column transition into Review if the card already exceeded its wall-clock budget", async () => {
    const eventBus = new EventBus();
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const createSession = vi.fn().mockResolvedValue("session-review-1");
    const board = makeBoard("board-wall-clock-transition");
    await boardStore.save(board);

    const now = Date.now();
    const task = createTask({
      id: "task-wall-clock-transition",
      title: "Over-budget card entering Review",
      objective: "Route to Blocked instead of starting Review",
      workspaceId: "default",
      boardId: board.id,
      columnId: "review",
      status: TaskStatus.REVIEW_REQUIRED,
    });
    task.laneSessions = [
      { sessionId: "dev-1", columnId: "dev", status: "completed", startedAt: new Date(now - 130 * MINUTE_MS).toISOString() },
    ];
    await taskStore.save(task);

    const orchestrator = new KanbanWorkflowOrchestrator(eventBus, boardStore, taskStore, createSession);
    orchestrator.start();

    await orchestrator.processColumnTransition({
      cardId: task.id,
      cardTitle: task.title,
      boardId: board.id,
      workspaceId: "default",
      fromColumnId: "dev",
      toColumnId: "review",
    });

    expect(createSession).not.toHaveBeenCalled();
    const saved = await taskStore.get(task.id);
    expect(saved?.columnId).toBe("blocked");
    expect(saved?.status).toBe(TaskStatus.BLOCKED);
    expect(saved?.lastSyncError).toContain(WALL_CLOCK_BUDGET_ATTENTION_REASON);
    orchestrator.stop();
  });
});
