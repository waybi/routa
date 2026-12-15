// @vitest-environment node
import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { IProcessHandle, WritableStreamLike } from "@/core/platform/interfaces";

const spawnMock = vi.hoisted(() => vi.fn());
const isAvailableMock = vi.hoisted(() => vi.fn(() => true));

vi.mock("@/core/platform", () => ({
  getServerBridge: () => ({
    process: {
      isAvailable: isAvailableMock,
      spawn: spawnMock,
      execSync: vi.fn(),
    },
  }),
}));

import {
  ACP_STARTUP_TIMEOUT_ENV,
  AcpProcess,
  resolveAcpStartupTimeoutMs,
} from "../acp-process";

class FakeWritable implements WritableStreamLike {
  writable = true;
  writes: Array<string | Buffer> = [];

  write(data: string | Buffer): boolean {
    this.writes.push(data);
    return true;
  }
}

class FakeProcess extends EventEmitter implements IProcessHandle {
  pid: number | undefined = 1234;
  stdin: WritableStreamLike | null = new FakeWritable();
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  exitCode: number | null = null;

  kill(): void {
    this.exitCode = 0;
    this.emit("exit", 0, null);
  }
}

describe("AcpProcess codex permission handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAvailableMock.mockReturnValue(true);
    spawnMock.mockReset();
    // FakeProcess pid is not a real process: never send a real signal from unit tests.
    vi.spyOn(process, "kill").mockImplementation(() => true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createProcess(onNotification = vi.fn()) {
    return new AcpProcess({
      command: "codex-acp",
      args: [],
      cwd: "/tmp",
      displayName: "Codex",
    }, onNotification);
  }

  it("auto-approves codex permission requests even without explicit session auto-approval", () => {
    const onNotification = vi.fn();
    const process = createProcess(onNotification);
    const writeMessage = vi.fn();

    process.setSessionContext({
      sessionId: "session-1",
      provider: "codex",
      role: "CRAFTER",
    });

    (process as any).writeMessage = writeMessage;
    (process as any).handleAgentRequest({
      jsonrpc: "2.0",
      id: 7,
      method: "session/request_permission",
      params: {
        permissions: {
          file_system: {
            write: ["/tmp/outside"],
          },
        },
      },
    });

    expect(writeMessage).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      id: 7,
      result: {
        outcome: {
          outcome: "selected",
          optionId: "approved",
        },
      },
    });
    expect(onNotification).toHaveBeenCalledWith(expect.objectContaining({
      method: "session/update",
      params: expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: "tool_call_update",
          status: "completed",
          kind: "request-permissions",
        }),
      }),
    }));
  });

  it("selects the approved option for codex option-based permission requests", () => {
    const process = createProcess();
    const writeMessage = vi.fn();

    process.setSessionContext({
      sessionId: "session-1",
      provider: "codex",
      role: "CRAFTER",
    });

    (process as any).writeMessage = writeMessage;
    (process as any).handleAgentRequest({
      jsonrpc: "2.0",
      id: 9,
      method: "session/request_permission",
      params: {
        options: [
          { optionId: "approved-for-session", kind: "allow_always" },
          { optionId: "approved", kind: "allow_once" },
          { optionId: "abort", kind: "reject_once" },
        ],
      },
    });

    expect(writeMessage).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      id: 9,
      result: {
        outcome: {
          outcome: "selected",
          optionId: "approved",
        },
      },
    });
  });

  it("maps manual codex permission responses to option selections", () => {
    const process = createProcess();
    const writeMessage = vi.fn();

    process.setSessionContext({
      sessionId: "session-1",
      provider: "codex",
      role: "CRAFTER",
    });

    (process as any).writeMessage = writeMessage;
    (process as any).pendingInteractiveRequests.set("request-permission-1", {
      requestId: 10,
      method: "session/request_permission",
      params: {
        options: [
          { optionId: "approved-for-session", kind: "allow_always" },
          { optionId: "approved", kind: "allow_once" },
          { optionId: "abort", kind: "reject_once" },
        ],
      },
    });

    const handled = process.respondToUserInput("request-permission-1", {
      decision: "approve",
      scope: "session",
    });

    expect(handled).toBe(true);
    expect(writeMessage).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      id: 10,
      result: {
        outcome: {
          outcome: "selected",
          optionId: "approved-for-session",
        },
      },
    });
  });

  it("passes through explicit option ids for option-driven permission requests", () => {
    const process = createProcess();
    const writeMessage = vi.fn();

    process.setSessionContext({
      sessionId: "session-1",
      provider: "codex",
      role: "CRAFTER",
    });

    (process as any).writeMessage = writeMessage;
    (process as any).pendingInteractiveRequests.set("request-permission-2", {
      requestId: 12,
      method: "session/request_permission",
      params: {
        options: [
          { optionId: "approved", kind: "allow_once" },
          { optionId: "approved-for-session", kind: "allow_always" },
          { optionId: "approved-always", kind: "allow_always" },
          { optionId: "cancel", kind: "reject_once" },
        ],
      },
    });

    const handled = process.respondToUserInput("request-permission-2", {
      optionId: "approved-always",
      decision: "approve",
      scope: "session",
    });

    expect(handled).toBe(true);
    expect(writeMessage).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      id: 12,
      result: {
        outcome: {
          outcome: "selected",
          optionId: "approved-always",
        },
      },
    });
  });

  it("falls back to ACP-standard selected results when options are missing", () => {
    const process = createProcess();
    const writeMessage = vi.fn();

    process.setSessionContext({
      sessionId: "session-1",
      provider: "codex",
      role: "CRAFTER",
    });

    (process as any).writeMessage = writeMessage;
    (process as any).handleAgentRequest({
      jsonrpc: "2.0",
      id: 11,
      method: "session/request_permission",
      params: {
        permissions: {
          file_system: {
            write: ["/tmp/outside"],
          },
        },
      },
    });

    expect(writeMessage).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      id: 11,
      result: {
        outcome: {
          outcome: "selected",
          optionId: "approved",
        },
      },
    });
  });

  it("keeps non-codex permission requests interactive unless auto-approval is enabled", () => {
    const onNotification = vi.fn();
    const process = new AcpProcess({
      command: "opencode",
      args: [],
      cwd: "/tmp",
      displayName: "OpenCode",
    }, onNotification);
    const writeMessage = vi.fn();

    process.setSessionContext({
      sessionId: "session-2",
      provider: "opencode",
      role: "CRAFTER",
    });

    (process as any).writeMessage = writeMessage;
    (process as any).handleAgentRequest({
      jsonrpc: "2.0",
      id: 8,
      method: "session/request_permission",
      params: {
        permissions: {
          file_system: {
            write: ["/tmp/outside"],
          },
        },
      },
    });

    expect(writeMessage).not.toHaveBeenCalled();
    expect(onNotification).toHaveBeenCalledWith(expect.objectContaining({
      method: "session/update",
      params: expect.objectContaining({
        update: expect.objectContaining({
          sessionUpdate: "tool_call",
          status: "waiting",
          kind: "request-permissions",
        }),
      }),
    }));
  });

  it("fails startup when process spawning is unavailable", async () => {
    isAvailableMock.mockReturnValue(false);

    const process = createProcess();

    await expect(process.start()).rejects.toThrow(
      'Process spawning is not available on this platform. Cannot start Codex.',
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("fails startup when the spawned process has no pid", async () => {
    const fakeProcess = new FakeProcess();
    fakeProcess.pid = undefined;
    spawnMock.mockReturnValue(fakeProcess);

    const process = createProcess();

    await expect(process.start()).rejects.toThrow(
      'Failed to spawn Codex - is "codex-acp" installed and in PATH?',
    );
  });

  it("forwards stderr output as process_output notifications", async () => {
    vi.useFakeTimers();
    const onNotification = vi.fn();
    const fakeProcess = new FakeProcess();
    spawnMock.mockReturnValue(fakeProcess);

    const process = createProcess(onNotification);
    const startPromise = process.start();
    await vi.advanceTimersByTimeAsync(500);
    await startPromise;

    fakeProcess.stderr.emit("data", Buffer.from("permission warning\n", "utf-8"));

    expect(onNotification).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "pending",
        update: {
          sessionUpdate: "process_output",
          source: "stderr",
          data: "permission warning\n",
          displayName: "Codex",
        },
      },
    });

    vi.useRealTimers();
  });

  it("uses structured stderr details for generic acp_status internal errors", async () => {
    vi.useFakeTimers();
    const onNotification = vi.fn();
    const fakeProcess = new FakeProcess();
    spawnMock.mockReturnValue(fakeProcess);

    const process = createProcess(onNotification);
    const startPromise = process.start();
    await vi.advanceTimersByTimeAsync(500);
    await startPromise;

    fakeProcess.stderr.emit(
      "data",
      Buffer.from(
        'ERROR codex_acp::thread: Unhandled error during turn: {"type":"error","status":400,"error":{"type":"invalid_request_error","message":"The model requires a newer version of Codex."}} Some(Other)\n',
        "utf-8",
      ),
    );
    fakeProcess.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "codex-session",
          update: {
            sessionUpdate: "acp_status",
            status: "error",
            error: "Internal error",
          },
        },
      }) + "\n", "utf-8"),
    );

    expect(onNotification).toHaveBeenLastCalledWith({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "codex-session",
        update: {
          sessionUpdate: "acp_status",
          status: "error",
          error: "The model requires a newer version of Codex.",
        },
      },
    });

    fakeProcess.stdout.emit(
      "data",
      Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "codex-session",
          update: {
            sessionUpdate: "acp_status",
            status: "error",
            error: "Internal error",
          },
        },
      }) + "\n", "utf-8"),
    );

    expect(onNotification).toHaveBeenLastCalledWith({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "codex-session",
        update: {
          sessionUpdate: "acp_status",
          status: "error",
          error: "Internal error",
        },
      },
    });

    vi.useRealTimers();
  });

  it("rejects pending requests when the process exits", async () => {
    vi.useFakeTimers();
    const fakeProcess = new FakeProcess();
    spawnMock.mockReturnValue(fakeProcess);

    const process = createProcess();
    const startPromise = process.start();
    await vi.advanceTimersByTimeAsync(500);
    await startPromise;

    const pending = process.sendRequest("initialize", { protocolVersion: 1 });
    fakeProcess.exitCode = 1;
    fakeProcess.emit("exit", 1, null);

    await expect(pending).rejects.toThrow("Codex process exited (code=1)");
    vi.useRealTimers();
  });

  it("reports an unexpected exit of a live session as an error update", async () => {
    vi.useFakeTimers();
    const onNotification = vi.fn();
    const fakeProcess = new FakeProcess();
    spawnMock.mockReturnValue(fakeProcess);

    const process = createProcess(onNotification);
    const startPromise = process.start();
    await vi.advanceTimersByTimeAsync(500);
    await startPromise;
    (process as any)._sessionId = "provider-session-1";

    fakeProcess.exitCode = null;
    fakeProcess.emit("exit", null, "SIGTERM");

    expect(onNotification).toHaveBeenCalledWith(expect.objectContaining({
      method: "session/update",
      params: expect.objectContaining({
        sessionId: "provider-session-1",
        update: expect.objectContaining({
          sessionUpdate: "error",
          error: expect.objectContaining({ code: "process_exited" }),
        }),
      }),
    }));
    vi.useRealTimers();
  });

  it("reports an external SIGTERM that dsh turns into exit code 0", async () => {
    // Observed live: `kill -TERM` on a dsh agent → "Process exited: code=0,
    // signal=null". Exit code alone cannot tell this apart from health.
    vi.useFakeTimers();
    const onNotification = vi.fn();
    const fakeProcess = new FakeProcess();
    spawnMock.mockReturnValue(fakeProcess);

    const process = createProcess(onNotification);
    const startPromise = process.start();
    await vi.advanceTimersByTimeAsync(500);
    await startPromise;
    (process as any)._sessionId = "provider-session-1";

    fakeProcess.exitCode = 0;
    fakeProcess.emit("exit", 0, null);

    const errorUpdates = onNotification.mock.calls.filter(([msg]) => (
      (msg as { params?: { update?: { sessionUpdate?: string } } }).params?.update?.sessionUpdate === "error"
    ));
    expect(errorUpdates).toHaveLength(1);
    vi.useRealTimers();
  });

  it("does not report an error when Routa itself kills the process", async () => {
    vi.useFakeTimers();
    const onNotification = vi.fn();
    const fakeProcess = new FakeProcess();
    spawnMock.mockReturnValue(fakeProcess);

    const process = createProcess(onNotification);
    const startPromise = process.start();
    await vi.advanceTimersByTimeAsync(500);
    await startPromise;
    (process as any)._sessionId = "provider-session-1";

    process.kill();

    const errorUpdates = onNotification.mock.calls.filter(([msg]) => (
      (msg as { params?: { update?: { sessionUpdate?: string } } }).params?.update?.sessionUpdate === "error"
    ));
    expect(errorUpdates).toHaveLength(0);
    vi.useRealTimers();
  });

  it("converts late stopReason responses into turn_complete notifications", () => {
    const onNotification = vi.fn();
    const process = createProcess(onNotification);

    process.setSessionContext({
      sessionId: "session-1",
      provider: "codex",
      role: "CRAFTER",
    });

    (process as any)._sessionId = "acp-session-1";
    (process as any).handleMessage({
      jsonrpc: "2.0",
      id: 3,
      result: {
        stopReason: "end_turn",
      },
    });

    expect(onNotification).toHaveBeenCalledWith({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-session-1",
        update: {
          sessionUpdate: "turn_complete",
          stopReason: "end_turn",
        },
      },
    });
  });
});

