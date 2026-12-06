import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MCP_AUTH_CONTEXT_PROP,
  runWithMcpToolAuthContext,
  type McpToolAuthContext,
  type ToolExtra,
} from "@/server/mcp/context";

const mocks = vi.hoisted(() => {
  const kvStore = new Map<string, string>();
  const kvGet = vi.fn(async (key: string) => kvStore.get(key) ?? null);
  const kvPut = vi.fn(
    async (
      key: string,
      value: string,
      _options?: { expirationTtl?: number },
    ) => {
      kvStore.set(key, value);
    },
  );
  const env: { KV?: { get: typeof kvGet; put: typeof kvPut } } = {
    KV: { get: kvGet, put: kvPut },
  };
  return {
    captureServerError: vi.fn(),
    captureServerEvent: vi.fn(),
    recordExternalMcpToolCall: vi.fn(),
    incrementSelfHostMcpToolCallCount: vi.fn(),
    kvStore,
    kvGet,
    kvPut,
    env,
  };
});

vi.mock("cloudflare:workers", () => ({
  env: mocks.env,
  waitUntil: (promise: Promise<unknown>) => void promise,
}));

vi.mock("@/server/lib/posthog", () => ({
  captureServerError: mocks.captureServerError,
  captureServerEvent: mocks.captureServerEvent,
}));

vi.mock("@/server/features/activation/mcpActivation", () => ({
  recordExternalMcpToolCall: mocks.recordExternalMcpToolCall,
}));

vi.mock("@/server/lib/self-host-telemetry", () => ({
  incrementSelfHostMcpToolCallCount: mocks.incrementSelfHostMcpToolCallCount,
}));

function okResult(): CallToolResult {
  return { content: [{ type: "text", text: "ok" }], structuredContent: {} };
}

const baseServiceContext: McpToolAuthContext = {
  userId: "owner",
  userEmail: "owner@example.com",
  organizationId: "delegated-owner",
  clientId: "client-1",
  scopes: ["mcp:read"],
  audience: "https://open-seo.test/mcp",
  subject: "service:client-1",
  baseUrl: "https://open-seo.test",
  serviceProjectIds: ["project-1"],
  serviceResearchDailyCap: 2,
};

const toolExtra: ToolExtra = {
  signal: new AbortController().signal,
  requestId: 1,
  authInfo: {
    token: "fixture",
    clientId: "client-1",
    scopes: ["mcp:read"],
    extra: { [MCP_AUTH_CONTEXT_PROP]: baseServiceContext },
  },
  sendNotification: vi.fn(),
  sendRequest: vi.fn(),
};

