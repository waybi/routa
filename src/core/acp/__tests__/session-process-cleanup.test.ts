// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import {
  buildSessionProcessEnv,
  collectAncestorPids,
  collectProcessGroupPids,
  collectProcessTreeWhitelistPids,
  isProtectedServiceCommand,
  listProcessesForCleanup,
  parseCleanupPsOutput,
  parsePidFileContent,
  resolveCurrentProcessWhitelistPids,
  resolveDefaultCardPidDir,
  signalProcessTree,
  sweepResidualCardProcesses,
  terminateProcessTree,
  validateExclusiveWorktreePath,
  type CleanupFs,
  type CleanupProcessInfo,
  type ProcessSignalName,
} from "../session-process-cleanup";

function ereth(code: string): Error {
  return Object.assign(new Error(code), { code });
}

function memoryFs(files: Record<string, string>) {
  const dirs = new Set(Object.keys(files).map((file) => file.slice(0, file.lastIndexOf("/"))));
  const removed: string[] = [];
  const fs: CleanupFs = {
    existsSync: (filePath) => dirs.has(filePath) || Object.keys(files).some((file) => file === filePath),
    readdirSync: (dirPath) => Object.keys(files)
      .filter((file) => file.startsWith(`${dirPath}/`))
      .map((file) => file.slice(dirPath.length + 1)),
    readFileSync: (filePath) => {
      if (!(filePath in files)) throw ereth("ENOENT");
      return files[filePath];
    },
    unlinkSync: (filePath) => {
      if (!(filePath in files)) throw ereth("ENOENT");
      delete files[filePath];
      removed.push(filePath);
    },
  };
  return { fs, removed };
}

describe("buildSessionProcessEnv", () => {
  it("always injects ROUTA_SESSION_ID and adds card env only for card sessions", () => {
    expect(buildSessionProcessEnv({ sessionId: "sess-1" })).toEqual({
      ROUTA_SESSION_ID: "sess-1",
    });
    expect(buildSessionProcessEnv({ sessionId: "sess-2", cardId: "card-abc" })).toEqual({
      ROUTA_SESSION_ID: "sess-2",
      ROUTA_CARD_ID: "card-abc",
      ROUTA_PID_DIR: "/tmp/routa-pids/card-abc",
    });
  });

  it("sanitizes path-unsafe card ids and honours a safe explicit pid dir", () => {
    expect(resolveDefaultCardPidDir("../../etc/passwd")).toBe("/tmp/routa-pids/_etc_passwd");
    expect(resolveDefaultCardPidDir("card/with spaces")).toBe("/tmp/routa-pids/card_with_spaces");
    expect(buildSessionProcessEnv({ sessionId: "s", cardId: "card-1", pidDir: "/tmp/custom-pids/card-1" })).toEqual({
      ROUTA_SESSION_ID: "s",
      ROUTA_CARD_ID: "card-1",
      ROUTA_PID_DIR: "/tmp/custom-pids/card-1",
    });
    expect(buildSessionProcessEnv({ sessionId: "s", cardId: "card-1", pidDir: "relative/../escape" })
      .ROUTA_PID_DIR).toBe("/tmp/routa-pids/card-1");
  });
});

