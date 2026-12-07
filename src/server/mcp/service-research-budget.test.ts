import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  MCP_AUTH_CONTEXT_PROP,
  runWithMcpToolAuthContext,
  type McpToolAuthContext,
  type ToolExtra,
} from "@/server/mcp/context";

type BudgetRow = { count: number; cap: number; updatedAt: string };
type BucketCountRow = { bucket_key: string; count: number };

type PreparedStatementMock = {
  params: unknown[];
  bind: (...params: unknown[]) => PreparedStatementMock;
  run: () => Promise<{ success: true }>;
  all: () => Promise<{ results: BucketCountRow[] }>;
};

type FakeD1 = {
  prepare: ReturnType<typeof vi.fn>;
  store: Map<string, BudgetRow>;
  upsertCalls: number;
  failTableCreate: boolean;
  failUpsert: Error | null;
};

function createFakeD1(): FakeD1 {
  const store = new Map<string, BudgetRow>();
  const fake: FakeD1 = {
    store,
    upsertCalls: 0,
    failTableCreate: false,
    failUpsert: null,
    prepare: vi.fn(),
  };

  fake.prepare.mockImplementation((sql: string) => {
    const stmt: PreparedStatementMock = {
      params: [],
      bind(...params: unknown[]) {
        stmt.params = params;
        return stmt;
      },
      async run() {
        if (sql.includes("CREATE TABLE")) {
          if (fake.failTableCreate) throw new Error("D1 bootstrap error");
          return { success: true };
        }
        fake.upsertCalls += 1;
        if (fake.failUpsert) throw fake.failUpsert;
        const [dayKey, dailyCap, monthKey, monthlyCap, updatedAt] = stmt.params;
        if (
          typeof dayKey !== "string" ||
          typeof dailyCap !== "number" ||
          typeof monthKey !== "string" ||
          typeof monthlyCap !== "number" ||
          typeof updatedAt !== "string"
        ) {
          throw new Error("Invalid bind parameters");
        }
        // Emulates SQLite atomic multi-row UPSERT with CHECK (count <= cap).
        const snapshot = new Map<string, BudgetRow>();
        for (const [k, v] of store.entries()) snapshot.set(k, { ...v });
        try {
          for (const [key, cap] of [
            [dayKey, dailyCap],
            [monthKey, monthlyCap],
          ] as const) {
            const nextCount = (store.get(key)?.count ?? 0) + 1;
            if (nextCount > cap) {
              throw new Error(
                "D1_ERROR: CHECK constraint failed: count <= cap: SQLITE_CONSTRAINT",
              );
            }
            store.set(key, { count: nextCount, cap, updatedAt });
          }
          return { success: true };
        } catch (error) {
          store.clear();
          for (const [k, v] of snapshot.entries()) store.set(k, v);
          throw error;
        }
      },
      async all() {
        const results: BucketCountRow[] = [];
        for (const param of stmt.params) {
          if (typeof param !== "string") continue;
          const row = store.get(param);
          if (row) results.push({ bucket_key: param, count: row.count });
        }
        return { results };
      },
    };
    return stmt;
  });

  return fake;
}

const mocks = vi.hoisted(() => ({
  captureServerError: vi.fn(),
  captureServerEvent: vi.fn(),
  recordExternalMcpToolCall: vi.fn(),
  incrementSelfHostMcpToolCallCount: vi.fn(),
  env: {} as { DB?: FakeD1 },
}));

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

const okResult = (): CallToolResult => ({
  content: [{ type: "text", text: "ok" }],
  structuredContent: {},
});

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
  serviceResearchMonthlyCap: 5,
};

