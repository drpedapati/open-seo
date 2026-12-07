import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { runWithMcpToolAuthContext } from "./context";
import {
  SERVICE_BUDGETED_RESEARCH_TOOLS,
  SERVICE_READ_TOOLS,
} from "./service-policy";

const mocks = vi.hoisted(() => {
  const dbStore = new Map<string, number>();
  const dbPrepare = vi.fn((sql: string) => {
    let params: unknown[] = [];
    const stmt = {
      bind(...next: unknown[]) {
        params = next;
        return stmt;
      },
      async run() {
        if (sql.includes("CREATE TABLE")) return { success: true };
        const [dayKey, dailyCap, monthKey, monthlyCap] = params;
        if (
          typeof dayKey !== "string" ||
          typeof dailyCap !== "number" ||
          typeof monthKey !== "string" ||
          typeof monthlyCap !== "number"
        ) {
          throw new Error("Invalid bind parameters");
        }
        const dayNext = (dbStore.get(dayKey) ?? 0) + 1;
        const monthNext = (dbStore.get(monthKey) ?? 0) + 1;
        if (dayNext > dailyCap || monthNext > monthlyCap) {
          throw new Error(
            "D1_ERROR: CHECK constraint failed: count <= cap: SQLITE_CONSTRAINT",
          );
        }
        dbStore.set(dayKey, dayNext);
        dbStore.set(monthKey, monthNext);
        return { success: true };
      },
      async all() {
        const results: { bucket_key: string; count: number }[] = [];
        for (const key of params) {
          if (typeof key !== "string") continue;
          const count = dbStore.get(key);
          if (count !== undefined) results.push({ bucket_key: key, count });
        }
        return { results };
      },
    };
    return stmt;
  });
  const env: {
    AUTH_MODE: string;
    DB?: { prepare: typeof dbPrepare };
  } = {
    AUTH_MODE: "cloudflare_access",
    DB: { prepare: dbPrepare },
  };
  return {
    getProjectForOrganization: vi.fn(),
    listProjects: vi.fn(),
    getAuditForProject: vi.fn(),
    getConfigById: vi.fn(),
    getSavedKeywords: vi.fn(),
    getConfigsForProject: vi.fn(),
    serpLive: vi.fn(),
    paid: vi.fn((): unknown => {
      throw new Error("Paid provider must not be called");
    }),
    dbStore,
    dbPrepare,
    env,
  };
});
vi.mock("cloudflare:workers", () => ({
  env: mocks.env,
  waitUntil: vi.fn(),
}));
vi.mock("@/server/lib/dataforseo", () => ({
  createDataforseoClient: mocks.paid,
  fetchKeywordMetricsForList: mocks.paid,
}));
vi.mock("@/server/features/projects/services/ProjectService", () => ({
  ProjectService: {
    getProjectForOrganization: mocks.getProjectForOrganization,
    listProjects: mocks.listProjects,
  },
}));
vi.mock("@/server/features/keywords/services/KeywordResearchService", () => ({
  KeywordResearchService: {
    getSavedKeywords: mocks.getSavedKeywords,
  },
}));
vi.mock("@/server/features/audit/repositories/AuditRepository", () => ({
  AuditRepository: {
    getAuditForProject: mocks.getAuditForProject,
  },
}));
vi.mock(
  "@/server/features/rank-tracking/repositories/RankTrackingRepository",
  () => ({
    RankTrackingRepository: {
      getConfigById: mocks.getConfigById,
      getConfigsForProject: mocks.getConfigsForProject,
    },
  }),
);

