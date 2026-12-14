import { afterEach, describe, expect, it, vi } from "vitest";
import { createKanbanBoard, type KanbanAutomationStep } from "../../models/kanban";
import { EventBus, AgentEventType } from "../../events/event-bus";
import { createTask, VerificationVerdict } from "../../models/task";
import { createInMemorySystem } from "../../routa-system";
import { resetWorkflowOrchestrator } from "../../kanban/workflow-orchestrator-singleton";
import { InMemoryKanbanBoardStore } from "../../store/kanban-board-store";
import { InMemoryTaskStore } from "../../store/task-store";
import { KanbanTools } from "../kanban-tools";
import { getHttpSessionStore } from "../../acp/http-session-store";

const isGitRepository = vi.fn();
const isBareGitRepository = vi.fn();
const getRepoDeliveryStatus = vi.fn();
const getRepoCommitChanges = vi.fn();
const getRepoRefSha = vi.fn();

vi.mock("@/core/git", () => ({
  isGitRepository: (...args: unknown[]) => isGitRepository(...args),
  isBareGitRepository: (...args: unknown[]) => isBareGitRepository(...args),
  getRepoDeliveryStatus: (...args: unknown[]) => getRepoDeliveryStatus(...args),
  isGitRepositoryAsync: async (...args: unknown[]) => isGitRepository(...args),
  isBareGitRepositoryAsync: async (...args: unknown[]) => isBareGitRepository(...args),
  getRepoDeliveryStatusAsync: async (...args: unknown[]) => getRepoDeliveryStatus(...args),
  hasBranchAuthoredCommitsOnHeadAsync: async () => false,
  getRepoCommitChanges: (...args: unknown[]) => getRepoCommitChanges(...args),
  getRepoRefSha: (...args: unknown[]) => getRepoRefSha(...args),
}));

vi.mock("@/core/git/git-utils", () => ({
  getRepoCommitChanges: (...args: unknown[]) => getRepoCommitChanges(...args),
  getRepoRefSha: (...args: unknown[]) => getRepoRefSha(...args),
}));