describe("service budgeted research cap enforcement", () => {
  beforeEach(() => {
    mocks.captureServerError.mockReset();
    mocks.captureServerEvent.mockReset();
    mocks.recordExternalMcpToolCall.mockReset();
    mocks.incrementSelfHostMcpToolCallCount.mockReset();
    mocks.kvStore.clear();
    mocks.kvGet.mockReset();
    mocks.kvGet.mockImplementation(
      async (key: string) => mocks.kvStore.get(key) ?? null,
    );
    mocks.kvPut.mockReset();
    mocks.kvPut.mockImplementation(
      async (
        key: string,
        value: string,
        _options?: { expirationTtl?: number },
      ) => {
        mocks.kvStore.set(key, value);
      },
    );
    mocks.env.KV = { get: mocks.kvGet, put: mocks.kvPut };
  });

  it("enforces the UTC-day KV cap and leaves read-only tools unaffected", async () => {
    const { instrumentMcpToolHandler } = await import("./instrumentation");
    const researchHandler = vi.fn().mockResolvedValue(okResult());
    const readHandler = vi.fn().mockResolvedValue(okResult());
    const expectedKey = `mcp:service:research-cap:client-1:${new Date().toISOString().slice(0, 10)}`;

    const wrappedResearch = instrumentMcpToolHandler(
      "get_serp_results",
      undefined,
      researchHandler,
    );
    const wrappedRead = instrumentMcpToolHandler(
      "get_search_console_performance",
      undefined,
      readHandler,
    );

    await runWithMcpToolAuthContext(baseServiceContext, () =>
      wrappedResearch({ projectId: "project-1" }, toolExtra),
    );
    await runWithMcpToolAuthContext(baseServiceContext, () =>
      wrappedResearch({ projectId: "project-1" }, toolExtra),
    );

    expect(researchHandler).toHaveBeenCalledTimes(2);
    expect(mocks.kvPut).toHaveBeenNthCalledWith(1, expectedKey, "1", {
      expirationTtl: 172_800,
    });
    expect(mocks.kvPut).toHaveBeenNthCalledWith(2, expectedKey, "2", {
      expirationTtl: 172_800,
    });

    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrappedResearch({ projectId: "project-1" }, toolExtra),
      ),
    ).rejects.toThrow("Daily service research cap reached (2/2)");
    expect(researchHandler).toHaveBeenCalledTimes(2);
    expect(mocks.kvPut).toHaveBeenCalledTimes(2);

    // Read-only tools never consume or fail on the daily research cap.
    mocks.kvGet.mockClear();
    mocks.kvPut.mockClear();
    await runWithMcpToolAuthContext(baseServiceContext, () =>
      wrappedRead({ projectId: "project-1" }, toolExtra),
    );
    expect(readHandler).toHaveBeenCalledOnce();
    expect(mocks.kvGet).not.toHaveBeenCalled();
    expect(mocks.kvPut).not.toHaveBeenCalled();
  });

  it.each([
    "get_serp_results",
    "get_keyword_metrics",
    "research_keywords",
    "find_serp_competitors",
    "get_domain_keyword_suggestions",
  ])(
    "rejects budgeted research tool %s when cap is unset",
    async (toolName) => {
      const { instrumentMcpToolHandler } = await import("./instrumentation");
      const handler = vi.fn();
      const wrapped = instrumentMcpToolHandler(toolName, undefined, handler);
      const readOnlyContext: McpToolAuthContext = {
        ...baseServiceContext,
        serviceResearchDailyCap: undefined,
      };
      await expect(
        runWithMcpToolAuthContext(readOnlyContext, () =>
          wrapped({ projectId: "project-1" }, toolExtra),
        ),
      ).rejects.toThrow("FORBIDDEN");
      expect(handler).not.toHaveBeenCalled();
      expect(mocks.kvGet).not.toHaveBeenCalled();
      expect(mocks.kvPut).not.toHaveBeenCalled();
    },
  );

  it.each([
    "save_keywords",
    "run_site_audit",
    "get_audit_status",
    "get_backlinks_profile",
    "future_tool",
  ])("blocks non-allowlisted %s even when cap > 0", async (toolName) => {
    const { instrumentMcpToolHandler } = await import("./instrumentation");
    const handler = vi.fn();
    const wrapped = instrumentMcpToolHandler(toolName, undefined, handler);
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrapped({ projectId: "project-1" }, toolExtra),
      ),
    ).rejects.toThrow("FORBIDDEN");
    expect(handler).not.toHaveBeenCalled();
    expect(mocks.kvGet).not.toHaveBeenCalled();
    expect(mocks.kvPut).not.toHaveBeenCalled();
  });

  it("rejects disallowed projectId before consuming research cap", async () => {
    const { instrumentMcpToolHandler } = await import("./instrumentation");
    const handler = vi.fn();
    const wrapped = instrumentMcpToolHandler(
      "get_serp_results",
      undefined,
      handler,
    );
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrapped({ projectId: "project-2" }, toolExtra),
      ),
    ).rejects.toThrow("FORBIDDEN");
    expect(handler).not.toHaveBeenCalled();
    expect(mocks.kvGet).not.toHaveBeenCalled();
    expect(mocks.kvPut).not.toHaveBeenCalled();
  });

  it("fails closed when KV is unavailable, rejects, or holds an invalid counter", async () => {
    const { instrumentMcpToolHandler } = await import("./instrumentation");
    const handler = vi.fn();
    const wrapped = instrumentMcpToolHandler(
      "research_keywords",
      undefined,
      handler,
    );

    mocks.env.KV = undefined;
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrapped({ projectId: "project-1" }, toolExtra),
      ),
    ).rejects.toThrow("Service research cap storage unavailable");

    mocks.env.KV = { get: mocks.kvGet, put: mocks.kvPut };
    mocks.kvGet.mockRejectedValueOnce(new Error("kv read outage"));
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrapped({ projectId: "project-1" }, toolExtra),
      ),
    ).rejects.toThrow("Service research cap storage unavailable");

    mocks.kvGet.mockResolvedValueOnce("corrupt");
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrapped({ projectId: "project-1" }, toolExtra),
      ),
    ).rejects.toThrow(
      "Service research cap storage returned an invalid counter",
    );

    mocks.kvGet.mockResolvedValueOnce(null);
    mocks.kvPut.mockRejectedValueOnce(new Error("kv write outage"));
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrapped({ projectId: "project-1" }, toolExtra),
      ),
    ).rejects.toThrow("Service research cap storage unavailable");

    expect(handler).not.toHaveBeenCalled();
  });
});
