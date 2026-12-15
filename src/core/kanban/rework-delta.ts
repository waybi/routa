/**
 * Rework Delta for re-review rounds.
 *
 * When a card comes back to Review after a rejection, the Review prompt gets
 * the diff against the HEAD the previous Review round started from
 * (`reviewedHeadSha`), the changed file list, `git diff --stat`, the previous
 * rejection summary and an incremental-re-review eligibility decision.
 * First Review rounds (no previous baseline) produce no section.
 *
 * Git queries are read-only, argument-array based, time-boxed and fail safe:
 * any error or timeout returns undefined / empty results and never blocks the
 * card flow.
 */

import { execFile, spawnSync } from "node:child_process";

import type { KanbanColumn } from "../models/kanban";
import type { Task, TaskLaneSession } from "../models/task";

export const REWORK_DELTA_MAX_CHANGED_FILES = 5;
export const DEFAULT_REWORK_GIT_TIMEOUT_MS = 5_000;
export const REWORK_DELTA_MAX_DIFF_STAT_CHARS = 4_000;
export const REWORK_DELTA_MAX_SUMMARY_CHARS = 2_000;
export const REWORK_DELTA_MAX_PROMPT_FILES = 50;

export const REWORK_DELTA_LOG_PREFIX = "[ReworkDelta]";

export interface GlobalFoundationPathRule {
  label: string;
  pattern: RegExp;
}

/** Paths that affect every route/theme/build: re-review must stay full-scope there. */
export const REWORK_DELTA_GLOBAL_FOUNDATION_PATTERNS: GlobalFoundationPathRule[] = [
  { label: "路由", pattern: /^(?:src\/)?(?:app|pages)\/(?:.*\/)?(?:page|layout|route|template|loading|error|not-found|middleware)\.(?:tsx?|jsx?|mdx)$/i },
  { label: "路由", pattern: /^(?:src\/)?(?:routes?|router|middleware)\.(?:tsx?|jsx?)$/i },
  { label: "路由", pattern: /^(?:src\/)?(?:routes?|router)\//i },
  { label: "布局", pattern: /(?:^|\/)(?:layout|template)\.(?:tsx?|jsx?)$/i },
  { label: "全局样式", pattern: /(?:^|\/)(?:globals?|global)\.(?:css|scss|sass|less|styl)$/i },
  { label: "全局样式", pattern: /(?:^|\/)(?:tailwind|postcss)\.config\.(?:ts|js|cjs|mjs)$/i },
  { label: "全局样式", pattern: /^(?:src\/)?(?:styles|theme)\/(?:globals?|theme|tokens?)[^/]*\.(?:css|scss|ts|tsx|js)$/i },
  { label: "构建配置", pattern: /^(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|tsconfig[^/]*\.json|next\.config\.(?:ts|js|mjs|cjs)|vite\.config\.(?:ts|js|mjs|cjs)|vitest\.config\.(?:ts|js|mjs|cjs)|eslint\.config\.(?:ts|js|mjs|cjs)|\.eslintrc[^/]*|Dockerfile|docker-compose[^/]*\.ya?ml|\.github\/.*)$/i },
  { label: "构建配置", pattern: /^(?:apps|packages|crates)\/[^/]+\/(?:package\.json|Cargo\.toml|tsconfig[^/]*\.json)$/i },
  { label: "schema", pattern: /(?:^|\/)(?:schema\.prisma|schema\.(?:ts|js|sql|graphql|gql)|.*\.sql)$/i },
  { label: "schema", pattern: /^(?:prisma|drizzle|migrations?)\//i },
  { label: "schema", pattern: /^(?:src\/core\/db\/)?schema\//i },
];

export function normalizeChangedFilePath(filePath: string): string {
  return filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

export function classifyGlobalFoundationPath(filePath: string): string | undefined {
  const normalized = normalizeChangedFilePath(filePath);
  if (!normalized) return undefined;
  return REWORK_DELTA_GLOBAL_FOUNDATION_PATTERNS.find((rule) => rule.pattern.test(normalized))?.label;
}

export function isGlobalFoundationPath(filePath: string): boolean {
  return classifyGlobalFoundationPath(filePath) !== undefined;
}

export interface IncrementalReviewEligibility {
  eligible: boolean;
  reasons: string[];
}

export function evaluateIncrementalReviewEligibility(params: {
  baseSha?: string;
  changedFiles: string[];
}): IncrementalReviewEligibility {
  const reasons: string[] = [];
  const baseSha = params.baseSha?.trim();
  if (!baseSha) reasons.push("缺少上一轮评审基准 reviewedHeadSha");
  const changedFiles = [...new Set(params.changedFiles.map(normalizeChangedFilePath).filter(Boolean))];
  if (baseSha) {
    if (changedFiles.length === 0) {
      reasons.push("增量改动文件为空（0 个）");
    } else if (changedFiles.length > REWORK_DELTA_MAX_CHANGED_FILES) {
      reasons.push(`增量改动文件 ${changedFiles.length} 个，超过上限 ${REWORK_DELTA_MAX_CHANGED_FILES} 个`);
    }
  }
  const foundationHits = changedFiles.filter(isGlobalFoundationPath);
  if (foundationHits.length > 0) {
    reasons.push(`触及全局基座路径：${foundationHits.slice(0, 8).join(", ")}${foundationHits.length > 8 ? " ..." : ""}`);
  }
  return { eligible: reasons.length === 0, reasons };
}

export interface ReworkDelta {
  baseSha: string;
  headSha: string;
  changedFiles: string[];
  diffStat: string;
  previousRejectionSummary?: string;
  eligibleForIncrementalReview: boolean;
  ineligibleReasons: string[];
  truncated: boolean;
}

export type GitQueryRunner = (
  args: string[],
  options: { cwd: string; timeoutMs: number },
) => Promise<string>;

export function runReadOnlyGitQuery(
  args: string[],
  options: { cwd: string; timeoutMs: number },
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: 1024 * 1024,
        encoding: "utf8",
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || "").trim() || error.message));
          return;
        }
        resolve(String(stdout ?? ""));
      },
    );
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function firstLine(value: string): string {
  return value.split(/\r?\n/, 1)[0]?.trim() ?? "";
}