describe("KanbanTools", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.restoreAllMocks();
    isGitRepository.mockReset();
    isBareGitRepository.mockReset();
    getRepoDeliveryStatus.mockReset();
    getRepoCommitChanges.mockReset();
    getRepoRefSha.mockReset();
    globalThis.fetch = originalFetch;
    resetWorkflowOrchestrator();
  });
  it("creates a card on the default board when boardId is omitted", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
    });
    await boardStore.save(board);

    const result = await tools.createCard({
      workspaceId: "default",
      title: "Created without board id",
      columnId: "backlog",
    });

    expect(result.success).toBe(true);
    const tasks = await taskStore.listByWorkspace("default");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      title: "Created without board id",
      boardId: "board-1",
      columnId: "backlog",
    });
  });

  it("persists an assigned provider override on created cards", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
    });
    await boardStore.save(board);

    const result = await tools.createCard({
      workspaceId: "default",
      title: "Created with Codex",
      columnId: "backlog",
      assignedProvider: "codex",
    });

    expect(result.success).toBe(true);
    const tasks = await taskStore.listByWorkspace("default");
    expect(tasks[0]).toMatchObject({
      title: "Created with Codex",
      assignedProvider: "codex",
    });
  });

  it("persists contextSearchSpec on created cards", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
    });
    await boardStore.save(board);

    const result = await tools.createCard({
      workspaceId: "default",
      title: "Created with retrieval hints",
      columnId: "backlog",
      contextSearchSpec: {
        query: "jit context kanban",
        featureCandidates: ["kanban-workflow"],
        relatedFiles: ["src/app/workspace/[workspaceId]/kanban/kanban-card-detail.tsx"],
      },
    });

    expect(result.success).toBe(true);
    const tasks = await taskStore.listByWorkspace("default");
    expect(tasks[0]).toMatchObject({
      contextSearchSpec: {
        query: "jit context kanban",
        featureCandidates: ["kanban-workflow"],
        relatedFiles: ["src/app/workspace/[workspaceId]/kanban/kanban-card-detail.tsx"],
      },
    });
  });

  it("strips speculative backlog contextSearchSpec when the session has not inspected the repo", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);
    const sessionStore = getHttpSessionStore();

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
    });
    await boardStore.save(board);

    const sessionId = `session-backlog-no-confirm-${Date.now()}`;
    sessionStore.upsertSession({
      sessionId,
      workspaceId: "default",
      cwd: "/tmp/repo",
      createdAt: new Date().toISOString(),
    });
    sessionStore.pushNotificationToHistory(sessionId, {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        tool: "search_cards",
        kind: "task",
      },
    });

    const result = await tools.createCard({
      workspaceId: "default",
      title: "Created with speculative hints",
      columnId: "backlog",
      sessionId,
      contextSearchSpec: {
        query: "jit context kanban",
        featureCandidates: ["kanban-workflow"],
        relatedFiles: ["src/app/workspace/[workspaceId]/kanban/kanban-card-detail.tsx"],
      },
    });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      warnings: [expect.stringContaining("Ignored contextSearchSpec")],
    });

    const tasks = await taskStore.listByWorkspace("default");
    expect(tasks[0]?.contextSearchSpec).toBeUndefined();
  });

  it("persists backlog contextSearchSpec after confirmed repo inspection", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);
    const sessionStore = getHttpSessionStore();

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
    });
    await boardStore.save(board);

    const sessionId = `session-backlog-confirm-${Date.now()}`;
    sessionStore.upsertSession({
      sessionId,
      workspaceId: "default",
      cwd: "/tmp/repo",
      createdAt: new Date().toISOString(),
    });
    sessionStore.pushNotificationToHistory(sessionId, {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        kind: "bash",
        rawInput: { command: "rg --files src/app" },
      },
    });

    const result = await tools.decomposeTasks({
      workspaceId: "default",
      columnId: "backlog",
      sessionId,
      tasks: [{
        title: "Confirmed retrieval hints",
        contextSearchSpec: {
          query: "jit context kanban",
          featureCandidates: ["kanban-workflow"],
          relatedFiles: ["src/app/workspace/[workspaceId]/kanban/kanban-card-detail.tsx"],
        },
      }],
    });

    expect(result.success).toBe(true);

    const tasks = await taskStore.listByWorkspace("default");
    expect(tasks[0]).toMatchObject({
      contextSearchSpec: {
        query: "jit context kanban",
        featureCandidates: ["kanban-workflow"],
        relatedFiles: ["src/app/workspace/[workspaceId]/kanban/kanban-card-detail.tsx"],
      },
    });
  });

  it("lists cards by column on the default board when boardId is omitted", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
    });
    await boardStore.save(board);

    await tools.createCard({
      workspaceId: "default",
      title: "Backlog card",
      columnId: "backlog",
    });

    const result = await tools.listCardsByColumn("backlog", undefined, "default");

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      columnId: "backlog",
      cards: [{ title: "Backlog card" }],
    });
  });

  it("enqueues backlog automation immediately after createCard when attached to a Routa system", async () => {
    const system = createInMemorySystem();
    const tools = new KanbanTools(system.kanbanBoardStore, system.taskStore);
    tools.setEventBus(system.eventBus);
    tools.setAutomationSystem(system);

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        {
          id: "backlog",
          name: "Backlog",
          position: 0,
          stage: "backlog",
          automation: {
            enabled: true,
            transitionType: "entry",
            providerId: "claude",
            role: "CRAFTER",
            specialistId: "kanban-backlog-refiner",
            specialistName: "Backlog Refiner",
            steps: [{
              id: "step-1",
              providerId: "claude",
              role: "CRAFTER",
              specialistId: "kanban-backlog-refiner",
              specialistName: "Backlog Refiner",
            }],
          },
        },
      ],
    });
    await system.kanbanBoardStore.save(board);
    await system.kanbanBoardStore.setDefault("default", board.id);

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        result: { sessionId: "session-backlog-1" },
      }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ result: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }));
    globalThis.fetch = fetchMock as typeof fetch;

    const result = await tools.createCard({
      workspaceId: "default",
      title: "Auto-start backlog card",
      description: "Probe automation bootstrap",
      columnId: "backlog",
    });

    expect(result.success).toBe(true);
    const tasks = await system.taskStore.listByWorkspace("default");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      title: "Auto-start backlog card",
      columnId: "backlog",
      triggerSessionId: "session-backlog-1",
    });
    expect(tasks[0].sessionIds).toContain("session-backlog-1");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/acp"),
      expect.objectContaining({
        method: "POST",
      }),
    );
  });

  it("requests a handoff from the previous lane session", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "backlog", name: "Backlog", position: 0, stage: "backlog" },
        { id: "dev", name: "Dev", position: 1, stage: "dev" },
        { id: "review", name: "Review", position: 2, stage: "review" },
      ],
    });
    await boardStore.save(board);

    const task = createTask({
      id: "task-1",
      title: "Review login flow",
      objective: "Verify the login flow in review",
      workspaceId: "default",
      boardId: board.id,
      columnId: "review",
    });
    task.laneSessions = [
      {
        sessionId: "session-dev-1",
        columnId: "dev",
        columnName: "Dev",
        provider: "opencode",
        role: "DEVELOPER",
        status: "completed",
        startedAt: "2026-03-17T00:00:00.000Z",
      },
      {
        sessionId: "session-review-1",
        columnId: "review",
        columnName: "Review",
        provider: "opencode",
        role: "GATE",
        status: "running",
        startedAt: "2026-03-17T00:10:00.000Z",
      },
    ];
    await taskStore.save(task);

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    globalThis.fetch = fetchMock as typeof fetch;

    const result = await tools.requestPreviousLaneHandoff({
      taskId: task.id,
      requestType: "environment_preparation",
      request: "Start the app and share the local URL.",
      sessionId: "session-review-1",
    });

    expect(result.success).toBe(true);
    const savedTask = await taskStore.get(task.id);
    expect(savedTask?.laneHandoffs[0]).toMatchObject({
      status: "delivered",
      toSessionId: "session-dev-1",
      requestType: "environment_preparation",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("returns review to dev on a not-approved handoff and persists worktree context", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);
    const eventBus = new EventBus();
    tools.setEventBus(eventBus);

    const transitionEvents: Array<{ fromColumnId: string; toColumnId: string }> = [];
    eventBus.on("test-review-return", (event) => {
      if (event.type === AgentEventType.COLUMN_TRANSITION) {
        transitionEvents.push(event.data as { fromColumnId: string; toColumnId: string });
      }
    });

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "backlog", name: "Backlog", position: 0, stage: "backlog" },
        { id: "dev", name: "Dev", position: 1, stage: "dev" },
        { id: "review", name: "Review", position: 2, stage: "review" },
      ],
    });
    await boardStore.save(board);

    const task = createTask({
      id: "task-review-return",
      title: "Review returns to dev",
      objective: "Keep the original worktree on re-entry",
      workspaceId: "default",
      boardId: board.id,
      columnId: "review",
      worktreeId: "wt-1",
    });
    task.verificationVerdict = VerificationVerdict.NOT_APPROVED;
    task.triggerSessionId = "session-review-1";
    task.laneSessions = [
      {
        sessionId: "session-dev-1",
        worktreeId: "wt-1",
        cwd: "/tmp/worktrees/task-review-return",
        columnId: "dev",
        columnName: "Dev",
        provider: "opencode",
        role: "DEVELOPER",
        status: "completed",
        startedAt: "2026-03-17T00:00:00.000Z",
      },
      {
        sessionId: "session-review-1",
        columnId: "review",
        columnName: "Review",
        provider: "opencode",
        role: "GATE",
        status: "running",
        startedAt: "2026-03-17T00:10:00.000Z",
      },
    ];
    await taskStore.save(task);

    globalThis.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;

    const result = await tools.requestPreviousLaneHandoff({
      taskId: task.id,
      requestType: "runtime_context",
      request: "Reuse the existing app process and share the URL.",
      sessionId: "session-review-1",
    });

    expect(result.success).toBe(true);
    const savedTask = await taskStore.get(task.id);
    expect(savedTask).toMatchObject({
      columnId: "dev",
      status: "IN_PROGRESS",
      worktreeId: "wt-1",
      triggerSessionId: undefined,
    });
    expect(savedTask?.laneHandoffs[0]).toMatchObject({
      status: "delivered",
      worktreeId: "wt-1",
      cwd: "/tmp/worktrees/task-review-return",
      toColumnId: "dev",
    });
    expect(transitionEvents).toEqual([
      expect.objectContaining({
        fromColumnId: "review",
        toColumnId: "dev",
      }),
    ]);
  });

  it("submits a lane handoff response back to the requesting session", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const task = createTask({
      id: "task-2",
      title: "Prepare review environment",
      objective: "Support review with runtime context",
      workspaceId: "default",
      boardId: "board-1",
      columnId: "review",
    });
    task.laneHandoffs = [
      {
        id: "handoff-1",
        fromSessionId: "session-review-1",
        toSessionId: "session-dev-1",
        fromColumnId: "review",
        toColumnId: "dev",
        requestType: "runtime_context",
        request: "Seed demo data and confirm the route.",
        status: "delivered",
        requestedAt: "2026-03-17T00:00:00.000Z",
      },
    ];
    await taskStore.save(task);

    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ result: {} }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }));
    globalThis.fetch = fetchMock as typeof fetch;

    const result = await tools.submitLaneHandoff({
      taskId: task.id,
      handoffId: "handoff-1",
      status: "completed",
      summary: "Service is running on http://127.0.0.1:3000 with seeded demo data.",
      sessionId: "session-dev-1",
    });

    expect(result.success).toBe(true);
    const savedTask = await taskStore.get(task.id);
    expect(savedTask?.laneHandoffs[0]).toMatchObject({
      status: "completed",
      responseSummary: "Service is running on http://127.0.0.1:3000 with seeded demo data.",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("records a deterministic failed handoff when the previous session is unavailable", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "backlog", name: "Backlog", position: 0, stage: "backlog" },
        { id: "dev", name: "Dev", position: 1, stage: "dev" },
        { id: "review", name: "Review", position: 2, stage: "review" },
      ],
    });
    await boardStore.save(board);

    const task = createTask({
      id: "task-3",
      title: "Review signup flow",
      objective: "Review signup flow in review",
      workspaceId: "default",
      boardId: board.id,
      columnId: "review",
    });
    task.laneSessions = [
      {
        sessionId: "session-dev-1",
        columnId: "dev",
        columnName: "Dev",
        provider: "opencode",
        role: "DEVELOPER",
        status: "completed",
        startedAt: "2026-03-17T00:00:00.000Z",
      },
      {
        sessionId: "session-review-1",
        columnId: "review",
        columnName: "Review",
        provider: "opencode",
        role: "GATE",
        status: "running",
        startedAt: "2026-03-17T00:10:00.000Z",
      },
    ];
    await taskStore.save(task);

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      body: null,
      arrayBuffer: async () => new ArrayBuffer(0),
    } as unknown as Response) as typeof fetch;

    const result = await tools.requestPreviousLaneHandoff({
      taskId: task.id,
      requestType: "runtime_context",
      request: "Share the seeded test account and local URL.",
      sessionId: "session-review-1",
    });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({
      status: "failed",
      targetSessionId: "session-dev-1",
    });

    const savedTask = await taskStore.get(task.id);
    expect(savedTask?.laneHandoffs[0]).toMatchObject({
      status: "failed",
      respondedAt: expect.any(String),
    });
    expect(savedTask?.laneHandoffs[0].responseSummary).toContain("Unable to deliver handoff request");
  });

  /** Card in `columnId` whose trigger session runs the first of that lane's steps. */
  async function seedPendingLaneCard(columnId: string, title: string, steps: Array<Record<string, string>>) {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);
    const board = createKanbanBoard({
      id: "board-multistep-1", workspaceId: "default", name: "Default Board", isDefault: true,
      columns: ["backlog", "todo", "dev", "done", "blocked"].map((id, position) => ({
        id, name: id[0].toUpperCase() + id.slice(1), position, stage: id as "todo",
        ...(id === columnId ? { automation: { enabled: true, steps: steps as unknown as KanbanAutomationStep[] } } : {}),
      })),
    });
    await boardStore.save(board);
    const first = steps[0];
    const task = createTask({
      id: "task-multistep-1", title, objective: title, workspaceId: "default", boardId: board.id, columnId,
      triggerSessionId: `session-${columnId}-1`, assignedProvider: "codex", assignedRole: "CRAFTER",
      assignedSpecialistId: first.specialistId, assignedSpecialistName: first.specialistName,
    });
    task.laneSessions = [{
      sessionId: `session-${columnId}-1`, columnId, stepId: first.id, stepIndex: 0, stepName: first.specialistName,
      provider: "codex", role: "CRAFTER", specialistId: first.specialistId, specialistName: first.specialistName,
      status: "running", startedAt: "2026-03-18T00:00:00.000Z",
    }];
    await taskStore.save(task);
    return { tools, taskStore, task };
  }

  it("blocks cross-column moves while the current lane still has a later automation step pending", async () => {
    const { tools, taskStore, task } = await seedPendingLaneCard("todo", "Run todo pipeline", [
      { id: "step-1", providerId: "codex", role: "CRAFTER", specialistId: "kanban-todo-orchestrator", specialistName: "Todo Orchestrator" },
      { id: "step-2", role: "GATE", specialistId: "gate", specialistName: "Verifier" },
    ]);

    const result = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "dev",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Todo Orchestrator");
    expect(result.error).toContain("Verifier");

    const savedTask = await taskStore.get(task.id);
    expect(savedTask).toMatchObject({
      columnId: "todo",
      triggerSessionId: "session-todo-1",
    });
  });

  it("lets a Done card with pending steps move to blocked but not to todo (card 60f276e0)", async () => {
    const { tools, taskStore, task } = await seedPendingLaneCard("done", "Push failed", [
      { id: "step-1", role: "CRAFTER", specialistId: "kanban-done-pusher", specialistName: "推送员" },
      { id: "step-2", role: "CRAFTER", specialistId: "kanban-done-reporter", specialistName: "完成汇报员" },
    ]);

    const toTodo = await tools.moveCard({ cardId: task.id, targetColumnId: "todo" });
    expect(toTodo.success).toBe(false);
    expect(toTodo.error).toContain("Cannot move");
    expect((await taskStore.get(task.id))?.columnId).toBe("done");

    const toBlocked = await tools.moveCard({ cardId: task.id, targetColumnId: "blocked" });
    expect(toBlocked.success).toBe(true);
    expect((await taskStore.get(task.id))?.columnId).toBe("blocked");
  });

  it("rejects description updates from dev onward and tells the agent to use comment", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-1",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "backlog", name: "Backlog", position: 0, stage: "backlog" },
        { id: "todo", name: "Todo", position: 1, stage: "todo" },
        { id: "dev", name: "Dev", position: 2, stage: "dev" },
      ],
    });
    await boardStore.save(board);

    await taskStore.save(createTask({
      id: "task-dev-1",
      title: "Frozen story",
      objective: "Original description",
      workspaceId: "default",
      boardId: board.id,
      columnId: "dev",
    }));

    const result = await tools.updateCard({
      cardId: "task-dev-1",
      description: "Rewrite the story in dev",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("description is frozen");
    expect(result.error).toContain("comment field instead");
  });

  it("blocks moving a backlog card into todo when canonical YAML is missing", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-contract-gate",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "backlog", name: "Backlog", position: 0, stage: "backlog" },
        {
          id: "todo",
          name: "Todo",
          position: 1,
          stage: "todo",
          automation: {
            enabled: true,
            contractRules: {
              requireCanonicalStory: true,
              loopBreakerThreshold: 2,
            },
          },
        },
      ],
    });
    await boardStore.save(board);

    const task = createTask({
      id: "task-contract-move",
      title: "Missing canonical contract",
      objective: "Only prose here",
      workspaceId: "default",
      boardId: board.id,
      columnId: "backlog",
    });
    await taskStore.save(task);

    const result = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "todo",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("Canonical story YAML is missing");

    const savedTask = await taskStore.get(task.id);
    expect(savedTask?.columnId).toBe("backlog");
    expect(savedTask?.comments.at(-1)?.body).toContain("Contract gate blocked:");
  });

  it("blocks move_card when generic transition gates are missing", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-transition-gates",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "review", name: "Review", position: 0, stage: "review" },
        {
          id: "done",
          name: "Done",
          position: 1,
          stage: "done",
          automation: {
            enabled: true,
            requiredChecklist: ["browser smoke"],
            requiredHumanApproval: true,
            validatorCommand: "npm test",
            gateMode: "blocking",
          },
        },
      ],
    });
    await boardStore.save(board);

    const task = createTask({
      id: "task-transition-gates",
      title: "Needs release evidence",
      objective: "Move only when gates are satisfied",
      workspaceId: "default",
      boardId: board.id,
      columnId: "review",
    });
    await taskStore.save(task);

    const result = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "done",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('Cannot move task to "Done"');
    expect(result.error).toContain("missing required checklist items: browser smoke");
    expect(result.error).toContain("missing required human approval verdict");
    expect(result.error).toContain("missing passing validator evidence for: npm test");
    expect((await taskStore.get(task.id))?.columnId).toBe("review");
  });

  it("allows warning-mode move_card transition gates and records an audit comment", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-transition-warning",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "review", name: "Review", position: 0, stage: "review" },
        {
          id: "done",
          name: "Done",
          position: 1,
          stage: "done",
          automation: {
            enabled: true,
            requiredHumanApproval: true,
            gateMode: "warning",
          },
        },
      ],
    });
    await boardStore.save(board);

    const task = createTask({
      id: "task-transition-warning",
      title: "Warn on release evidence",
      objective: "Move while leaving an audit warning",
      workspaceId: "default",
      boardId: board.id,
      columnId: "review",
    });
    await taskStore.save(task);

    const result = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "done",
    });

    expect(result.success).toBe(true);
    const savedTask = await taskStore.get(task.id);
    expect(savedTask?.columnId).toBe("done");
    expect(savedTask?.comments.at(-1)?.body).toBe(
      'Transition gate warning for "Done": missing required human approval verdict.',
    );
  });

  it("breaks the contract retry loop after repeated invalid description updates", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-contract-update",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "backlog", name: "Backlog", position: 0, stage: "backlog" },
        {
          id: "todo",
          name: "Todo",
          position: 1,
          stage: "todo",
          automation: {
            enabled: true,
            contractRules: {
              requireCanonicalStory: true,
              loopBreakerThreshold: 2,
            },
          },
        },
      ],
    });
    await boardStore.save(board);

    const task = createTask({
      id: "task-contract-update",
      title: "Malformed canonical contract",
      objective: "Initial prose",
      workspaceId: "default",
      boardId: board.id,
      columnId: "backlog",
    });
    await taskStore.save(task);

    const first = await tools.updateCard({
      cardId: task.id,
      description: "```yaml\nstory: [broken\n```",
      sessionId: "session-contract-1",
    });
    expect(first.success).toBe(false);

    const second = await tools.updateCard({
      cardId: task.id,
      description: "```yaml\nstory: [broken-again\n```",
      sessionId: "session-contract-2",
    });
    expect(second.success).toBe(false);
    expect(second.error).toContain("canonical story YAML is invalid");

    const savedTask = await taskStore.get(task.id);
    expect(savedTask?.labels).toContain("contract-gate-blocked");
    expect(savedTask?.lastSyncError).toContain("Stopped automatic retries for \"Todo\"");
    expect(savedTask?.comments.filter((entry) => entry.body.startsWith("Contract gate blocked:"))).toHaveLength(2);
  });

  it("blocks dev to review moves without committed changes and records the reason on the task", async () => {
    const system = createInMemorySystem();
    const tools = new KanbanTools(system.kanbanBoardStore, system.taskStore);
    tools.setAutomationSystem(system);

    const board = createKanbanBoard({
      id: "board-review-gate",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "backlog", name: "Backlog", position: 0, stage: "backlog" },
        { id: "todo", name: "Todo", position: 1, stage: "todo" },
        { id: "dev", name: "Dev", position: 2, stage: "dev" },
        {
          id: "review",
          name: "Review",
          position: 3,
          stage: "review",
          automation: {
            enabled: true,
            deliveryRules: {
              requireCommittedChanges: true,
              requireCleanWorktree: true,
            },
          },
        },
      ],
    });
    await system.kanbanBoardStore.save(board);

    const task = createTask({
      id: "task-review-gate",
      title: "Need a commit before review",
      objective: "Implement the feature and request review",
      workspaceId: "default",
      boardId: board.id,
      columnId: "dev",
      triggerSessionId: "session-dev-gate",
      codebaseIds: ["codebase-1"],
    });
    await system.taskStore.save(task);

    vi.spyOn(system.codebaseStore, "get").mockResolvedValue({
      id: "codebase-1",
      workspaceId: "default",
      repoPath: "/repo/project",
      branch: "main",
      label: "project",
      sourceType: "github",
      sourceUrl: "https://github.com/acme/project",
      isDefault: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    isGitRepository.mockReturnValue(true);
    isBareGitRepository.mockReturnValue(false);
    getRepoDeliveryStatus.mockReturnValue({
      branch: "feature/task-review-gate",
      baseBranch: "main",
      baseRef: "origin/main",
      status: {
        clean: true,
        ahead: 0,
        behind: 0,
        modified: 0,
        untracked: 0,
      },
      commitsSinceBase: 0,
      hasCommitsSinceBase: false,
      hasUncommittedChanges: false,
      remoteUrl: "git@github.com:acme/project.git",
      isGitHubRepo: true,
      canCreatePullRequest: true,
    });

    const result = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "review",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("no committed changes detected");

    const savedTask = await system.taskStore.get(task.id);
    expect(savedTask?.columnId).toBe("dev");
    expect(savedTask?.comments.at(-1)?.body).toContain("Move blocked:");
    expect(savedTask?.comments.at(-1)?.body).toContain("no committed changes detected");
  });

  it("captures delivery commit evidence when move_card advances a task to review", async () => {
    const system = createInMemorySystem();
    const tools = new KanbanTools(system.kanbanBoardStore, system.taskStore);
    tools.setAutomationSystem(system);

    const board = createKanbanBoard({
      id: "board-delivery-snapshot",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "dev", name: "Dev", position: 0, stage: "dev" },
        {
          id: "review",
          name: "Review",
          position: 1,
          stage: "review",
          automation: {
            enabled: true,
            deliveryRules: {
              requireCommittedChanges: true,
              requireCleanWorktree: true,
            },
          },
        },
      ],
    });
    await system.kanbanBoardStore.save(board);

    const task = createTask({
      id: "task-delivery-snapshot",
      title: "Capture delivered commit",
      objective: "Keep the commit visible after PR merge",
      workspaceId: "default",
      boardId: board.id,
      columnId: "dev",
      codebaseIds: ["codebase-1"],
    });
    await system.taskStore.save(task);

    vi.spyOn(system.codebaseStore, "get").mockResolvedValue({
      id: "codebase-1",
      workspaceId: "default",
      repoPath: "/repo/project",
      branch: "main",
      label: "project",
      sourceType: "github",
      sourceUrl: "https://github.com/acme/project",
      isDefault: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    isGitRepository.mockReturnValue(true);
    isBareGitRepository.mockReturnValue(false);
    getRepoDeliveryStatus.mockReturnValue({
      branch: "feature/task-delivery-snapshot",
      baseBranch: "main",
      baseRef: "origin/main",
      status: {
        clean: true,
        ahead: 1,
        behind: 0,
        modified: 0,
        untracked: 0,
      },
      commitsSinceBase: 1,
      hasCommitsSinceBase: true,
      hasUncommittedChanges: false,
      remoteUrl: "git@github.com:acme/project.git",
      isGitHubRepo: true,
      canCreatePullRequest: true,
    });
    getRepoRefSha.mockImplementation((_repoPath: string, ref: string) => {
      if (ref === "origin/main") return "base-sha";
      if (ref === "HEAD") return "head-sha";
      return null;
    });
    getRepoCommitChanges.mockReturnValue([{
      sha: "head-sha",
      shortSha: "head123",
      summary: "implement kanban delivery",
      authorName: "Routa",
      authoredAt: "2026-04-09T00:00:00.000Z",
      additions: 4,
      deletions: 1,
    }]);

    const result = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "review",
    });

    expect(result.success).toBe(true);
    const savedTask = await system.taskStore.get(task.id);
    expect(savedTask?.deliverySnapshot).toMatchObject({
      repoPath: "/repo/project",
      baseRef: "origin/main",
      baseSha: "base-sha",
      headSha: "head-sha",
      source: "review_transition",
      commits: [{
        sha: "head-sha",
        summary: "implement kanban delivery",
      }],
    });
  });

  it("blocks review to done moves with uncommitted changes", async () => {
    const system = createInMemorySystem();
    const tools = new KanbanTools(system.kanbanBoardStore, system.taskStore);
    tools.setAutomationSystem(system);

    const board = createKanbanBoard({
      id: "board-done-gate",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "backlog", name: "Backlog", position: 0, stage: "backlog" },
        { id: "todo", name: "Todo", position: 1, stage: "todo" },
        { id: "dev", name: "Dev", position: 2, stage: "dev" },
        { id: "review", name: "Review", position: 3, stage: "review" },
        {
          id: "done",
          name: "Done",
          position: 4,
          stage: "done",
          automation: {
            enabled: true,
            deliveryRules: {
              requireCommittedChanges: true,
              requireCleanWorktree: true,
              requirePullRequestReady: true,
            },
          },
        },
      ],
    });
    await system.kanbanBoardStore.save(board);

    const task = createTask({
      id: "task-done-gate",
      title: "Need clean working tree before done",
      objective: "Ship the feature cleanly",
      workspaceId: "default",
      boardId: board.id,
      columnId: "review",
      triggerSessionId: "session-review-gate",
      codebaseIds: ["codebase-1"],
    });
    await system.taskStore.save(task);

    vi.spyOn(system.codebaseStore, "get").mockResolvedValue({
      id: "codebase-1",
      workspaceId: "default",
      repoPath: "/repo/project",
      branch: "main",
      label: "project",
      sourceType: "github",
      sourceUrl: "https://github.com/acme/project",
      isDefault: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as never);

    isGitRepository.mockReturnValue(true);
    isBareGitRepository.mockReturnValue(false);
    getRepoDeliveryStatus.mockReturnValue({
      branch: "feature/task-done-gate",
      baseBranch: "main",
      baseRef: "origin/main",
      status: {
        clean: false,
        ahead: 1,
        behind: 0,
        modified: 2,
        untracked: 1,
      },
      commitsSinceBase: 1,
      hasCommitsSinceBase: true,
      hasUncommittedChanges: true,
      remoteUrl: "git@github.com:acme/project.git",
      isGitHubRepo: true,
      canCreatePullRequest: true,
    });

    const result = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "done",
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain("uncommitted changes");
    expect(result.error).toContain("before marking the task done");

    const savedTask = await system.taskStore.get(task.id);
    expect(savedTask?.columnId).toBe("review");
  });

  it("appends update_card comment notes without rewriting the story description", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const task = createTask({
      id: "task-review-1",
      title: "Review note trail",
      objective: "Stable story body",
      comment: "Initial note",
      workspaceId: "default",
      columnId: "review",
    });
    await taskStore.save(task);

    const result = await tools.updateCard({
      cardId: task.id,
      comment: "Second note",
      agentId: "agent-review-1",
      sessionId: "session-review-1",
    });

    expect(result.success).toBe(true);
    const saved = await taskStore.get(task.id);
    expect(saved?.objective).toBe("Stable story body");
    expect(saved?.comment).toBe("Initial note\n\nSecond note");
    expect(saved?.comments).toHaveLength(2);
    expect(saved?.comments.map((entry) => entry.body)).toEqual(["Initial note", "Second note"]);
    expect(saved?.comments[1]?.source).toBe("update_card");
    expect(saved?.comments[1]?.agentId).toBe("agent-review-1");
    expect(saved?.comments[1]?.sessionId).toBe("session-review-1");
    // update_card returns a lightweight ack, never the card itself: echoing
    // append-only comments re-injects the whole history into the agent context.
    expect(result.data).toEqual({
      id: task.id,
      updatedFields: ["comment"],
      updatedAt: expect.any(Date),
    });
  });

  it("backfills legacy concatenated comments into multiple notes before appending", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const task = createTask({
      id: "task-review-legacy",
      title: "Legacy note trail",
      objective: "Stable story body",
      comment: "Initial note\n\nSecond note",
      comments: [],
      workspaceId: "default",
      columnId: "review",
    });
    await taskStore.save(task);

    const result = await tools.updateCard({
      cardId: task.id,
      comment: "Third note",
    });

    expect(result.success).toBe(true);
    const saved = await taskStore.get(task.id);
    expect(saved?.comments.map((entry) => entry.body)).toEqual([
      "Initial note\n\nSecond note",
      "Third note",
    ]);
  });
});