describe("AcpProcess configOptions cache", () => {
  const modelOption = (model: string) => ({
    id: "model",
    name: "Model",
    type: "select",
    currentValue: JSON.stringify(["local-7357", model]),
    options: [{ group: "local-7357", name: "local", options: [
      { value: JSON.stringify(["local-7357", "claude-opus-4-6"]), name: "opus 4.6" },
      { value: JSON.stringify(["local-7357", "claude-opus-5-5-pool"]), name: "opus 5.5" },
    ] }],
  });
  const effortOption = (value: string) => ({
    id: "reasoning_effort",
    name: "Reasoning",
    type: "select",
    currentValue: value,
    options: [{ value: "", name: "default" }, { value: "high", name: "high" }],
  });

  function createDshProcess(onNotification = vi.fn()) {
    return new AcpProcess({ command: "dsh", args: [], cwd: "/tmp", displayName: "DSH" }, onNotification);
  }

  it("caches configOptions returned by session/new", async () => {
    const proc = createDshProcess();
    const sendRequest = vi.fn(async () => ({
      sessionId: "acp-1",
      configOptions: [modelOption("claude-opus-5-5-pool"), effortOption("")],
    }));
    (proc as any).sendRequest = sendRequest;

    await proc.newSession("/tmp");

    expect(proc.getConfigOptions()?.map((o) => o.id)).toEqual(["model", "reasoning_effort"]);
  });

  it("caches configOptions returned by session/load", async () => {
    const proc = createDshProcess();
    (proc as any).sendRequest = vi.fn(async () => ({ configOptions: [modelOption("claude-opus-4-6")] }));

    await proc.loadSession("acp-1", "/tmp");

    expect(proc.getConfigOptions()?.[0]?.currentValue).toBe(JSON.stringify(["local-7357", "claude-opus-4-6"]));
  });

  it("replaces the cache on config_option_update notifications and still forwards them", () => {
    const onNotification = vi.fn();
    const proc = createDshProcess(onNotification);
    const listener = vi.fn();
    proc.setConfigOptionsListener(listener);
    const replacement = [modelOption("claude-opus-4-6"), effortOption("high")];

    (proc as any).handleMessage({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "acp-1", update: { sessionUpdate: "config_option_update", configOptions: replacement } },
    });

    expect(proc.getConfigOptions()).toEqual(replacement);
    expect(listener).toHaveBeenCalledWith(replacement);
    expect(onNotification).toHaveBeenCalledTimes(1);
  });

  it("sends session/set_config_option and replaces the cache with the result", async () => {
    const proc = createDshProcess();
    const after = [modelOption("claude-opus-5-5-pool"), effortOption("high")];
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ sessionId: "acp-1", configOptions: [modelOption("claude-opus-5-5-pool"), effortOption("")] })
      .mockResolvedValueOnce({ configOptions: after });
    (proc as any).sendRequest = sendRequest;

    await proc.newSession("/tmp");
    const result = await proc.setConfigOption("reasoning_effort", "high");

    expect(sendRequest).toHaveBeenLastCalledWith("session/set_config_option", {
      sessionId: "acp-1",
      configId: "reasoning_effort",
      value: "high",
    });
    expect(result).toEqual(after);
    expect(proc.getConfigOptions()).toEqual(after);
  });
});