function truncateText(value: string, maxChars: number): { text: string; truncated: boolean } {
  if (value.length <= maxChars) return { text: value, truncated: false };
  return { text: `${value.slice(0, maxChars)}\n... (truncated)`, truncated: true };
}

/** Reads `git rev-parse HEAD`; returns undefined on any error/timeout and only warns. */
export async function resolveGitHeadSha(
  cwd: string | undefined,
  options?: {
    runner?: GitQueryRunner;
    timeoutMs?: number;
    log?: (line: string) => void;
  },
): Promise<string | undefined> {
  const dir = cwd?.trim();
  if (!dir) return undefined;
  const runner = options?.runner ?? runReadOnlyGitQuery;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REWORK_GIT_TIMEOUT_MS;
  const log = options?.log ?? ((line: string) => console.warn(line));
  try {
    const stdout = await runner(["rev-parse", "HEAD"], { cwd: dir, timeoutMs });
    const sha = firstLine(stdout);
    return sha.length > 0 ? sha : undefined;
  } catch (error) {
    log(`${REWORK_DELTA_LOG_PREFIX} failed to read HEAD in ${dir}: ${errorMessage(error)}`);
    return undefined;
  }
}

/**
 * Synchronous HEAD lookup for the session-start path: it runs before the
 * agent is spawned so an immediate completion event cannot race a baseline
 * write that is still awaiting git. Read-only, argument array, time-boxed,
 * fail safe.
 */
export function resolveGitHeadShaSync(
  cwd: string | undefined,
  options?: { timeoutMs?: number; log?: (line: string) => void },
): string | undefined {
  const dir = cwd?.trim();
  if (!dir) return undefined;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REWORK_GIT_TIMEOUT_MS;
  const log = options?.log ?? ((line: string) => console.warn(line));
  try {
    const result = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
    });
    if (result.error || result.status !== 0) {
      log(`${REWORK_DELTA_LOG_PREFIX} failed to read HEAD in ${dir}: ${result.error?.message ?? result.stderr ?? `exit ${result.status}`}`);
      return undefined;
    }
    const sha = firstLine(result.stdout ?? "");
    return sha.length > 0 ? sha : undefined;
  } catch (error) {
    log(`${REWORK_DELTA_LOG_PREFIX} failed to read HEAD in ${dir}: ${errorMessage(error)}`);
    return undefined;
  }
}