describe("signalProcessTree / terminateProcessTree", () => {
  it("signals the POSIX group with SIGTERM, waits the grace period and sends SIGKILL", async () => {
    const events: string[] = [];
    const kill = vi.fn((pid: number, signal: ProcessSignalName) => {
      events.push(`${signal}:${pid}`);
    });
    const result = await terminateProcessTree(4321, {
      platform: "darwin",
      selfPid: 999,
      kill,
      graceMs: 5000,
      sleep: async (ms) => {
        events.push(`sleep:${ms}`);
      },
    });
    expect(result).toEqual({ signaled: true, escalated: true });
    expect(events).toEqual(["SIGTERM:-4321", "sleep:5000", "SIGKILL:-4321"]);
    expect(kill).toHaveBeenCalledTimes(2);
  });

  it("falls back to the single pid when the group signal fails and tolerates ESRCH", async () => {
    const events: string[] = [];
    const kill = (pid: number, signal: ProcessSignalName) => {
      events.push(`${signal}:${pid}`);
      if (pid < 0) throw ereth("ESRCH");
    };
    const result = await terminateProcessTree(4321, {
      platform: "linux",
      selfPid: 999,
      kill,
      graceMs: 25,
      sleep: async (ms) => {
        events.push(`sleep:${ms}`);
      },
    });
    expect(result).toEqual({ signaled: true, escalated: true });
    expect(events).toEqual([
      "SIGTERM:-4321",
      "SIGTERM:4321",
      "sleep:25",
      "SIGKILL:-4321",
      "SIGKILL:4321",
    ]);
  });

  it("treats ESRCH on both group and single pid as already exited", async () => {
    const kill = vi.fn(() => {
      throw ereth("ESRCH");
    });
    const sleep = vi.fn(async () => undefined);
    const result = await terminateProcessTree(5555, {
      platform: "darwin",
      selfPid: 999,
      kill,
      sleep,
    });
    expect(result).toEqual({ signaled: false, escalated: false });
    expect(sleep).not.toHaveBeenCalled();
  });

  it("falls back to the single pid when the group signal is denied", async () => {
    const calls: number[] = [];
    const kill = (pid: number) => {
      calls.push(pid);
      if (pid < 0) throw ereth("EPERM");
    };
    signalProcessTree(777, "SIGTERM", { platform: "darwin", selfPid: 999, kill });
    expect(calls).toEqual([-777, 777]);
  });

  it("degrades to single-process signals on Windows", async () => {
    const events: string[] = [];
    await terminateProcessTree(4321, {
      platform: "win32",
      selfPid: 999,
      graceMs: 10,
      kill: (pid, signal) => {
        events.push(`${signal}:${pid}`);
      },
      sleep: async (ms) => {
        events.push(`sleep:${ms}`);
      },
    });
    expect(events).toEqual(["SIGTERM:4321", "sleep:10", "SIGKILL:4321"]);
  });

  it("never signals pid<=0, the current server pid or protected pids", async () => {
    const kill = vi.fn();
    for (const [pid, skipped] of [[0, "invalid_pid"], [-7, "invalid_pid"], [999, "self"], [1234, "protected"]] as const) {
      const result = await terminateProcessTree(pid, {
        platform: "darwin",
        selfPid: 999,
        protectedPids: [1234],
        kill,
        sleep: async () => undefined,
      });
      expect(result).toEqual({ signaled: false, escalated: false, skipped });
    }
    expect(kill).not.toHaveBeenCalled();
  });
});

describe("validateExclusiveWorktreePath", () => {
  it("accepts only independent worktree paths outside the main repo", () => {
    expect(validateExclusiveWorktreePath("/Users/test/.routa/worktrees/card-1")).toBe("/Users/test/.routa/worktrees/card-1");
    expect(validateExclusiveWorktreePath("/Users/test/.routa/workspace/ws/cb/card-1")).toBe("/Users/test/.routa/workspace/ws/cb/card-1");
    expect(validateExclusiveWorktreePath("/tmp/worktrees/task-1")).toBe("/tmp/worktrees/task-1");
    expect(validateExclusiveWorktreePath("/Users/test/code/routa")).toBeUndefined();
    expect(validateExclusiveWorktreePath("/Users/test/.routa/worktrees/card-1", {
      mainRepoPaths: ["/Users/test/.routa/worktrees/card-1"],
    })).toBeUndefined();
    expect(validateExclusiveWorktreePath("/Users/test/agentes-chat/.routa/worktrees/x")).toBeUndefined();
    expect(validateExclusiveWorktreePath("relative/worktrees/x")).toBeUndefined();
    expect(validateExclusiveWorktreePath("/")).toBeUndefined();
  });

  it("requires the worktree leaf to belong to the target card id", () => {
    const longCardId = "5d392432-4f0d-4677-960c-dcc1aacc4767";
    expect(validateExclusiveWorktreePath("/Users/test/.routa/workspace/ws/5d392432", {
      cardId: longCardId,
    })).toBe("/Users/test/.routa/workspace/ws/5d392432");
    expect(validateExclusiveWorktreePath(`/Users/test/.routa/worktrees/${longCardId}`, {
      cardId: longCardId,
    })).toBe(`/Users/test/.routa/worktrees/${longCardId}`);
    expect(validateExclusiveWorktreePath("/Users/test/.routa/worktrees/othercard", {
      cardId: longCardId,
    })).toBeUndefined();
    expect(validateExclusiveWorktreePath("/Users/test/.routa/worktrees/5d392432-suffix", {
      cardId: longCardId,
    })).toBeUndefined();
    expect(validateExclusiveWorktreePath("/Users/test/.routa/worktrees/card-1", {
      cardId: "card-2",
    })).toBeUndefined();
  });
});