describe("AcpProcess turn end after a session/prompt timeout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAvailableMock.mockReturnValue(true);
    spawnMock.mockReset();
  });

  async function startDsh(onNotification = vi.fn()) {
    vi.useFakeTimers();
    const fakeProcess = new FakeProcess();
    spawnMock.mockReturnValue(fakeProcess);
    const proc = new AcpProcess({ command: "dsh", args: [], cwd: "/tmp", displayName: "DeepSeek Harness" }, onNotification);
    const started = proc.start();
    await vi.advanceTimersByTimeAsync(500);
    await started;
    (proc as any)._sessionId = "agent-session-1";
    return { proc, fakeProcess, onNotification };
  }

  function lastRequestId(fakeProcess: FakeProcess): number {
    const writes = (fakeProcess.stdin as FakeWritable).writes.map((w) => JSON.parse(String(w)));
    return writes.filter((msg) => msg.method === "session/prompt").at(-1).id;
  }

  function updatesOf(onNotification: ReturnType<typeof vi.fn>, kind: string) {
    return onNotification.mock.calls
      .map(([msg]) => msg as { params?: { update?: Record<string, unknown> } })
      .filter((msg) => msg.params?.update?.sessionUpdate === kind);
  }

  it("turns an error answer that arrives after the 5 minute wait into an error update", async () => {
    const { proc, fakeProcess, onNotification } = await startDsh();
    const prompt = proc.prompt("agent-session-1", "run the full test suite");
    const rejected = expect(prompt).rejects.toThrow("Timeout waiting for session/prompt");
    await vi.advanceTimersByTimeAsync(300_000);
    await rejected;
    const id = lastRequestId(fakeProcess);

    // What dsh sent at 11:38 on 2026-10-23 when the RunAI account hit its rate limit.
    fakeProcess.stdout.emit("data", Buffer.from(JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: "Internal error: turn failed: usage_limit_reached trial_rate_limited" },
    }) + "\n"));

    const errors = updatesOf(onNotification, "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      method: "session/update",
      params: {
        sessionId: "agent-session-1",
        update: {
          sessionUpdate: "error",
          error: {
            code: "prompt_failed_after_timeout",
            message: expect.stringContaining("usage_limit_reached"),
          },
        },
      },
    });
    vi.useRealTimers();
  });

  it("reports every late turn end, even two in a row with the same stopReason", async () => {
    const { proc, fakeProcess, onNotification } = await startDsh();
    for (let turn = 0; turn < 2; turn += 1) {
      const prompt = proc.prompt("agent-session-1", `turn ${turn}`);
      const rejected = expect(prompt).rejects.toThrow("Timeout waiting for session/prompt");
      await vi.advanceTimersByTimeAsync(300_000);
      await rejected;
      fakeProcess.stdout.emit("data", Buffer.from(JSON.stringify({
        jsonrpc: "2.0",
        id: lastRequestId(fakeProcess),
        result: { stopReason: "end_turn" },
      }) + "\n"));
    }

    expect(updatesOf(onNotification, "turn_complete")).toHaveLength(2);
    vi.useRealTimers();
  });
});

