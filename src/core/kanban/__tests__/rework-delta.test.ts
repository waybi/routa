// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createTask } from "../../models/task";
import {
  markTaskLaneSessionStatus,
  recordTaskLaneReviewBaseline,
  recordTaskLaneReviewConclusion,
  upsertTaskLaneSession,
} from "../task-lane-history";
import {
  buildReworkDeltaPromptSection,
  classifyGlobalFoundationPath,
  computeReworkDelta,
  evaluateIncrementalReviewEligibility,
  findPreviousReviewBaseline,
  isGlobalFoundationPath,
  resolveGitHeadSha,
  resolveGitHeadShaSync,
  resolveReworkDeltaForTaskPrompt,
  type GitQueryRunner,
} from "../rework-delta";
import { loadSpecialistsFromDirectory } from "../../specialists/specialist-file-loader";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: "pipe" },
  ).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
});

describe("incremental review eligibility and global foundation paths", () => {
  it("requires a baseline, 1-5 changed files and no global foundation paths", () => {
    expect(evaluateIncrementalReviewEligibility({
      baseSha: "abc123",
      changedFiles: ["src/core/foo.ts", "src/core/bar.test.ts"],
    })).toEqual({ eligible: true, reasons: [] });

    expect(evaluateIncrementalReviewEligibility({
      changedFiles: ["src/core/foo.ts"],
    }).eligible).toBe(false);
    expect(evaluateIncrementalReviewEligibility({
      baseSha: "abc123",
      changedFiles: [],
    })).toEqual({ eligible: false, reasons: ["增量改动文件为空（0 个）"] });

    const six = evaluateIncrementalReviewEligibility({
      baseSha: "abc123",
      changedFiles: ["a", "b", "c", "d", "e", "f"].map((name) => `src/core/${name}.ts`),
    });
    expect(six.eligible).toBe(false);
    expect(six.reasons.join(" ")).toContain("6");
  });

  it.each([
    "src/app/api/foo/route.ts",
    "src/app/workspace/page.tsx",
    "src/app/layout.tsx",
    "src/app/globals.css",
    "tailwind.config.ts",
    "next.config.mjs",
    "package.json",
    "tsconfig.json",
    "prisma/schema.prisma",
    "drizzle/0001_init.sql",
    "src/core/db/schema/users.ts",
  ])("treats %s as a global foundation path", (filePath) => {
    expect(isGlobalFoundationPath(filePath)).toBe(true);
    expect(classifyGlobalFoundationPath(filePath)).toBeDefined();
  });

  it.each([
    "src/core/kanban/rework-delta.ts",
    "src/core/acp/session-process-cleanup.ts",
    "src/core/kanban/__tests__/rework-delta.test.ts",
  ])("keeps %s eligible for incremental re-review", (filePath) => {
    expect(isGlobalFoundationPath(filePath)).toBe(false);
  });

  it("rejects an incremental round that touches a foundation path", () => {
    const result = evaluateIncrementalReviewEligibility({
      baseSha: "abc123",
      changedFiles: ["src/core/foo.ts", "src/app/api/foo/route.ts"],
    });
    expect(result.eligible).toBe(false);
    expect(result.reasons.join(" ")).toContain("src/app/api/foo/route.ts");
  });
});