describe("KanbanTools.deleteCard dependency cleanup", () => {
  it("cleans structured dependencies and flags YAML mentions on referrers", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const deleted = createTask({
      id: "dep-card-to-delete",
      title: "Prerequisite card",
      objective: "Will be deleted",
      workspaceId: "default",
    });
    const structuralReferrer = createTask({
      id: "dep-structural-referrer",
      title: "Structural referrer",
      objective: "No YAML mention",
      workspaceId: "default",
      dependencies: ["dep-card-to-delete"],
    });
    const yamlReferrer = createTask({
      id: "dep-yaml-referrer",
      title: "YAML referrer",
      objective: "depends_on:\n  - \"dep-card-to-delete\"",
      workspaceId: "default",
    });
    await taskStore.save(deleted);
    await taskStore.save(structuralReferrer);
    await taskStore.save(yamlReferrer);

    const result = await tools.deleteCard("dep-card-to-delete");

    expect(result.success).toBe(true);
    const data = result.data as {
      dependencyCleanup: {
        structuralReferrerIds: string[];
        yamlMentionTaskIds: string[];
        updatedTaskIds: string[];
      };
      warning?: string;
    };
    expect(data.dependencyCleanup.structuralReferrerIds).toEqual(["dep-structural-referrer"]);
    expect(data.dependencyCleanup.yamlMentionTaskIds).toEqual(["dep-yaml-referrer"]);
    expect(data.warning).toContain("dep-yaml-referrer");

    expect(await taskStore.get("dep-card-to-delete")).toBeFalsy();
    const structural = await taskStore.get("dep-structural-referrer");
    expect(structural?.dependencies).toEqual([]);
    expect(structural?.comment).toContain("dep-card-to-delete");
    const yaml = await taskStore.get("dep-yaml-referrer");
    expect(yaml?.objective).toBe("depends_on:\n  - \"dep-card-to-delete\"");
    expect(yaml?.comment).toContain("canonical YAML");
  });

  // ─── Write-tool ack contract ──────────────────────────────────────────
  // Write tools must not echo the card: comments are append-only, so echoing
  // re-injects the accumulated history into the calling agent's LLM context on
  // every write. Shape is mirrored by the Rust MCP projection in
  // crates/routa-server/src/api/mcp_routes/tool_executor/events_kanban.rs.
  // See docs/exec-plans/active/kanban-write-tool-ack-returns.md.

  it("returns a lightweight ack from update_card instead of echoing the card", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const fatComment = "prior review note\n\n".repeat(500);
    const task = createTask({
      id: "task-ack-update",
      title: "Comment-heavy card",
      objective: "Stable story body",
      comment: fatComment,
      workspaceId: "default",
      columnId: "review",
    });
    await taskStore.save(task);

    const result = await tools.updateCard({
      cardId: task.id,
      comment: "New note",
      priority: "high",
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      id: "task-ack-update",
      updatedFields: ["comment", "priority"],
      updatedAt: expect.any(Date),
    });

    // The accumulated comment history must not leak back through the result.
    const serialized = JSON.stringify(result.data);
    expect(serialized).not.toContain("prior review note");
    expect(serialized.length).toBeLessThan(1024);

    // Persistence is unaffected.
    const saved = await taskStore.get(task.id);
    expect(saved?.comment).toContain("prior review note");
    expect(saved?.comment).toContain("New note");
    expect(saved?.priority).toBe("high");
  });

  it("reports only the fields that update_card actually changed", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const task = createTask({
      id: "task-ack-fields",
      title: "Backlog card",
      objective: "Original body",
      workspaceId: "default",
      columnId: "backlog",
    });
    await taskStore.save(task);

    const result = await tools.updateCard({
      cardId: task.id,
      title: "Renamed card",
      labels: ["urgent"],
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      id: "task-ack-fields",
      updatedFields: ["title", "labels"],
      updatedAt: expect.any(Date),
    });
  });

  it("returns a lightweight ack from move_card instead of echoing the card", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-ack-move",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "backlog", name: "Backlog", position: 0, stage: "backlog" },
        { id: "todo", name: "Todo", position: 1, stage: "todo" },
      ],
    });
    await boardStore.save(board);

    const fatComment = "prior review note\n\n".repeat(500);
    const task = createTask({
      id: "task-ack-move",
      title: "Comment-heavy card",
      objective: "Story body",
      comment: fatComment,
      workspaceId: "default",
      boardId: board.id,
      columnId: "backlog",
    });
    await taskStore.save(task);

    const result = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "todo",
      position: 3,
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      id: "task-ack-move",
      columnId: "todo",
      position: 3,
      status: expect.any(String),
    });

    const serialized = JSON.stringify(result.data);
    expect(serialized).not.toContain("prior review note");
    expect(serialized.length).toBeLessThan(1024);

    const saved = await taskStore.get(task.id);
    expect(saved?.columnId).toBe("todo");
  });

  it("rejects move_card from a stale sessionId that does not own the card lease", async () => {
    const boardStore = new InMemoryKanbanBoardStore();
    const taskStore = new InMemoryTaskStore();
    const tools = new KanbanTools(boardStore, taskStore);

    const board = createKanbanBoard({
      id: "board-lease",
      workspaceId: "default",
      name: "Default Board",
      isDefault: true,
      columns: [
        { id: "dev", name: "Dev", position: 0, stage: "dev" },
        { id: "review", name: "Review", position: 1, stage: "review" },
        { id: "done", name: "Done", position: 2, stage: "done" },
      ],
    });
    await boardStore.save(board);

    const task = createTask({
      id: "task-lease",
      title: "Lease fenced card",
      objective: "Only active session can move card",
      workspaceId: "default",
      boardId: board.id,
      columnId: "dev",
      triggerSessionId: "session-dev-2",
    });
    task.laneSessions = [
      {
        sessionId: "session-dev-1",
        columnId: "dev",
        status: "timed_out",
        startedAt: "2026-04-09T00:00:00.000Z",
        completedAt: "2026-04-09T00:10:00.000Z",
      },
      {
        sessionId: "session-dev-2",
        columnId: "dev",
        status: "running",
        startedAt: "2026-04-09T00:11:00.000Z",
      },
    ];
    await taskStore.save(task);

    const staleAttempt = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "review",
      sessionId: "session-dev-1",
    });
    expect(staleAttempt.success).toBe(false);
    expect(staleAttempt.error).toContain("Stale session");
    expect((await taskStore.get(task.id))?.columnId).toBe("dev");

    const activeAttempt = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "review",
      sessionId: "session-dev-2",
    });
    expect(activeAttempt.success).toBe(true);
    expect((await taskStore.get(task.id))?.columnId).toBe("review");

    // When triggerSessionId is unset, an ended/different-column lane session is also rejected.
    const endedAttempt = await tools.moveCard({
      cardId: task.id,
      targetColumnId: "done",
      sessionId: "session-dev-1",
    });
    expect(endedAttempt.success).toBe(false);
    expect(endedAttempt.error).toContain("Stale session");
    expect((await taskStore.get(task.id))?.columnId).toBe("review");
  });
});
