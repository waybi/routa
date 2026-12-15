/**
 * Process-group cleanup and residual-process sweep for Kanban card sessions.
 *
 * - `signalProcessTree` / `terminateProcessTree`: on POSIX, signal the process
 *   group (`-pid`) first with SIGTERM, wait the grace period, then SIGKILL;
 *   fall back to the single pid when the group signal fails. ESRCH means the
 *   process already exited. `pid <= 0`, the current server pid and
 *   `protectedPids` never receive a signal. Windows degrades to single-pid kill.
 * - `buildSessionProcessEnv`: injects ROUTA_SESSION_ID for every session and
 *   ROUTA_CARD_ID / ROUTA_PID_DIR for card automation sessions.
 * - `sweepResidualCardProcesses`: after `killSession`, sweeps `.pid` files in
 *   ROUTA_PID_DIR first, then processes whose cwd/command points at the card's
 *   validated exclusive worktree. Never matches broad keywords (bun/node/main
 *   repo), never signals the current server, protected pids, main repo paths or
 *   the live 4310/3000 services. Failures only warn and never throw.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parsePsEtime } from "./acp-orphan-reaper";

export const DEFAULT_PROCESS_KILL_GRACE_MS = 5_000;
export const DEFAULT_PID_DIR_ROOT = "/tmp/routa-pids";
export const PROTECTED_SERVICE_PORTS = [4310, 3000] as const;
export const SESSION_CLEANUP_LOG_PREFIX = "[SessionProcessCleanup]";
export const TEST_OS_CALL_BLOCKED_MESSAGE =
  "real OS process calls (ps/lsof/kill) are disabled in unit test environment; inject an explicit mock";

export type ProcessSignalName = "SIGTERM" | "SIGKILL";

export interface CleanupProcessInfo {
  pid: number;
  ppid?: number;
  pgid?: number;
  elapsedSeconds?: number;
  command: string;
  /** Working directory when the process listing can provide it. */
  cwd?: string;
}

function isEsrch(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "ESRCH");
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function isUnitTestRuntime(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VITEST) || env.NODE_ENV === "test";
}

/** A unit test may only reach process.kill after explicitly mocking it (vi.spyOn). */
function isProcessKillExplicitlyMocked(): boolean {
  const kill = process.kill as unknown as { _isMockFunction?: boolean; mock?: unknown };
  return Boolean(kill?._isMockFunction || kill?.mock);
}

function defaultKill(pid: number, signal: ProcessSignalName): void {
  if (isUnitTestRuntime() && !isProcessKillExplicitlyMocked()) {
    throw new Error(TEST_OS_CALL_BLOCKED_MESSAGE);
  }
  process.kill(pid, signal);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SignalProcessTreeOptions {
  platform?: NodeJS.Platform;
  selfPid?: number;
  protectedPids?: Iterable<number>;
  kill?: (pid: number, signal: ProcessSignalName) => void;
  log?: (line: string) => void;
}

export function isProcessPidProtected(pid: number, options?: Pick<SignalProcessTreeOptions, "selfPid" | "protectedPids">): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return true;
  const selfPid = options?.selfPid ?? process.pid;
  if (pid === selfPid) return true;
  for (const protectedPid of options?.protectedPids ?? []) {
    if (protectedPid === pid) return true;
  }
  return false;
}

/** One-shot signal: POSIX group `-pid` first, single pid fallback, ESRCH tolerated. */
export function signalProcessTree(
  pid: number,
  signal: ProcessSignalName,
  options: SignalProcessTreeOptions = {},
): boolean {
  if (isProcessPidProtected(pid, options)) return false;
  const kill = options.kill ?? defaultKill;
  const platform = options.platform ?? process.platform;

  if (platform !== "win32") {
    try {
      kill(-pid, signal);
      return true;
    } catch (error) {
      if (!isEsrch(error)) {
        options.log?.(
          `${SESSION_CLEANUP_LOG_PREFIX} group ${signal} pid=-${pid} failed (${errorMessage(error)}); trying pid ${pid}`,
        );
      }
    }
  }

  try {
    kill(pid, signal);
    return true;
  } catch (error) {
    if (!isEsrch(error)) {
      options.log?.(
        `${SESSION_CLEANUP_LOG_PREFIX} ${signal} pid=${pid} failed: ${errorMessage(error)}`,
      );
    }
    return false;
  }
}