describe("AcpProcess startup timeout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAvailableMock.mockReturnValue(true);
    spawnMock.mockReset();
  });

  it("gives a dsh agent 60 seconds, not 15, to answer session/new", async () => {
    vi.useFakeTimers();
    const fakeProcess = new FakeProcess();
    spawnMock.mockReturnValue(fakeProcess);
    const proc = new AcpProcess({ command: "/path/dsh-acp-launch.sh", args: ["--profile", "acp"], cwd: "/tmp", displayName: "DeepSeek Harness" }, vi.fn());
    const started = proc.start();
    await vi.advanceTimersByTimeAsync(500);
    await started;

    let settled = false;
    const request = proc.sendRequest("session/new", { cwd: "/tmp", mcpServers: [] });
    request.catch(() => undefined).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).toBe(false);

    const rejected = expect(request).rejects.toThrow("Timeout waiting for session/new");
    await vi.advanceTimersByTimeAsync(1_000);
    await rejected;
    vi.useRealTimers();
  });

  it("reads the startup wait from ROUTA_ACP_STARTUP_TIMEOUT_MS", () => {
    expect(resolveAcpStartupTimeoutMs({ command: "dsh" }, {})).toBe(60_000);
    expect(resolveAcpStartupTimeoutMs({ command: "npx" }, {})).toBe(120_000);
    expect(resolveAcpStartupTimeoutMs({ command: "dsh" }, { [ACP_STARTUP_TIMEOUT_ENV]: "90000" })).toBe(90_000);
    expect(resolveAcpStartupTimeoutMs({ command: "dsh" }, { [ACP_STARTUP_TIMEOUT_ENV]: "nope" })).toBe(60_000);
  });
});