describe("computeReworkDelta", () => {
  const runner = (responses: Record<string, string | Error>): GitQueryRunner =>
    vi.fn(async (args: string[]) => {
      const key = args.join(" ");
      const response = responses[key];
      if (response instanceof Error) throw response;
      if (response !== undefined) return response;
      throw new Error(`unexpected git args: ${key}`);
    });

  it("summarises base/head, changed files, diff stat and previous rejection summary", async () => {
    const gitRunner = runner({
      "rev-parse HEAD": "head456\n",
      "diff --name-only base123 head456": "src/core/a.ts\nsrc/core/b.ts\nsrc/core/a.ts\n",
      "diff --stat base123 head456": " src/core/a.ts | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)\n",
    });
    const delta = await computeReworkDelta({
      cwd: "/tmp/worktree",
      baseSha: "base123",
      previousRejectionSummary: "上一轮退回：缺少截图证据",
      runner: gitRunner,
    });
    expect(delta).toMatchObject({
      baseSha: "base123",
      headSha: "head456",
      changedFiles: ["src/core/a.ts", "src/core/b.ts"],
      diffStat: " src/core/a.ts | 4 ++--\n 1 file changed, 2 insertions(+), 2 deletions(-)",
      previousRejectionSummary: "上一轮退回：缺少截图证据",
      eligibleForIncrementalReview: true,
      ineligibleReasons: [],
      truncated: false,
    });
    expect(gitRunner).toHaveBeenCalledWith(["rev-parse", "HEAD"], expect.objectContaining({ cwd: "/tmp/worktree" }));
  });

  it("marks more than 5 files or foundation paths as not eligible", async () => {
    const many = await computeReworkDelta({
      cwd: "/tmp/worktree",
      baseSha: "base123",
      runner: runner({
        "rev-parse HEAD": "head456",
        "diff --name-only base123 head456": ["a", "b", "c", "d", "e", "f"].map((n) => `src/core/${n}.ts`).join("\n"),
        "diff --stat base123 head456": "6 files changed",
      }),
    });
    expect(many?.eligibleForIncrementalReview).toBe(false);
    expect(many?.ineligibleReasons.join(" ")).toContain("6");

    const foundation = await computeReworkDelta({
      cwd: "/tmp/worktree",
      baseSha: "base123",
      runner: runner({
        "rev-parse HEAD": "head456",
        "diff --name-only base123 head456": "src/core/a.ts\nsrc/app/layout.tsx\n",
        "diff --stat base123 head456": "2 files changed",
      }),
    });
    expect(foundation?.eligibleForIncrementalReview).toBe(false);
    expect(foundation?.ineligibleReasons.join(" ")).toContain("src/app/layout.tsx");
  });

  it("fails safe (undefined + warning) when git errors, times out or the baseline is invalid", async () => {
    const log = vi.fn();
    const timeoutRunner: GitQueryRunner = async () => {
      throw new Error("git diff timed out after 5000ms");
    };
    const failed = await computeReworkDelta({
      cwd: "/tmp/worktree",
      baseSha: "base123",
      runner: timeoutRunner,
      log,
    });
    expect(failed).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("git query failed"));

    const badBase = vi.fn();
    expect(await computeReworkDelta({ cwd: "/tmp/worktree", baseSha: "--no-index", runner: badBase })).toBeUndefined();
    expect(await computeReworkDelta({ cwd: "", baseSha: "base123", runner: badBase })).toBeUndefined();
    expect(badBase).not.toHaveBeenCalled();
  });

  it("truncates oversized diff stats and summaries", async () => {
    const delta = await computeReworkDelta({
      cwd: "/tmp/worktree",
      baseSha: "base123",
      previousRejectionSummary: "x".repeat(3000),
      runner: runner({
        "rev-parse HEAD": "head456",
        "diff --name-only base123 head456": "src/core/a.ts",
        "diff --stat base123 head456": "y".repeat(5000),
      }),
    });
    expect(delta?.truncated).toBe(true);
    expect(delta?.diffStat.length).toBeLessThan(4200);
    expect(delta?.previousRejectionSummary?.length).toBeLessThan(2100);
  });

  it("runs read-only argument-array git queries against a real repository", async () => {
    const dir = makeTempDir("routa-rework-delta-");
    git(dir, "init", "-b", "main");
    fs.mkdirSync(path.join(dir, "src", "core"), { recursive: true });
    fs.writeFileSync(path.join(dir, "src", "core", "a.ts"), "export const a = 1;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "base");
    const baseSha = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "src", "core", "a.ts"), "export const a = 2;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "fix");
    const headSha = git(dir, "rev-parse", "HEAD");

    expect(await resolveGitHeadSha(dir)).toBe(headSha);
    expect(resolveGitHeadShaSync(dir)).toBe(headSha);
    expect(resolveGitHeadShaSync(path.join(dir, "missing-dir"), { log: () => undefined })).toBeUndefined();
    const delta = await computeReworkDelta({
      cwd: dir,
      baseSha,
      previousRejectionSummary: "fix the constant",
    });
    expect(delta).toMatchObject({
      baseSha,
      headSha,
      changedFiles: ["src/core/a.ts"],
      eligibleForIncrementalReview: true,
      previousRejectionSummary: "fix the constant",
    });
    expect(delta?.diffStat).toContain("src/core/a.ts");
    expect(await resolveGitHeadSha(path.join(dir, "missing-dir"), { log: () => undefined })).toBeUndefined();
  });
});