export interface TerminateProcessTreeOptions extends SignalProcessTreeOptions {
  graceMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface TerminateProcessTreeResult {
  signaled: boolean;
  escalated: boolean;
  skipped?: "invalid_pid" | "self" | "protected";
}

export async function terminateProcessTree(
  pid: number,
  options: TerminateProcessTreeOptions = {},
): Promise<TerminateProcessTreeResult> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { signaled: false, escalated: false, skipped: "invalid_pid" };
  }
  if (isProcessPidProtected(pid, options)) {
    const selfPid = options.selfPid ?? process.pid;
    return { signaled: false, escalated: false, skipped: pid === selfPid ? "self" : "protected" };
  }
  const signaled = signalProcessTree(pid, "SIGTERM", options);
  if (!signaled) return { signaled: false, escalated: false };
  const sleep = options.sleep ?? defaultSleep;
  await sleep(options.graceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS);
  const escalated = signalProcessTree(pid, "SIGKILL", options);
  return { signaled: true, escalated };
}

export function sanitizeCardIdForPath(cardId: string): string {
  const safe = cardId
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^[._]+/, "_")
    .replace(/\.\.+/g, "_")
    .slice(0, 120);
  return safe.length > 0 ? safe : "card";
}

export function resolveDefaultCardPidDir(cardId: string): string {
  return path.posix.join(DEFAULT_PID_DIR_ROOT, sanitizeCardIdForPath(cardId));
}

export function buildSessionProcessEnv(params: {
  sessionId: string;
  cardId?: string;
  pidDir?: string;
}): Record<string, string> {
  const env: Record<string, string> = { ROUTA_SESSION_ID: params.sessionId };
  const cardId = params.cardId?.trim();
  if (cardId) {
    env.ROUTA_CARD_ID = cardId;
    const requestedPidDir = params.pidDir?.trim();
    env.ROUTA_PID_DIR = requestedPidDir && path.isAbsolute(requestedPidDir) && !requestedPidDir.includes("..")
      ? path.normalize(requestedPidDir)
      : resolveDefaultCardPidDir(cardId);
  }
  return env;
}

/**
 * Strong ownership check: the leaf worktree directory must be the card id
 * itself or the 8-char short id used by `buildKanbanWorktreeNaming`.
 */
function worktreePathBelongsToCard(resolvedPath: string, cardId: string): boolean {
  const normalizedCardId = cardId.trim();
  if (!normalizedCardId) return false;
  const shortCardId = normalizedCardId.slice(0, 8);
  const identifiers = new Set<string>([normalizedCardId]);
  if (shortCardId.length >= 4) identifiers.add(shortCardId);
  const leaf = path.basename(resolvedPath);
  if (identifiers.has(leaf)) return true;
  if (leaf.startsWith("issue-") && identifiers.has(leaf.slice("issue-".length))) return true;
  return false;
}

/** Returns the absolute path of an exclusive card worktree, or undefined for rejected paths. */
export function validateExclusiveWorktreePath(
  worktreePath: string | undefined,
  options?: { mainRepoPaths?: string[]; cardId?: string },
): string | undefined {
  const raw = worktreePath?.trim();
  if (!raw || !path.isAbsolute(raw)) return undefined;
  const resolved = path.resolve(raw);
  if (resolved === path.parse(resolved).root || resolved === os.homedir()) return undefined;
  for (const main of options?.mainRepoPaths ?? []) {
    const mainRaw = main?.trim();
    if (!mainRaw || !path.isAbsolute(mainRaw)) continue;
    const mainPath = path.resolve(mainRaw);
    if (resolved === mainPath || resolved.startsWith(`${mainPath}${path.sep}`)) return undefined;
  }
  if (options?.cardId !== undefined && !worktreePathBelongsToCard(resolved, options.cardId)) {
    return undefined;
  }
  const segments = resolved.split(path.sep).filter(Boolean);
  if (segments.length < 3) return undefined;
  if (segments.some((segment) => segment === "agentes-chat")) return undefined;
  const hasWorktreeRoot = segments.some((segment, index) =>
    segment === "worktrees"
    || segment === "worktree"
    || (segment === ".routa" && segments[index + 1] === "workspace"));
  return hasWorktreeRoot ? resolved : undefined;
}