describe("process tree whitelist (ancestors + current pgid)", () => {
  it("parses ps rows with ppid and pgid", () => {
    const parsed = parseCleanupPsOutput([
      "  900   800   700 01:02 /usr/bin/node server.js",
      "  800   600   750 1-02:03:04 sh -c runner",
      "malformed line",
    ].join("\n"));
    expect(parsed).toEqual([
      { pid: 900, ppid: 800, pgid: 700, elapsedSeconds: 62, command: "/usr/bin/node server.js" },
      { pid: 800, ppid: 600, pgid: 750, elapsedSeconds: 93784, command: "sh -c runner" },
    ]);
  });

  it("walks the full ancestor chain up to pid 1 and finds same-pgid peers", () => {
    const processes: CleanupProcessInfo[] = [
      { pid: 900, ppid: 800, pgid: 700, command: "node routa-server" },
      { pid: 800, ppid: 600, pgid: 750, command: "sh -c start" },
      { pid: 600, ppid: 500, pgid: 750, command: "npm run dev" },
      { pid: 500, ppid: 1, pgid: 750, command: "launchd" },
      { pid: 650, ppid: 1, pgid: 700, command: "unrelated group peer" },
      { pid: 700, ppid: 1, pgid: 800, command: "other group" },
    ];
    expect(collectAncestorPids(processes, 900)).toEqual([900, 800, 600, 500]);
    expect(collectProcessGroupPids(processes, 900)).toEqual([900, 650]);
    expect(collectProcessTreeWhitelistPids(processes, 900).sort((a, b) => a - b)).toEqual(
      [500, 600, 650, 800, 900],
    );
  });

  it("resolves whitelist from injected listing and never calls OS listing in unit tests by default", async () => {
    const processes: CleanupProcessInfo[] = [
      { pid: 1000, ppid: 900, pgid: 700, command: "self" },
      { pid: 900, ppid: 1, pgid: 800, command: "parent" },
      { pid: 1100, ppid: 1, pgid: 700, command: "peer" },
    ];
    expect(await resolveCurrentProcessWhitelistPids({
      selfPid: 1000,
      listProcesses: async () => processes,
    })).toEqual(expect.arrayContaining([1000, 900, 1100]));
    expect(await resolveCurrentProcessWhitelistPids({ selfPid: 1000 })).toEqual([1000]);
  });
});

describe("unit test OS call guard", () => {
  it("refuses default ps/lsof listing and default kill without explicit mocks", async () => {
    await expect(listProcessesForCleanup()).rejects.toThrow(/disabled in unit test environment/);
    const logs: string[] = [];
    const signaled = signalProcessTree(4321, "SIGTERM", {
      platform: "darwin",
      selfPid: 999,
      log: (line) => logs.push(line),
    });
    expect(signaled).toBe(false);
    expect(logs.join("\n")).toMatch(/disabled in unit test environment/);
  });

  it("makes a default sweep fail closed without calling real ps/lsof/kill", async () => {
    const pidDir = "/tmp/routa-pids/card-guard";
    const { fs } = memoryFs({ [`${pidDir}/701.pid`]: "701" });
    const logs: string[] = [];
    const result = await sweepResidualCardProcesses({
      cardId: "card-guard",
      pidDir,
      fs,
      log: (line) => logs.push(line),
    });
    expect(result.errors.some((entry) => entry.includes("disabled in unit test environment"))).toBe(true);
    expect(result.terminatedPids).toEqual([]);
    expect(logs.length).toBeGreaterThan(0);
  });
});