const humanContext: McpToolAuthContext = {
  userId: "owner",
  userEmail: "owner@example.com",
  organizationId: "delegated-owner",
  clientId: null,
  scopes: ["mcp:read"],
  audience: "https://open-seo.test/mcp",
  subject: "owner",
  baseUrl: "https://open-seo.test",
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

describe("service budgeted research hard cap enforcement", () => {
  let db: FakeD1;

  beforeEach(() => {
    mocks.captureServerError.mockReset();
    mocks.captureServerEvent.mockReset();
    mocks.recordExternalMcpToolCall.mockReset();
    mocks.incrementSelfHostMcpToolCallCount.mockReset();
    db = createFakeD1();
    mocks.env.DB = db;
  });

  it("atomically enforces UTC-day cap in D1 and leaves read-only tools unaffected", async () => {
    const { instrumentMcpToolHandler } = await import("./instrumentation");
    const researchHandler = vi.fn().mockResolvedValue(okResult());
    const readHandler = vi.fn().mockResolvedValue(okResult());
    const now = new Date();
    const dayKey = `day:client-1:${now.toISOString().slice(0, 10)}`;
    const monthKey = `month:client-1:${now.toISOString().slice(0, 7)}`;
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
    const run = (kw: string) =>
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrappedResearch(
          { projectId: "project-1", queries: [{ keyword: kw }] },
          toolExtra,
        ),
      );

    await run("a");
    await run("b");
    expect(researchHandler).toHaveBeenCalledTimes(2);
    expect(db.store.get(dayKey)?.count).toBe(2);
    expect(db.store.get(monthKey)?.count).toBe(2);

    await expect(run("c")).rejects.toThrow(
      "Daily service research cap reached (2/2)",
    );
    expect(researchHandler).toHaveBeenCalledTimes(2);
    expect(db.store.get(dayKey)?.count).toBe(2);
    expect(db.store.get(monthKey)?.count).toBe(2);

    const beforeRead = db.upsertCalls;
    await runWithMcpToolAuthContext(baseServiceContext, () =>
      wrappedRead({ projectId: "project-1" }, toolExtra),
    );
    expect(readHandler).toHaveBeenCalledOnce();
    expect(db.upsertCalls).toBe(beforeRead);
  });

  it("enforces monthly cap atomically and rolls back the daily increment", async () => {
    const { instrumentMcpToolHandler } = await import("./instrumentation");
    const researchHandler = vi.fn().mockResolvedValue(okResult());
    const wrapped = instrumentMcpToolHandler(
      "find_serp_competitors",
      undefined,
      researchHandler,
    );
    const tightMonth: McpToolAuthContext = {
      ...baseServiceContext,
      serviceResearchDailyCap: 10,
      serviceResearchMonthlyCap: 2,
    };
    const now = new Date();
    const dayKey = `day:client-1:${now.toISOString().slice(0, 10)}`;
    const monthKey = `month:client-1:${now.toISOString().slice(0, 7)}`;
    const run = (kw: string) =>
      runWithMcpToolAuthContext(tightMonth, () =>
        wrapped({ projectId: "project-1", keywords: [kw] }, toolExtra),
      );

    await run("x");
    await run("y");
    await expect(run("z")).rejects.toThrow(
      "Monthly service research cap reached (2/2)",
    );
    expect(researchHandler).toHaveBeenCalledTimes(2);
    expect(db.store.get(dayKey)?.count).toBe(2);
    expect(db.store.get(monthKey)?.count).toBe(2);
  });

  it("serializes parallel bursts so concurrent calls cannot exceed cap", async () => {
    const { instrumentMcpToolHandler } = await import("./instrumentation");
    const researchHandler = vi.fn().mockResolvedValue(okResult());
    const wrapped = instrumentMcpToolHandler(
      "get_serp_results",
      undefined,
      researchHandler,
    );
    const outcomes = await Promise.allSettled(
      Array.from({ length: 5 }, (_, idx) =>
        runWithMcpToolAuthContext(baseServiceContext, () =>
          wrapped(
            { projectId: "project-1", queries: [{ keyword: `k-${idx}` }] },
            toolExtra,
          ),
        ),
      ),
    );
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(2);
    expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(3);
    expect(researchHandler).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      "get_serp_results",
      {
        projectId: "project-1",
        queries: [
          { keyword: "1" },
          { keyword: "2" },
          { keyword: "3" },
          { keyword: "4" },
        ],
      },
      "at most 3 queries",
    ],
    [
      "research_keywords",
      {
        projectId: "project-1",
        seeds: [{ seed: "a" }, { seed: "b" }, { seed: "c" }],
      },
      "at most 2 seeds",
    ],
    [
      "research_keywords",
      { projectId: "project-1", seeds: [{ seed: "a" }], resultLimit: 300 },
      "resultLimit at most 150",
    ],
    [
      "research_keywords",
      {
        projectId: "project-1",
        seeds: [{ seed: "a" }],
        includeClickstreamData: true,
      },
      "includeClickstreamData",
    ],
    [
      "get_keyword_metrics",
      { projectId: "project-1", keywords: ["a"], includeClickstreamData: true },
      "includeClickstreamData",
    ],
    [
      "get_keyword_metrics",
      {
        projectId: "project-1",
        keywords: Array.from({ length: 201 }, (_, i) => `kw-${i}`),
      },
      "at most 200 keywords",
    ],
  ])(
    "rejects clamped service args for %s before consuming D1 budget",
    async (toolName, args, expectedMessage) => {
      const { instrumentMcpToolHandler } = await import("./instrumentation");
      const handler = vi.fn().mockResolvedValue(okResult());
      const wrapped = instrumentMcpToolHandler(toolName, undefined, handler);
      await expect(
        runWithMcpToolAuthContext(baseServiceContext, () =>
          wrapped(args, toolExtra),
        ),
      ).rejects.toThrow(expectedMessage);
      expect(handler).not.toHaveBeenCalled();
      expect(db.upsertCalls).toBe(0);
    },
  );

  it("does not clamp human callers and rejects disabled/forbidden/disallowed service calls", async () => {
    const { instrumentMcpToolHandler } = await import("./instrumentation");
    const handler = vi.fn().mockResolvedValue(okResult());
    const research = instrumentMcpToolHandler(
      "research_keywords",
      undefined,
      handler,
    );

    await runWithMcpToolAuthContext(humanContext, () =>
      research(
        {
          projectId: "project-1",
          seeds: [{ seed: "1" }, { seed: "2" }, { seed: "3" }],
          resultLimit: 500,
          includeClickstreamData: true,
        },
        toolExtra,
      ),
    );
    expect(handler).toHaveBeenCalledOnce();
    expect(db.upsertCalls).toBe(0);

    const readOnly: McpToolAuthContext = {
      ...baseServiceContext,
      serviceResearchDailyCap: undefined,
      serviceResearchMonthlyCap: undefined,
    };
    await expect(
      runWithMcpToolAuthContext(readOnly, () =>
        research({ projectId: "project-1", seeds: [{ seed: "a" }] }, toolExtra),
      ),
    ).rejects.toThrow("FORBIDDEN");

    const forbidden = instrumentMcpToolHandler(
      "save_keywords",
      undefined,
      vi.fn(),
    );
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        forbidden({ projectId: "project-1" }, toolExtra),
      ),
    ).rejects.toThrow("FORBIDDEN");

    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        research({ projectId: "project-2", seeds: [{ seed: "a" }] }, toolExtra),
      ),
    ).rejects.toThrow("FORBIDDEN");
    expect(db.upsertCalls).toBe(0);
  });

  it("fails closed when D1 is unavailable, bootstrap fails, or upsert errors", async () => {
    const { instrumentMcpToolHandler } = await import("./instrumentation");
    const handler = vi.fn();
    const wrapped = instrumentMcpToolHandler(
      "research_keywords",
      undefined,
      handler,
    );

    mocks.env.DB = undefined;
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrapped({ projectId: "project-1", seeds: [{ seed: "a" }] }, toolExtra),
      ),
    ).rejects.toThrow("Service research cap storage unavailable");

    const failBoot = createFakeD1();
    failBoot.failTableCreate = true;
    mocks.env.DB = failBoot;
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrapped({ projectId: "project-1", seeds: [{ seed: "a" }] }, toolExtra),
      ),
    ).rejects.toThrow("Service research cap storage unavailable");

    const failUpsert = createFakeD1();
    failUpsert.failUpsert = new Error("D1 network timeout");
    mocks.env.DB = failUpsert;
    await expect(
      runWithMcpToolAuthContext(baseServiceContext, () =>
        wrapped({ projectId: "project-1", seeds: [{ seed: "a" }] }, toolExtra),
      ),
    ).rejects.toThrow("Service research cap storage unavailable");
    expect(handler).not.toHaveBeenCalled();
  });
});