function isPathWithin(candidate: string, root: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`);
}

function commandReferencesPath(command: string, rawPath: string): boolean {
  const target = path.resolve(rawPath);
  if (!target || target === path.sep) return false;
  let from = 0;
  while (from <= command.length) {
    const index = command.indexOf(target, from);
    if (index === -1) return false;
    const before = index === 0 ? "" : command[index - 1];
    const after = command[index + target.length] ?? "";
    const beforeOk = before === "" || /[\s'"=:([{]/.test(before);
    const afterOk = after === "" || /[\s'"=:;)\]}/]/.test(after);
    if (beforeOk && afterOk) return true;
    from = index + 1;
  }
  return false;
}

export function isProtectedServiceCommand(
  command: string,
  protectedPorts: readonly number[] = PROTECTED_SERVICE_PORTS,
): boolean {
  if (/\bagentes-chat\b/.test(command)) return true;
  if (/\brouta\.py\b/.test(command)) return true;
  const portPattern = /(?:--port(?:=|\s+)|-p\s+|PORT=|localhost:|127\.0\.0\.1:|0\.0\.0\.0:|:)(\d{2,5})\b/g;
  for (const match of command.matchAll(portPattern)) {
    if (protectedPorts.includes(Number(match[1]))) return true;
  }
  return false;
}

export function parsePidFileContent(
  content: string,
  fileName?: string,
): { pid?: number; command?: string; createdAt?: string } {
  const trimmed = content.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { pid?: unknown; command?: unknown; createdAt?: unknown };
      const pid = typeof parsed.pid === "number" ? parsed.pid : Number.parseInt(String(parsed.pid ?? ""), 10);
      return {
        pid: Number.isInteger(pid) && pid > 0 ? pid : undefined,
        command: typeof parsed.command === "string" && parsed.command.trim() ? parsed.command.trim() : undefined,
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : undefined,
      };
    } catch {
      return {};
    }
  }
  const firstLine = trimmed.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const direct = /^(\d+)(?:\s|$)/.exec(firstLine);
  if (direct) return { pid: Number(direct[1]) };
  if (fileName) {
    const fromName = /^(\d+)\.pid$/.exec(fileName);
    if (fromName) return { pid: Number(fromName[1]) };
  }
  return {};
}

function matchesRecordedIdentity(liveCommand: string, recordedCommand: string): boolean {
  const recorded = recordedCommand.trim().replace(/\s+/g, " ");
  const live = liveCommand.trim().replace(/\s+/g, " ");
  if (!recorded) return true;
  if (live === recorded || live.includes(recorded)) return true;
  const recordedTokens = recorded.split(" ").filter(Boolean);
  const liveTokens = live.split(" ").filter(Boolean);
  const recordedFirst = recordedTokens[0] ?? "";
  const liveFirst = liveTokens[0] ?? "";
  if (!recordedFirst || !liveFirst) return false;
  if (recordedTokens.length === 1) {
    return recordedFirst === liveFirst || path.basename(recordedFirst) === path.basename(liveFirst);
  }
  // Longer recorded commands must match at least executable + first argument (script).
  const recordedSecond = recordedTokens[1] ?? "";
  const secondMatches = recordedSecond.length > 0 && (liveTokens[1] === recordedSecond || live.includes(recordedSecond));
  const firstMatches = recordedFirst === liveFirst || path.basename(recordedFirst) === path.basename(liveFirst);
  return firstMatches && secondMatches;
}

export interface CleanupFs {
  existsSync(filePath: string): boolean;
  readdirSync(dirPath: string): string[];
  readFileSync(filePath: string, encoding: "utf8"): string;
  unlinkSync(filePath: string): void;
}

const defaultCleanupFs: CleanupFs = {
  existsSync: (filePath) => fs.existsSync(filePath),
  readdirSync: (dirPath) => fs.readdirSync(dirPath) as string[],
  readFileSync: (filePath, encoding) => fs.readFileSync(filePath, encoding) as unknown as string,
  unlinkSync: (filePath) => fs.unlinkSync(filePath),
};

function readCwdMapViaLsof(): Promise<Map<number, string>> {
  return new Promise((resolve) => {
    execFile(
      "lsof",
      ["-a", "-d", "cwd", "-Fpn", "-w"],
      { timeout: 3_000, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve(new Map());
          return;
        }
        const map = new Map<number, string>();
        let currentPid: number | undefined;
        for (const line of String(stdout).split("\n")) {
          if (line.startsWith("p")) {
            const pid = Number(line.slice(1));
            currentPid = Number.isInteger(pid) && pid > 0 ? pid : undefined;
          } else if (line.startsWith("n") && currentPid !== undefined) {
            map.set(currentPid, line.slice(1));
          }
        }
        resolve(map);
      },
    );
  });
}

/** Parses `ps -o pid=,ppid=,pgid=,etime=,command=` output. */
export function parseCleanupPsOutput(stdout: string): CleanupProcessInfo[] {
  const processes: CleanupProcessInfo[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const elapsedSeconds = parsePsEtime(match[4]);
    if (elapsedSeconds === undefined) continue;
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      elapsedSeconds,
      command: match[5].trimEnd(),
    });
  }
  return processes;
}

function listCleanupProcessesViaPs(): Promise<CleanupProcessInfo[]> {
  return new Promise((resolve, reject) => {
    execFile(
      "ps",
      ["-A", "-ww", "-o", "pid=,ppid=,pgid=,etime=,command="],
      { maxBuffer: 32 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(parseCleanupPsOutput(String(stdout)));
      },
    );
  });
}

/** Default process listing: ps command line plus best-effort lsof cwd map. */
export async function listProcessesForCleanup(): Promise<CleanupProcessInfo[]> {
  if (isUnitTestRuntime()) {
    throw new Error(TEST_OS_CALL_BLOCKED_MESSAGE);
  }
  const processes = await listCleanupProcessesViaPs();
  const cwds = await readCwdMapViaLsof().catch(() => new Map<number, string>());
  if (cwds.size === 0) return processes;
  return processes.map((proc) => ({ ...proc, cwd: cwds.get(proc.pid) }));
}

/** Full ancestor chain process.pid -> ppid -> ... -> 1. */
export function collectAncestorPids(
  processes: readonly CleanupProcessInfo[],
  selfPid: number,
  selfPpid?: number,
): number[] {
  const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
  const ancestors: number[] = [];
  const seen = new Set<number>();
  let current = selfPid;
  while (Number.isInteger(current) && current > 1 && !seen.has(current)) {
    seen.add(current);
    ancestors.push(current);
    const parent = byPid.get(current)?.ppid
      ?? (current === selfPid ? (selfPpid ?? (selfPid === process.pid ? process.ppid : undefined)) : undefined);
    if (!parent || parent === current) break;
    current = parent;
  }
  if (Number.isInteger(current) && current > 1 && !seen.has(current)) ancestors.push(current);
  return ancestors;
}

/** Every process in the current process's process group (same pgid). */
export function collectProcessGroupPids(
  processes: readonly CleanupProcessInfo[],
  selfPid: number,
  selfPgid?: number,
): number[] {
  const pgid = processes.find((proc) => proc.pid === selfPid)?.pgid ?? selfPgid;
  if (typeof pgid !== "number" || !Number.isInteger(pgid) || pgid <= 0) return [];
  return processes.filter((proc) => proc.pgid === pgid).map((proc) => proc.pid);
}

/** Whitelist of pids that must never be signalled by a sweep. */
export function collectProcessTreeWhitelistPids(
  processes: readonly CleanupProcessInfo[],
  selfPid: number,
  selfPpid?: number,
): number[] {
  const whitelist = new Set<number>([selfPid]);
  for (const pid of collectAncestorPids(processes, selfPid, selfPpid)) whitelist.add(pid);
  for (const pid of collectProcessGroupPids(processes, selfPid)) whitelist.add(pid);
  return [...whitelist];
}

/**
 * Resolves ancestor-chain and current-pgid pids for callers such as the
 * orchestrator singleton. In unit tests without an injected lister it returns
 * only the current pid and never touches OS ps/lsof.
 */
export async function resolveCurrentProcessWhitelistPids(options?: {
  selfPid?: number;
  listProcesses?: () => Promise<CleanupProcessInfo[]>;
}): Promise<number[]> {
  const selfPid = options?.selfPid ?? process.pid;
  if (!options?.listProcesses && isUnitTestRuntime()) return [selfPid];
  const listProcesses = options?.listProcesses ?? listProcessesForCleanup;
  try {
    const processes = await listProcesses();
    return collectProcessTreeWhitelistPids(processes, selfPid);
  } catch (error) {
    console.warn(`${SESSION_CLEANUP_LOG_PREFIX} process whitelist lookup failed: ${errorMessage(error)}`);
    return [selfPid];
  }
}

export interface SweepResidualCardProcessesParams {
  cardId?: string;
  pidDir?: string;
  sessionId?: string;
  worktreePath?: string;
  protectedPids?: Iterable<number>;
  selfPid?: number;
  mainRepoPaths?: string[];
  platform?: NodeJS.Platform;
  graceMs?: number;
  kill?: (pid: number, signal: ProcessSignalName) => void;
  sleep?: (ms: number) => Promise<void>;
  listProcesses?: () => Promise<CleanupProcessInfo[]>;
  fs?: Partial<CleanupFs>;
  log?: (line: string) => void;
}

export interface SweepResidualCardProcessesResult {
  pidDir?: string;
  scannedPidFiles: number;
  removedPidFiles: string[];
  terminatedPids: number[];
  worktreePath?: string;
  scannedWorktreeProcesses: number;
  skippedPids: number[];
  errors: string[];
}

interface VerifiedTarget {
  pid: number;
  command: string;
  elapsedSeconds?: number;
}

function isSameProcess(target: VerifiedTarget, live: CleanupProcessInfo): boolean {
  if (live.command !== target.command) return false;
  if (target.elapsedSeconds === undefined || live.elapsedSeconds === undefined) return true;
  return live.elapsedSeconds >= target.elapsedSeconds;
}

/** Never throws: every failure is recorded and logged as a warning. */
export async function sweepResidualCardProcesses(
  params: SweepResidualCardProcessesParams,
): Promise<SweepResidualCardProcessesResult> {
  const log = params.log ?? ((line: string) => console.warn(line));
  const kill = params.kill ?? defaultKill;
  const sleep = params.sleep ?? defaultSleep;
  const selfPid = params.selfPid ?? process.pid;
  const protectedPids = [...(params.protectedPids ?? [])];
  const fsOps: CleanupFs = { ...defaultCleanupFs, ...(params.fs ?? {}) };
  const mainRepoPaths = (params.mainRepoPaths ?? []).filter((entry) => typeof entry === "string" && entry.trim());
  const pidDir = params.pidDir?.trim()
    || (params.cardId ? resolveDefaultCardPidDir(params.cardId) : undefined);
  const result: SweepResidualCardProcessesResult = {
    pidDir,
    scannedPidFiles: 0,
    removedPidFiles: [],
    terminatedPids: [],
    scannedWorktreeProcesses: 0,
    skippedPids: [],
    errors: [],
  };
  const handledPids = new Set<number>();
  const runtimeProtectedPids = new Set<number>();
  const isProtected = (pid: number): boolean =>
    pid <= 1 || pid === selfPid || protectedPids.includes(pid) || runtimeProtectedPids.has(pid);
  const skip = (pid: number) => {
    if (!result.skippedPids.includes(pid)) result.skippedPids.push(pid);
  };
  const recordError = (message: string, error?: unknown) => {
    const detail = error === undefined ? message : `${message}: ${errorMessage(error)}`;
    result.errors.push(detail);
    log(`${SESSION_CLEANUP_LOG_PREFIX} ${detail}`);
  };
  const safeUnlink = (file: string) => {
    try {
      fsOps.unlinkSync(file);
      result.removedPidFiles.push(file);
    } catch (error) {
      recordError(`failed to remove stale pid file ${file}`, error);
    }
  };

  const listProcesses = params.listProcesses ?? listProcessesForCleanup;
  const loadProcessList = async (): Promise<CleanupProcessInfo[] | undefined> => {
    try {
      const processes = await listProcesses();
      for (const pid of collectProcessTreeWhitelistPids(processes, selfPid)) {
        runtimeProtectedPids.add(pid);
      }
      return processes;
    } catch (error) {
      recordError("failed to list processes", error);
      return undefined;
    }
  };

  const terminateTargets = async (targets: VerifiedTarget[]): Promise<number[]> => {
    const signaled: VerifiedTarget[] = [];
    for (const target of targets) {
      if (isProtected(target.pid)) {
        skip(target.pid);
        continue;
      }
      try {
        kill(target.pid, "SIGTERM");
        signaled.push(target);
        if (!result.terminatedPids.includes(target.pid)) result.terminatedPids.push(target.pid);
      } catch (error) {
        if (!isEsrch(error)) recordError(`SIGTERM pid=${target.pid} failed`, error);
      }
    }
    if (signaled.length === 0) return [];
    await sleep(params.graceMs ?? DEFAULT_PROCESS_KILL_GRACE_MS);
    const after = await loadProcessList();
    if (!after) {
      log(`${SESSION_CLEANUP_LOG_PREFIX} SIGKILL skipped: cannot re-read process list`);
      return signaled.map((target) => target.pid);
    }
    const byPid = new Map(after.map((proc) => [proc.pid, proc]));
    for (const target of signaled) {
      const live = byPid.get(target.pid);
      if (!live || !isSameProcess(target, live) || isProtected(target.pid)) continue;
      try {
        kill(target.pid, "SIGKILL");
      } catch (error) {
        if (!isEsrch(error)) recordError(`SIGKILL pid=${target.pid} failed`, error);
      }
    }
    return signaled.map((target) => target.pid);
  };

  // Layer 1: `.pid` files recorded under ROUTA_PID_DIR.
  if (pidDir) {
    try {
      if (fsOps.existsSync(pidDir)) {
        const pidFiles = fsOps.readdirSync(pidDir).filter((name) => name.endsWith(".pid"));
        result.scannedPidFiles = pidFiles.length;
        if (pidFiles.length > 0) {
          const processes = await loadProcessList();
          if (processes) {
            const byPid = new Map(processes.map((proc) => [proc.pid, proc]));
            const targets: VerifiedTarget[] = [];
            const targetFiles: Array<{ file: string; pid: number }> = [];
            for (const name of pidFiles) {
              const file = path.join(pidDir, name);
              let content = "";
              try {
                content = fsOps.readFileSync(file, "utf8");
              } catch (error) {
                recordError(`failed to read pid file ${file}`, error);
                continue;
              }
              const parsed = parsePidFileContent(content, name);
              if (!parsed.pid || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
                log(`${SESSION_CLEANUP_LOG_PREFIX} invalid pid file ${file}`);
                safeUnlink(file);
                continue;
              }
              const live = byPid.get(parsed.pid);
              if (!live) {
                safeUnlink(file);
                continue;
              }
              if (isProtected(parsed.pid)
                || isProtectedServiceCommand(live.command)
                || mainRepoPaths.some((mainPath) =>
                  commandReferencesPath(live.command, mainPath)
                  || Boolean(live.cwd && isPathWithin(live.cwd, mainPath)))) {
                skip(parsed.pid);
                safeUnlink(file);
                continue;
              }
              if (parsed.command && !matchesRecordedIdentity(live.command, parsed.command)) {
                // PID was reused by another process: keep the live process, drop the stale file.
                skip(parsed.pid);
                safeUnlink(file);
                continue;
              }
              if (handledPids.has(parsed.pid)) continue;
              targets.push({ pid: parsed.pid, command: live.command, elapsedSeconds: live.elapsedSeconds });
              targetFiles.push({ file, pid: parsed.pid });
            }
            const terminated = await terminateTargets(targets);
            for (const pid of terminated) handledPids.add(pid);
            for (const entry of targetFiles) safeUnlink(entry.file);
          }
        }
      }
    } catch (error) {
      recordError("pid-file sweep failed", error);
    }
  }

  // Layer 2: processes whose cwd/command points at the validated exclusive worktree
  // that must be owned by the target card id.
  if (params.worktreePath && params.cardId?.trim()) {
    const resolvedWorktree = validateExclusiveWorktreePath(params.worktreePath, {
      mainRepoPaths,
      cardId: params.cardId,
    });
    if (resolvedWorktree) {
      result.worktreePath = resolvedWorktree;
      try {
        const processes = await loadProcessList();
        if (processes) {
          result.scannedWorktreeProcesses = processes.length;
          const targets: VerifiedTarget[] = [];
          for (const proc of processes) {
            if (proc.pid <= 1 || isProtected(proc.pid) || handledPids.has(proc.pid)) continue;
            if (isProtectedServiceCommand(proc.command)) continue;
            if (mainRepoPaths.some((mainPath) => commandReferencesPath(proc.command, mainPath))) continue;
            const cwdMatches = Boolean(proc.cwd && isPathWithin(proc.cwd, resolvedWorktree));
            const commandMatches = commandReferencesPath(proc.command, resolvedWorktree);
            if (!cwdMatches && !commandMatches) continue;
            targets.push({ pid: proc.pid, command: proc.command, elapsedSeconds: proc.elapsedSeconds });
          }
          const terminated = await terminateTargets(targets);
          for (const pid of terminated) handledPids.add(pid);
        }
      } catch (error) {
        recordError("worktree sweep failed", error);
      }
    }
  }

  return result;
}