describe("parsePidFileContent / isProtectedServiceCommand", () => {
  it("parses plain integer, JSON pid files and filename fallback", () => {
    expect(parsePidFileContent("12345\n")).toEqual({ pid: 12345 });
    expect(parsePidFileContent("{\"pid\":23456,\"command\":\"node server.js --port 4311\"}")).toEqual({
      pid: 23456,
      command: "node server.js --port 4311",
      createdAt: undefined,
    });
    expect(parsePidFileContent("", "34567.pid")).toEqual({ pid: 34567 });
    expect(parsePidFileContent("not-a-pid")).toEqual({});
    expect(parsePidFileContent("{\"pid\":\"bad\"}")).toEqual({ pid: undefined, command: undefined, createdAt: undefined });
  });

  it("recognises the live 4310/3000 services and agentes-chat as protected", () => {
    expect(isProtectedServiceCommand("next dev -p 4310")).toBe(true);
    expect(isProtectedServiceCommand("node server.js --port 3000")).toBe(true);
    expect(isProtectedServiceCommand("PORT=3000 node server.js")).toBe(true);
    expect(isProtectedServiceCommand("bun run /Users/me/agentes-chat/server.ts")).toBe(true);
    expect(isProtectedServiceCommand("next dev -p 4311")).toBe(false);
    expect(isProtectedServiceCommand("node server.js --port 4311")).toBe(false);
  });
});