function isSafeGitRevision(value: string): boolean {
  if (value.length === 0 || value.startsWith("-")) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return true;
}

export async function computeReworkDelta(params: {
  cwd: string | undefined;
  baseSha?: string;
  previousRejectionSummary?: string;
  runner?: GitQueryRunner;
  timeoutMs?: number;
  log?: (line: string) => void;
}): Promise<ReworkDelta | undefined> {
  const cwd = params.cwd?.trim();
  const baseSha = params.baseSha?.trim();
  if (!cwd || !baseSha || !isSafeGitRevision(baseSha)) return undefined;
  const runner = params.runner ?? runReadOnlyGitQuery;
  const timeoutMs = params.timeoutMs ?? DEFAULT_REWORK_GIT_TIMEOUT_MS;
  const log = params.log ?? ((line: string) => console.warn(line));
  try {
    const headSha = firstLine(await runner(["rev-parse", "HEAD"], { cwd, timeoutMs }));
    if (!headSha) return undefined;
    const nameOnlyOut = await runner(["diff", "--name-only", baseSha, headSha], { cwd, timeoutMs });
    const statOut = await runner(["diff", "--stat", baseSha, headSha], { cwd, timeoutMs });
    const changedFiles = [...new Set(
      nameOnlyOut
        .split(/\r?\n/)
        .map(normalizeChangedFilePath)
        .filter(Boolean),
    )];
    const eligibility = evaluateIncrementalReviewEligibility({ baseSha, changedFiles });
    const rawStat = statOut.trimEnd();
    const stat = truncateText(rawStat, REWORK_DELTA_MAX_DIFF_STAT_CHARS);
    const summaryRaw = params.previousRejectionSummary?.trim();
    const summary = summaryRaw ? truncateText(summaryRaw, REWORK_DELTA_MAX_SUMMARY_CHARS) : undefined;
    return {
      baseSha,
      headSha,
      changedFiles,
      diffStat: stat.text,
      previousRejectionSummary: summary?.text,
      eligibleForIncrementalReview: eligibility.eligible,
      ineligibleReasons: eligibility.reasons,
      truncated: stat.truncated || Boolean(summary?.truncated),
    };
  } catch (error) {
    log(`${REWORK_DELTA_LOG_PREFIX} git query failed in ${cwd}: ${errorMessage(error)}`);
    return undefined;
  }
}

/** Formats the prompt section; returns "" for the first Review round or missing baseline. */
export function buildReworkDeltaPromptSection(delta: ReworkDelta | undefined): string {
  if (!delta || !delta.baseSha?.trim() || !delta.headSha?.trim()) return "";
  const shownFiles = delta.changedFiles.slice(0, REWORK_DELTA_MAX_PROMPT_FILES);
  const eligibility = delta.eligibleForIncrementalReview
    ? "可增量复验（qualified for incremental re-review）"
    : `需全量复验（not eligible for incremental re-review）：${delta.ineligibleReasons.join("；") || "未满足增量资格"}`;
  const lines: string[] = [
    "## Rework Delta",
    "",
    `- 上一轮评审基准 reviewedHeadSha: \`${delta.baseSha}\``,
    `- 当前 HEAD: \`${delta.headSha}\``,
    `- 增量复验资格: ${eligibility}`,
    `- 改动文件清单（${delta.changedFiles.length} 个）:`,
    ...(shownFiles.length > 0 ? shownFiles.map((file) => `  - \`${file}\``) : ["  - (none)"]),
  ];
  if (delta.changedFiles.length > shownFiles.length) {
    lines.push(`  - ... 另有 ${delta.changedFiles.length - shownFiles.length} 个文件未展开`);
  }
  lines.push(
    "",
    "上一轮退回摘要:",
    delta.previousRejectionSummary?.trim() || "(none recorded)",
    "",
    "git diff --stat:",
    "```",
    delta.diffStat.trim() || "(empty)",
    "```",
    "",
    delta.eligibleForIncrementalReview
      ? "复验口径：按上面的增量改动文件与受影响证据做增量复验，未受影响的模块不要重复全量重跑；原有审核、挡卡与结论写入硬规则不变。"
      : "复验口径：不满足增量复验资格，请按原有规则全量复验 verificationCommands 与全部验收项。",
  );
  return lines.join("\n");
}