describe("buildReworkDeltaPromptSection", () => {
  it("returns an empty string for the first Review round or missing baseline", () => {
    expect(buildReworkDeltaPromptSection(undefined)).toBe("");
    expect(buildReworkDeltaPromptSection({
      baseSha: "base123",
      headSha: "head456",
      changedFiles: ["src/core/a.ts"],
      diffStat: "1 file changed",
      eligibleForIncrementalReview: true,
      ineligibleReasons: [],
      truncated: false,
    })).toContain("## Rework Delta");
  });

  it("renders baseline, head, files, diff stat, rejection summary and eligibility", () => {
    const section = buildReworkDeltaPromptSection({
      baseSha: "base123",
      headSha: "head456",
      changedFiles: ["src/core/a.ts", "src/core/a.test.ts"],
      diffStat: " 2 files changed, 4 insertions(+)",
      previousRejectionSummary: "缺少增量回归证据",
      eligibleForIncrementalReview: true,
      ineligibleReasons: [],
      truncated: false,
    });
    expect(section).toContain("## Rework Delta");
    expect(section).toContain("base123");
    expect(section).toContain("head456");
    expect(section).toContain("src/core/a.ts");
    expect(section).toContain("src/core/a.test.ts");
    expect(section).toContain("2 files changed, 4 insertions(+)");
    expect(section).toContain("缺少增量回归证据");
    expect(section).toContain("增量复验资格");
    expect(section).toContain("可增量复验");
    expect(section).toContain("git diff --stat");
    expect(section).toContain("上一轮退回摘要");
  });

  it("marks ineligible deltas as full re-review and includes the reasons", () => {
    const section = buildReworkDeltaPromptSection({
      baseSha: "base123",
      headSha: "head456",
      changedFiles: ["src/app/layout.tsx"],
      diffStat: "1 file changed",
      eligibleForIncrementalReview: false,
      ineligibleReasons: ["触及全局基座路径：src/app/layout.tsx"],
      truncated: false,
    });
    expect(section).toContain("需全量复验");
    expect(section).toContain("src/app/layout.tsx");
    expect(section).toContain("全量复验 verificationCommands");
  });
});

describe("Review baseline lookup and prompt resolution", () => {
  const reviewColumns = [
    { id: "dev", name: "Dev", position: 0, stage: "dev" as const },
    { id: "review", name: "Review", position: 1, stage: "review" as const },
  ];

  it("finds the latest previous Review session with reviewedHeadSha and ignores first rounds", () => {
    const task = createTask({
      id: "task-rework",
      title: "Rework review",
      objective: "Re-review only the delta",
      workspaceId: "default",
      columnId: "review",
    });
    expect(findPreviousReviewBaseline({
      task,
      boardColumns: reviewColumns,
      currentColumnId: "review",
      currentSessionId: "review-2",
    })).toBeUndefined();

    task.laneSessions = [
      {
        sessionId: "dev-1",
        columnId: "dev",
        status: "completed",
        startedAt: "2026-12-15T01:00:00.000Z",
      },
      {
        sessionId: "review-1",
        columnId: "review",
        status: "completed",
        startedAt: "2026-12-15T01:30:00.000Z",
        reviewedHeadSha: "base-sha-1",
        reviewVerdict: "NOT_APPROVED",
        reviewSummary: "上一轮退回：路由处理不完整",
      },
      {
        sessionId: "dev-2",
        columnId: "dev",
        status: "completed",
        startedAt: "2026-12-15T02:00:00.000Z",
      },
    ];
    const baseline = findPreviousReviewBaseline({
      task,
      boardColumns: reviewColumns,
      currentColumnId: "review",
      currentSessionId: "review-2",
    });
    expect(baseline).toMatchObject({
      baseSha: "base-sha-1",
      rejectionSummary: "上一轮退回：路由处理不完整",
    });
    expect(baseline?.session.sessionId).toBe("review-1");

    expect(findPreviousReviewBaseline({
      task,
      boardColumns: reviewColumns,
      currentColumnId: "dev",
      currentSessionId: "dev-3",
    })).toBeUndefined();
  });

  it("computes the delta for rework prompts and returns undefined on first review or git failure", async () => {
    const task = createTask({
      id: "task-rework-2",
      title: "Rework review",
      objective: "Re-review only the delta",
      workspaceId: "default",
      columnId: "review",
    });
    task.laneSessions = [{
      sessionId: "review-1",
      columnId: "review",
      status: "completed",
      startedAt: "2026-12-15T01:30:00.000Z",
      reviewedHeadSha: "base123",
      reviewSummary: "上一轮退回摘要",
    }];
    const runner: GitQueryRunner = async (args) => {
      const key = args.join(" ");
      if (key === "rev-parse HEAD") return "head456";
      if (key === "diff --name-only base123 head456") return "src/core/a.ts";
      if (key === "diff --stat base123 head456") return "1 file changed";
      throw new Error(key);
    };
    const delta = await resolveReworkDeltaForTaskPrompt({
      task,
      boardColumns: reviewColumns,
      currentSessionId: "review-2",
      cwd: "/tmp/worktree",
      runner,
    });
    expect(delta).toMatchObject({
      baseSha: "base123",
      headSha: "head456",
      changedFiles: ["src/core/a.ts"],
      previousRejectionSummary: "上一轮退回摘要",
      eligibleForIncrementalReview: true,
    });

    const firstRoundTask = createTask({
      id: "task-first-review",
      title: "First review",
      objective: "No rework delta",
      workspaceId: "default",
      columnId: "review",
    });
    expect(await resolveReworkDeltaForTaskPrompt({
      task: firstRoundTask,
      boardColumns: reviewColumns,
      currentSessionId: "review-1",
      cwd: "/tmp/worktree",
      runner,
    })).toBeUndefined();

    const failingDelta = await resolveReworkDeltaForTaskPrompt({
      task,
      boardColumns: reviewColumns,
      currentSessionId: "review-2",
      cwd: "/tmp/worktree",
      runner: async () => {
        throw new Error("git unavailable");
      },
      log: () => undefined,
    });
    expect(failingDelta).toBeUndefined();
  });
});