describe("sweepResidualCardProcesses", () => {
  it("sweeps .pid files first: kills verified pids, drops stale/invalid/protected files", async () => {
    const pidDir = "/tmp/routa-pids/card-1";
    const files: Record<string, string> = {
      [`${pidDir}/111.pid`]: "111",
      [`${pidDir}/222.pid`]: JSON.stringify({ pid: 222, command: "node server.js --port 4311" }),
      [`${pidDir}/333.pid`]: "333",
      [`${pidDir}/bad.pid`]: "not-a-pid",
      [`${pidDir}/444.pid`]: "444",
    };
    const { fs, removed } = memoryFs(files);
    const processes: CleanupProcessInfo[] = [
      { pid: 111, command: "node test-server.js --port 4311", elapsedSeconds: 10 },
      { pid: 222, command: "node unrelated.js", elapsedSeconds: 10 },
      { pid: 444, command: "next dev -p 3000", elapsedSeconds: 10 },
    ];
    const events: string[] = [];
    const kill = vi.fn((pid: number, signal: ProcessSignalName) => {
      events.push(`${signal}:${pid}`);
    });
    const result = await sweepResidualCardProcesses({
      cardId: "card-1",
      pidDir,
      selfPid: 999,
      kill,
      sleep: async (ms) => {
        events.push(`sleep:${ms}`);
      },
      listProcesses: async () => processes,
      fs,
      log: () => undefined,
    });

    expect(result.scannedPidFiles).toBe(5);
    expect(result.terminatedPids).toEqual([111]);
    expect(result.skippedPids).toContain(222);
    expect(result.skippedPids).toContain(444);
    expect(events).toEqual(["SIGTERM:111", "sleep:5000", "SIGKILL:111"]);
    expect(removed).toHaveLength(5);
    expect(result.removedPidFiles).toHaveLength(5);
    expect(result.errors).toEqual([]);
  });

  it("scans the validated exclusive worktree and never kills protected/main/4310/3000 processes", async () => {
    const worktreePath = "/Users/test/.routa/worktrees/card-1";
    const mainRepo = "/repo/main";
    const processes: CleanupProcessInfo[] = [
      { pid: 501, command: "node next dev -p 4311", cwd: worktreePath, elapsedSeconds: 5 },
      { pid: 502, command: `node ${worktreePath}/server.js --port 4311`, cwd: "/tmp", elapsedSeconds: 5 },
      { pid: 503, command: "node server.js --port 4311", cwd: `${worktreePath}-other`, elapsedSeconds: 5 },
      { pid: 504, command: "node server.js --port 3000", cwd: worktreePath, elapsedSeconds: 5 },
      { pid: 505, command: `node ${mainRepo}/server.js --port 4311`, cwd: worktreePath, elapsedSeconds: 5 },
      { pid: 506, command: "node server.js --port 4311", cwd: mainRepo, elapsedSeconds: 5 },
      { pid: 507, command: "bun run dev --port 4311", cwd: "/tmp/elsewhere", elapsedSeconds: 5 },
      { pid: 508, command: "node server.js --port 4311", cwd: worktreePath, elapsedSeconds: 5 },
      { pid: 509, command: "node server.js --port 4311", cwd: worktreePath, elapsedSeconds: 5 },
    ];
    const events: string[] = [];
    const kill = vi.fn((pid: number, signal: ProcessSignalName) => {
      events.push(`${signal}:${pid}`);
    });
    const result = await sweepResidualCardProcesses({
      cardId: "card-1",
      worktreePath,
      mainRepoPaths: [mainRepo],
      selfPid: 508,
      protectedPids: [509],
      kill,
      sleep: async () => undefined,
      listProcesses: async () => processes,
    });

    expect(result.worktreePath).toBe(worktreePath);
    expect(result.scannedWorktreeProcesses).toBe(processes.length);
    expect(result.terminatedPids).toEqual([501, 502]);
    expect(events).toEqual(["SIGTERM:501", "SIGTERM:502", "SIGKILL:501", "SIGKILL:502"]);
    expect(kill.mock.calls.map(([pid]) => pid)).not.toContain(503);
    expect(kill.mock.calls.map(([pid]) => pid)).not.toContain(504);
    expect(kill.mock.calls.map(([pid]) => pid)).not.toContain(505);
    expect(kill.mock.calls.map(([pid]) => pid)).not.toContain(507);
    expect(kill.mock.calls.map(([pid]) => pid)).not.toContain(508);
    expect(kill.mock.calls.map(([pid]) => pid)).not.toContain(509);
  });

  it("rejects a non-worktree path (main repo) without scanning or killing", async () => {
    const kill = vi.fn();
    const listProcesses = vi.fn(async () => [
      { pid: 601, command: "node /repo/main/server.js", cwd: "/repo/main", elapsedSeconds: 5 },
    ]);
    const result = await sweepResidualCardProcesses({
      cardId: "card-1",
      worktreePath: "/repo/main",
      mainRepoPaths: ["/repo/main"],
      kill,
      sleep: async () => undefined,
      listProcesses,
    });
    expect(result.worktreePath).toBeUndefined();
    expect(listProcesses).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it("rejects a worktree owned by another card id or without a card id", async () => {
    const kill = vi.fn();
    const listProcesses = vi.fn(async () => [
      { pid: 611, command: "node server.js", cwd: "/Users/test/.routa/worktrees/card-1", elapsedSeconds: 5 },
    ]);
    const wrongCard = await sweepResidualCardProcesses({
      cardId: "card-2",
      worktreePath: "/Users/test/.routa/worktrees/card-1",
      kill,
      sleep: async () => undefined,
      listProcesses,
    });
    const missingCard = await sweepResidualCardProcesses({
      worktreePath: "/Users/test/.routa/worktrees/card-1",
      kill,
      sleep: async () => undefined,
      listProcesses,
    });
    expect(wrongCard.worktreePath).toBeUndefined();
    expect(missingCard.worktreePath).toBeUndefined();
    expect(listProcesses).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
  });

  it("never signals ancestor-chain pids or current process-group peers", async () => {
    const worktreePath = "/Users/test/.routa/worktrees/card-1";
    const processes: CleanupProcessInfo[] = [
      { pid: 900, ppid: 800, pgid: 700, command: "node routa-server.js", elapsedSeconds: 100 },
      { pid: 800, ppid: 600, pgid: 750, command: `node ${worktreePath}/server.js`, cwd: worktreePath, elapsedSeconds: 10 },
      { pid: 600, ppid: 500, pgid: 750, command: "sh -c launch", elapsedSeconds: 100 },
      { pid: 500, ppid: 1, pgid: 750, command: "launchd", elapsedSeconds: 100 },
      { pid: 650, ppid: 1, pgid: 700, command: `node ${worktreePath}/peer.js`, cwd: worktreePath, elapsedSeconds: 10 },
      { pid: 901, ppid: 1, pgid: 902, command: `node ${worktreePath}/server.js`, cwd: worktreePath, elapsedSeconds: 10 },
    ];
    const kill = vi.fn();
    const result = await sweepResidualCardProcesses({
      cardId: "card-1",
      worktreePath,
      selfPid: 900,
      kill,
      sleep: async () => undefined,
      listProcesses: async () => processes,
    });
    expect(result.terminatedPids).toEqual([901]);
    expect(kill.mock.calls).toEqual([
      [901, "SIGTERM"],
      [901, "SIGKILL"],
    ]);
  });

  it("sweeps .pid files before the worktree layer", async () => {
    const pidDir = "/tmp/routa-pids/card-order";
    const worktreePath = "/tmp/worktrees/card-order";
    const files: Record<string, string> = { [`${pidDir}/601.pid`]: "601" };
    const { fs } = memoryFs(files);
    const events: string[] = [];
    const processes: CleanupProcessInfo[] = [
      { pid: 601, command: "node pid-file-server.js", elapsedSeconds: 5 },
      { pid: 602, command: "node /tmp/worktrees/card-order/server.js", cwd: worktreePath, elapsedSeconds: 5 },
    ];
    const result = await sweepResidualCardProcesses({
      cardId: "card-order",
      pidDir,
      worktreePath,
      selfPid: 999,
      kill: (pid, signal) => {
        events.push(`${signal}:${pid}`);
      },
      sleep: async () => undefined,
      listProcesses: async () => processes,
      fs,
    });
    expect(result.terminatedPids).toEqual([601, 602]);
    expect(events).toEqual([
      "SIGTERM:601", "SIGKILL:601",
      "SIGTERM:602", "SIGKILL:602",
    ]);
  });

  it("warns instead of throwing when process listing, fs or signalling fails", async () => {
    const pidDir = "/tmp/routa-pids/card-fail";
    const { fs } = memoryFs({ [`${pidDir}/701.pid`]: "701" });
    const logs: string[] = [];
    const listFailure = await sweepResidualCardProcesses({
      pidDir,
      selfPid: 999,
      listProcesses: async () => {
        throw new Error("ps failed");
      },
      fs,
      log: (line) => logs.push(line),
    });
    expect(listFailure.errors.some((entry) => entry.includes("failed to list processes"))).toBe(true);
    expect(logs.length).toBeGreaterThan(0);

    const fsFailure = await sweepResidualCardProcesses({
      pidDir,
      selfPid: 999,
      listProcesses: async () => [],
      fs: {
        existsSync: () => true,
        readdirSync: () => {
          throw new Error("readdir failed");
        },
        readFileSync: () => "",
        unlinkSync: () => undefined,
      },
      log: (line) => logs.push(line),
    });
    expect(fsFailure.errors.some((entry) => entry.includes("pid-file sweep failed"))).toBe(true);

    const killFailure = await sweepResidualCardProcesses({
      pidDir: "/tmp/routa-pids/card-kill-fail",
      selfPid: 999,
      listProcesses: async () => [{ pid: 801, command: "node server.js --port 4311", elapsedSeconds: 2 }],
      fs: memoryFs({ "/tmp/routa-pids/card-kill-fail/801.pid": "801" }).fs,
      kill: () => {
        throw ereth("EPERM");
      },
      sleep: async () => undefined,
      log: (line) => logs.push(line),
    });
    expect(killFailure.errors.some((entry) => entry.includes("SIGTERM pid=801 failed"))).toBe(true);
    expect(killFailure.terminatedPids).toEqual([]);
  });

  it("does not SIGKILL a pid whose identity changed while waiting for grace", async () => {
    const worktreePath = "/tmp/worktrees/card-race";
    let calls = 0;
    const listProcesses = async (): Promise<CleanupProcessInfo[]> => {
      calls += 1;
      return calls === 1
        ? [{ pid: 901, command: "node server.js --port 4311", cwd: worktreePath, elapsedSeconds: 5 }]
        : [{ pid: 901, command: "node unrelated-reused.js", cwd: "/tmp", elapsedSeconds: 1 }];
    };
    const kill = vi.fn();
    const result = await sweepResidualCardProcesses({
      cardId: "card-race",
      worktreePath,
      selfPid: 999,
      kill,
      sleep: async () => undefined,
      listProcesses,
    });
    expect(result.terminatedPids).toEqual([901]);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledWith(901, "SIGTERM");
  });
});
