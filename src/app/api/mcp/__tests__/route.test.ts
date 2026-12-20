/**
 * Route-level tests for /api/mcp session cleanup:
 * auto-init must reuse the first transport/server pair (no orphan leak),
 * failed auto-init must close the pair, and DELETE must close both.
 *
 * @vitest-environment node
 */

import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type FakeTransportInstance = {
  sessionId: string;
  initialized: boolean;
  closeCalls: number;
  handleCalls: Array<{ method: string }>;
  options: Record<string, unknown>;
  onclose?: () => void;
  handleRequest: (request: Request) => Promise<Response>;
  close: () => Promise<void>;
};

const h = vi.hoisted(() => {
  const instances: FakeTransportInstance[] = [];
  const servers: Array<{ connect: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
  let initShouldFail = false;

  class FakeTransport {
    sessionId: string;
    initialized = false;
    closeCalls = 0;
    handleCalls: Array<{ method: string }> = [];
    options: Record<string, unknown>;
    onclose?: () => void;

    constructor(options: Record<string, unknown>) {
      this.options = options;
      const generator = options.sessionIdGenerator as (() => string) | undefined;
      this.sessionId = generator ? generator() : "no-session";
      instances.push(this as unknown as FakeTransportInstance);
    }

    async handleRequest(request: Request): Promise<Response> {
      const method = request.method.toUpperCase();
      if (method === "DELETE") {
        await this.close();
        return new Response(null, { status: 200 });
      }
      let body: Record<string, unknown> | undefined;
      try {
        body = await request.clone().json() as Record<string, unknown>;
      } catch {
        body = undefined;
      }
      const rpcMethod = typeof body?.method === "string" ? body.method : "unknown";
      this.handleCalls.push({ method: rpcMethod });

      if (rpcMethod === "initialize") {
        if (initShouldFail) {
          return new Response(JSON.stringify({ error: "init failed" }), {
            status: 500,
            headers: { "Content-Type": "application/json" },
          });
        }
        this.initialized = true;
        const onInit = this.options.onsessioninitialized as ((sid: string) => void) | undefined;
        onInit?.(this.sessionId);
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: body?.id ?? null, result: {} }), {
          status: 200,
          headers: { "Content-Type": "application/json", "mcp-session-id": this.sessionId },
        });
      }

      if (!this.initialized) {
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: body?.id ?? null,
          error: { code: -32000, message: "Bad Request: Server not initialized" },
        }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response(JSON.stringify({
        jsonrpc: "2.0",
        id: body?.id ?? null,
        result: { ok: true },
      }), {
        status: 200,
        headers: { "Content-Type": "application/json", "mcp-session-id": this.sessionId },
      });
    }

    async close(): Promise<void> {
      this.closeCalls++;
      if (this.closeCalls === 1) {
        this.onclose?.();
      }
    }
  }

  const createRoutaMcpServer = vi.fn(() => {
    const server = {
      connect: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    servers.push(server);
    return { server, system: {}, toolManager: {} };
  });

  return {
    instances,
    servers,
    FakeTransport,
    createRoutaMcpServer,
    setInitShouldFail: (value: boolean) => {
      initShouldFail = value;
    },
  };
});

vi.mock("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js", () => ({
  WebStandardStreamableHTTPServerTransport: h.FakeTransport,
}));

vi.mock("@/core/mcp/routa-mcp-server", () => ({
  createRoutaMcpServer: h.createRoutaMcpServer,
}));

vi.mock("@/core/mcp/tool-mode-config", () => ({
  getGlobalToolMode: () => "essential",
}));

vi.mock("@/core/mcp/mcp-server-profiles", () => ({
  resolveMcpServerProfile: () => undefined,
}));

import { getMcpSessionRegistry } from "../mcp-session-registry";
import { DELETE, POST } from "../route";

const REGISTRY_GLOBAL_KEY = "__routa_mcp_session_registry__";

function postRequest(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new NextRequest("http://localhost/api/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Routa-Workspace-Id": "ws-1",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

describe("/api/mcp route session lifecycle", () => {
  beforeEach(async () => {
    const existing = (globalThis as Record<string, unknown>)[REGISTRY_GLOBAL_KEY] as
      | ReturnType<typeof getMcpSessionRegistry>
      | undefined;
    if (existing) await existing.dispose();
    delete (globalThis as Record<string, unknown>)[REGISTRY_GLOBAL_KEY];
    h.instances.length = 0;
    h.servers.length = 0;
    h.createRoutaMcpServer.mockClear();
    h.setInitShouldFail(false);
  });

  afterEach(async () => {
    const existing = (globalThis as Record<string, unknown>)[REGISTRY_GLOBAL_KEY] as
      | ReturnType<typeof getMcpSessionRegistry>
      | undefined;
    if (existing) await existing.dispose();
    delete (globalThis as Record<string, unknown>)[REGISTRY_GLOBAL_KEY];
  });

  it("auto-initializes a stale session by reusing the first transport/server pair", async () => {
    const response = await POST(postRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
      { "Mcp-Session-Id": "stale-session-id" },
    ));

    expect(response.status).toBe(200);
    expect(response.headers.get("mcp-session-id")).toBe(h.instances[0].sessionId);

    // No double creation: one transport, one server, both still alive.
    expect(h.instances).toHaveLength(1);
    expect(h.servers).toHaveLength(1);
    expect(h.instances[0].closeCalls).toBe(0);
    expect(h.servers[0].close).not.toHaveBeenCalled();

    const registry = getMcpSessionRegistry();
    expect(registry.size).toBe(1);
    expect(registry.hasSession(h.instances[0].sessionId)).toBe(true);

    // Original 400 + initialize + notifications/initialized + retried request.
    expect(h.instances[0].handleCalls.map((call) => call.method)).toEqual([
      "tools/list",
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
  });

  it("closes both transport and server when auto-initialization fails", async () => {
    h.setInitShouldFail(true);
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await POST(postRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { "Mcp-Session-Id": "stale-session-id" },
    ));

    expect(response.status).toBe(400);
    expect(h.instances).toHaveLength(1);
    expect(h.instances[0].closeCalls).toBeGreaterThanOrEqual(1);
    expect(h.servers[0].close).toHaveBeenCalledTimes(1);
    expect(getMcpSessionRegistry().size).toBe(0);
    errorLog.mockRestore();
  });

  it("closes transport and server and removes the session on DELETE", async () => {
    const initResponse = await POST(postRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    }));
    expect(initResponse.status).toBe(200);

    const transport = h.instances[0];
    const server = h.servers[0];
    expect(getMcpSessionRegistry().hasSession(transport.sessionId)).toBe(true);

    const deleteResponse = await DELETE(new NextRequest("http://localhost/api/mcp", {
      method: "DELETE",
      headers: { "Mcp-Session-Id": transport.sessionId },
    }));

    expect(deleteResponse.status).toBe(200);
    expect(getMcpSessionRegistry().size).toBe(0);
    expect(transport.closeCalls).toBeGreaterThanOrEqual(1);
    expect(server.close).toHaveBeenCalledTimes(1);
  });
});