export interface PreviousReviewBaseline {
  session: TaskLaneSession;
  baseSha: string;
  rejectionSummary?: string;
}

function reviewColumnIds(boardColumns: KanbanColumn[] | undefined, currentColumnId: string | undefined): Set<string> {
  const ids = new Set<string>();
  if (currentColumnId) ids.add(currentColumnId);
  for (const column of boardColumns ?? []) {
    if (column.stage === "review") ids.add(column.id);
  }
  if (ids.size === 0) ids.add("review");
  return ids;
}

export function isReviewPromptStage(
  boardColumns: KanbanColumn[] | undefined,
  currentColumnId: string | undefined,
): boolean {
  if (!currentColumnId) return false;
  const column = boardColumns?.find((entry) => entry.id === currentColumnId);
  if (column) return column.stage === "review";
  return currentColumnId === "review";
}

/** Finds the latest previous Review session that recorded a reviewedHeadSha baseline. */
export function findPreviousReviewBaseline(params: {
  task: Pick<Task, "laneSessions"> & { verificationReport?: string };
  boardColumns?: KanbanColumn[];
  currentColumnId?: string;
  currentSessionId?: string;
}): PreviousReviewBaseline | undefined {
  const { task, boardColumns, currentColumnId, currentSessionId } = params;
  if (!isReviewPromptStage(boardColumns, currentColumnId)) return undefined;
  const columnIds = reviewColumnIds(boardColumns, currentColumnId);
  const sessions = task.laneSessions ?? [];
  for (let index = sessions.length - 1; index >= 0; index -= 1) {
    const entry = sessions[index];
    if (currentSessionId && entry.sessionId === currentSessionId) continue;
    if (!entry.columnId || !columnIds.has(entry.columnId)) continue;
    const baseSha = entry.reviewedHeadSha?.trim();
    if (!baseSha) continue;
    const rejectionSummary = entry.reviewSummary?.trim()
      || (entry.reviewVerdict ? `上一轮评审结论: ${entry.reviewVerdict}` : undefined)
      || task.verificationReport?.trim()
      || undefined;
    return { session: entry, baseSha, rejectionSummary };
  }
  return undefined;
}

/** Resolves Rework Delta for the current Review prompt; undefined on first Review or failure. */
export async function resolveReworkDeltaForTaskPrompt(params: {
  task: Pick<Task, "laneSessions" | "columnId" | "verificationReport" | "jitContextSnapshot" | "deliverySnapshot">;
  boardColumns?: KanbanColumn[];
  currentSessionId?: string;
  cwd?: string;
  runner?: GitQueryRunner;
  timeoutMs?: number;
  log?: (line: string) => void;
}): Promise<ReworkDelta | undefined> {
  try {
    const baseline = findPreviousReviewBaseline({
      task: params.task,
      boardColumns: params.boardColumns,
      currentColumnId: params.task.columnId,
      currentSessionId: params.currentSessionId,
    });
    if (!baseline) return undefined;
    const cwd = params.cwd?.trim()
      || baseline.session.cwd?.trim()
      || params.task.deliverySnapshot?.worktreePath?.trim()
      || params.task.deliverySnapshot?.repoPath?.trim()
      || params.task.jitContextSnapshot?.repoPath?.trim();
    if (!cwd) return undefined;
    return await computeReworkDelta({
      cwd,
      baseSha: baseline.baseSha,
      previousRejectionSummary: baseline.rejectionSummary,
      runner: params.runner,
      timeoutMs: params.timeoutMs,
      log: params.log,
    });
  } catch (error) {
    (params.log ?? ((line: string) => console.warn(line)))(
      `${REWORK_DELTA_LOG_PREFIX} failed to resolve rework delta: ${errorMessage(error)}`,
    );
    return undefined;
  }
}