describe("task-lane-history review fields", () => {
  it("persists reviewedHeadSha/reviewVerdict/reviewSummary through upsert and status helpers", () => {
    const task = createTask({
      id: "task-history-review",
      title: "History review fields",
      objective: "Persist review metadata",
      workspaceId: "default",
      columnId: "review",
    });
    const created = upsertTaskLaneSession(task, {
      sessionId: "review-1",
      columnId: "review",
      status: "running",
      startedAt: "2026-12-15T01:00:00.000Z",
      reviewedHeadSha: "sha-on-create",
    });
    expect(created.reviewedHeadSha).toBe("sha-on-create");
    expect(recordTaskLaneReviewBaseline(task, "review-1", "sha-updated")?.reviewedHeadSha).toBe("sha-updated");
    markTaskLaneSessionStatus(task, "review-1", "completed", "2026-12-15T01:10:00.000Z", {
      verdict: "NOT_APPROVED",
      summary: "需要补齐测试",
    });
    expect(task.laneSessions[0]).toMatchObject({
      reviewedHeadSha: "sha-updated",
      reviewVerdict: "NOT_APPROVED",
      reviewSummary: "需要补齐测试",
      status: "completed",
    });
    expect(recordTaskLaneReviewConclusion(task, "review-1", "APPROVED", "通过")?.reviewVerdict).toBe("APPROVED");
    expect(recordTaskLaneReviewBaseline(task, "missing-session", "sha") ).toBeUndefined();
  });
});

describe("kanban Review prompt YAML rework rules", () => {
  const bundledRoot = path.join(process.cwd(), "resources", "specialists");
  const loadPaths: Array<[string, string, string | undefined]> = [
    ["default", bundledRoot, undefined],
    ["en", path.join(bundledRoot, "locales", "en"), "en"],
    ["zh-CN", path.join(bundledRoot, "locales", "zh-CN"), "zh-CN"],
  ];

  it.each(loadPaths)("adds Rework Delta wording to qa-frontend and review-guard while keeping hard rules (%s)", (_label, dir, locale) => {
    const specialists = loadSpecialistsFromDirectory(dir, "bundled", locale);
    for (const id of ["kanban-qa-frontend", "kanban-review-guard"]) {
      const prompt = specialists.find((entry) => entry.id === id)?.behaviorPrompt ?? "";
      expect(prompt, id).toContain("Rework Delta");
      expect(prompt, id).toContain("reviewedHeadSha");
      expect(prompt, id).toContain("可增量复验");
      expect(prompt, id).toContain("需全量复验");
      expect(prompt, id).toContain("verificationVerdict");
      expect(prompt, id).toContain("verificationCommands");
      expect(prompt, id).toContain("【评审打回 第 N 次】");
    }
  });
});