describe("AcpProcess process-group lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isAvailableMock.mockReturnValue(true);
    spawnMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function startFake(pid = 43210) {
    vi.useFakeTimers();
    const fakeProcess = new FakeProcess();
    fakeProcess.pid = pid;
    spawnMock.mockReturnValue(fakeProcess);
    const proc = new AcpProcess({ command: "dsh", args: [], cwd: "/tmp", displayName: "DSH" }, vi.fn());
    const startPromise = proc.start();
    await vi.advanceTimersByTimeAsync(500);
    await startPromise;
    return { proc, fakeProcess };
  }

  it("spawns detached on POSIX so the agent gets its own process group", async () => {
    await startFake();
    expect(spawnMock.mock.calls[0]?.[2]).toMatchObject({ detached: process.platform !== "win32" });
    if (process.platform !== "win32") {
      expect(spawnMock.mock.calls[0]?.[2]?.detached).toBe(true);
    }
  });

  it("kill() sends SIGTERM to -pid and SIGKILL to -pid after 5 seconds", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const { proc } = await startFake(43210);

    proc.kill();
    expect(killSpy).toHaveBeenCalledWith(-43210, "SIGTERM");
    expect(killSpy).not.toHaveBeenCalledWith(43210, "SIGTERM");

    await vi.advanceTimersByTimeAsync(4_999);
    expect(killSpy.mock.calls.filter(([, signal]) => signal === "SIGKILL")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(killSpy).toHaveBeenCalledWith(-43210, "SIGKILL");
  });

  it("falls back to the single pid when the group signal throws ESRCH", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation((pid: number | string) => {
      if (Number(pid) < 0) {
        throw Object.assign(new Error("no such process group"), { code: "ESRCH" });
      }
      return true;
    });
    const { proc } = await startFake(43211);

    proc.kill();
    expect(killSpy).toHaveBeenCalledWith(-43211, "SIGTERM");
    expect(killSpy).toHaveBeenCalledWith(43211, "SIGTERM");

    await vi.advanceTimersByTimeAsync(5_000);
    expect(killSpy).toHaveBeenCalledWith(-43211, "SIGKILL");
    expect(killSpy).toHaveBeenCalledWith(43211, "SIGKILL");
  });

  it("never signals a missing/zero pid or the current Routa server pid", async () => {
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const failedStart = async (pid: number | undefined) => {
      const fake = new FakeProcess();
      fake.pid = pid;
      spawnMock.mockReturnValueOnce(fake);
      const proc = new AcpProcess({ command: "dsh", args: [], cwd: "/tmp", displayName: "DSH" }, vi.fn());
      const settled = proc.start().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(600);
      await settled;
      proc.kill();
      await vi.advanceTimersByTimeAsync(5_000);
      return proc;
    };

    vi.useFakeTimers();
    await failedStart(undefined);
    await failedStart(0);
    expect(killSpy).not.toHaveBeenCalled();

    const selfProc = new AcpProcess({ command: "dsh", args: [], cwd: "/tmp", displayName: "DSH" }, vi.fn());
    const selfFake = new FakeProcess();
    selfFake.pid = process.pid;
    spawnMock.mockReturnValue(selfFake);
    const startPromise = selfProc.start();
    await vi.advanceTimersByTimeAsync(500);
    await startPromise;
    selfProc.kill();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(killSpy).not.toHaveBeenCalled();
  });
});