const context = {
  userId: "owner",
  userEmail: "owner@example.com",
  organizationId: "delegated-owner",
  subject: "service:fixture.access",
  clientId: "fixture.access",
  scopes: ["mcp:read"],
  audience: "https://open-seo.test/mcp",
  baseUrl: "https://open-seo.test",
  serviceProjectIds: ["project-1"],
};
let client: Client;
let server: McpServer;
beforeEach(async () => {
  mocks.paid.mockReset();
  mocks.paid.mockImplementation(() => {
    throw new Error("Paid provider must not be called");
  });
  mocks.serpLive.mockReset();
  mocks.dbStore.clear();
  mocks.dbPrepare.mockClear();
  mocks.env.DB = { prepare: mocks.dbPrepare };
  vi.stubGlobal("fetch", mocks.paid);
  mocks.getProjectForOrganization.mockResolvedValue({
    id: "project-1",
    locationCode: 2840,
    languageCode: "en",
  });
  mocks.listProjects.mockResolvedValue([
    {
      id: "project-1",
      name: "Allowed",
      domain: "allowed.test",
      locationCode: 2840,
      languageCode: "en",
    },
    {
      id: "project-2",
      name: "Hidden",
      domain: "hidden.test",
      locationCode: 2840,
      languageCode: "en",
    },
  ]);
  mocks.getSavedKeywords.mockResolvedValue({
    rows: [],
    totalCount: 0,
    tags: [],
  });
  mocks.getConfigsForProject.mockResolvedValue([]);
  mocks.getConfigById.mockResolvedValue(null);
  mocks.getAuditForProject.mockResolvedValue(null);
  const { registerOpenSeoMcpTools } = await import("./server");
  server = new McpServer({ name: "fixture", version: "1" });
  registerOpenSeoMcpTools(server, true);
  client = new Client({ name: "fixture", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
});
afterEach(async () => {
  await client?.close();
  await server?.close();
  vi.unstubAllGlobals();
});
function call(name: string, args: Record<string, unknown> = {}) {
  return runWithMcpToolAuthContext(context, () =>
    client.callTool({ name, arguments: args }),
  );
}

it("advertises exactly the reviewed read tools and rejects paid, mutation and unknown calls", async () => {
  const listed = await client.listTools();
  expect(listed.tools.map((tool) => tool.name).toSorted()).toEqual(
    [...SERVICE_READ_TOOLS].toSorted(),
  );
  for (const name of [
    "research_keywords",
    "save_keywords",
    "run_site_audit",
    "get_audit_status",
    "future_tool",
  ]) {
    expect((await call(name, { projectId: "project-1" })).isError).toBe(true);
  }
  expect(mocks.paid).not.toHaveBeenCalled();
});

it("identifies the machine separately and lists only configured projects", async () => {
  expect((await call("whoami")).structuredContent).toMatchObject({
    serviceActor: context.subject,
    userId: "owner",
  });
  const result = await call("list_projects");
  expect(result.structuredContent).toMatchObject({
    projects: [{ id: "project-1" }],
  });
  expect(JSON.stringify(result)).not.toContain("Hidden");
  expect(JSON.stringify(result)).not.toContain("project-2");
  expect(mocks.paid).not.toHaveBeenCalled();
});

it("rejects a project outside the service list before any data lookup", async () => {
  expect(
    (await call("list_saved_keywords", { projectId: "project-2" })).isError,
  ).toBe(true);
  expect(mocks.getProjectForOrganization).not.toHaveBeenCalled();
  expect(mocks.getSavedKeywords).not.toHaveBeenCalled();
});

it("also enforces current organization ownership on an allowed project ID", async () => {
  mocks.getProjectForOrganization.mockResolvedValue(null);
  expect(
    (await call("list_saved_keywords", { projectId: "project-1" })).isError,
  ).toBe(true);
  expect(mocks.getSavedKeywords).not.toHaveBeenCalled();
});

it("reads empty saved state without refreshing paid data", async () => {
  expect(
    (await call("list_saved_keywords", { projectId: "project-1" })).isError,
  ).not.toBe(true);
  expect(
    (await call("get_rank_tracker", { projectId: "project-1" })).isError,
  ).not.toBe(true);
  expect(mocks.paid).not.toHaveBeenCalled();
});

it("scopes nested audit and tracker IDs to the permitted project", async () => {
  expect(
    (
      await call("get_audit_pages", {
        projectId: "project-1",
        auditId: "other-audit",
      })
    ).isError,
  ).toBe(true);
  expect(mocks.getAuditForProject).toHaveBeenCalledWith(
    "other-audit",
    "project-1",
  );
  await call("get_rank_tracker", {
    projectId: "project-1",
    trackerId: "other-tracker",
  });
  expect(mocks.getConfigById).toHaveBeenCalledWith({
    configId: "other-tracker",
    projectId: "project-1",
  });
  expect(mocks.paid).not.toHaveBeenCalled();
});

it("exposes budgeted research tools when cap > 0, enforces KV cap, keeps excluded tools hidden, and fails closed on KV errors", async () => {
  const { registerOpenSeoMcpTools } = await import("./server");
  const budgetedServer = new McpServer({ name: "budgeted", version: "1" });
  registerOpenSeoMcpTools(budgetedServer, true, true);
  const budgetedClient = new Client({ name: "budgeted", version: "1" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([budgetedClient.connect(ct), budgetedServer.connect(st)]);

  const budgetedContext = {
    ...context,
    serviceResearchDailyCap: 2,
    serviceResearchMonthlyCap: 10,
  };
  const callBudgeted = (name: string, args: Record<string, unknown> = {}) =>
    runWithMcpToolAuthContext(budgetedContext, () =>
      budgetedClient.callTool({ name, arguments: args }),
    );

  try {
    const listed = await budgetedClient.listTools();
    expect(listed.tools.map((tool) => tool.name).toSorted()).toEqual(
      [...SERVICE_READ_TOOLS, ...SERVICE_BUDGETED_RESEARCH_TOOLS].toSorted(),
    );

    // Non-allowlisted tools stay hidden and denied even when cap > 0.
    for (const name of [
      "save_keywords",
      "run_site_audit",
      "get_backlinks_profile",
      "get_audit_status",
    ]) {
      expect(
        (await callBudgeted(name, { projectId: "project-1" })).isError,
      ).toBe(true);
    }
    expect(mocks.paid).not.toHaveBeenCalled();

    // Budgeted research tool succeeds up to cap, passes depth: 20, and increments D1.
    mocks.serpLive.mockResolvedValue([
      {
        type: "organic",
        rank_absolute: 1,
        title: "Result",
        url: "https://example.com",
        domain: "example.com",
        description: "Snippet",
      },
    ]);
    mocks.paid.mockImplementation(() => ({
      serp: { live: mocks.serpLive },
    }));

    const serpArgs = {
      projectId: "project-1",
      queries: [{ keyword: "pediatric neuropsychology" }],
    };
    const first = await callBudgeted("get_serp_results", serpArgs);
    const second = await callBudgeted("get_serp_results", serpArgs);
    expect(first.isError).not.toBe(true);
    expect(second.isError).not.toBe(true);
    expect(mocks.serpLive).toHaveBeenCalledTimes(2);
    expect(mocks.serpLive).toHaveBeenCalledWith(
      expect.objectContaining({ depth: 20 }),
    );

    // Third call hits cap BEFORE invoking DataForSEO.
    const third = await callBudgeted("get_serp_results", serpArgs);
    expect(third.isError).toBe(true);
    expect(JSON.stringify(third.content)).toContain(
      "Daily service research cap reached (2/2)",
    );
    expect(mocks.serpLive).toHaveBeenCalledTimes(2);

    // Read-only tools still succeed when cap is exhausted and never touch D1.
    mocks.dbPrepare.mockClear();
    expect(
      (await callBudgeted("list_saved_keywords", { projectId: "project-1" }))
        .isError,
    ).not.toBe(true);
    expect(mocks.dbPrepare).not.toHaveBeenCalled();

    // D1 unavailability fails closed BEFORE invoking DataForSEO.
    mocks.dbStore.clear();
    mocks.env.DB = undefined;
    const dbUnavailable = await callBudgeted("get_serp_results", serpArgs);
    expect(dbUnavailable.isError).toBe(true);
    expect(mocks.serpLive).toHaveBeenCalledTimes(2);
  } finally {
    await budgetedClient.close();
    await budgetedServer.close();
  }
});
