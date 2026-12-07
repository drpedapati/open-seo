import { env, waitUntil } from "cloudflare:workers";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  getParseErrorMessage,
  normalizeObjectSchema,
  safeParseAsync,
  type AnySchema,
  type ZodRawShapeCompat,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { AppError, asAppError } from "@/server/lib/errors";
import {
  getServiceResearchDayBucketKey,
  getServiceResearchMonthBucketKey,
  SERVICE_BUDGETED_RESEARCH_TOOLS,
  SERVICE_READ_TOOLS,
  validateServiceResearchArgs,
} from "@/server/mcp/service-policy";
import { recordExternalMcpToolCall } from "@/server/features/activation/mcpActivation";
import { captureServerError, captureServerEvent } from "@/server/lib/posthog";
import { shouldCaptureAppErrorCode } from "@/shared/error-codes";
import { getAuth, type ToolExtra } from "@/server/mcp/context";
import { incrementSelfHostMcpToolCallCount } from "@/server/lib/self-host-telemetry";

type ToolHandler<TArgs> = (
  args: TArgs,
  extra: ToolExtra,
) => CallToolResult | Promise<CallToolResult>;

/**
 * Usage analytics for every MCP tool invocation. `clientId` distinguishes
 * external MCP clients (OAuth) from the in-app agent (first-party auth, null
 * clientId); self-hosted installs never report because captureServerEvent is
 * gated to hosted mode. Analytics must never affect the tool call, so a
 * missing auth context (e.g. in tests) is swallowed.
 */
function captureMcpToolCall(
  toolName: string,
  extra: ToolExtra,
  outcome: { success: boolean; errorCode?: string },
) {
  try {
    const auth = getAuth(extra);
    // Do not write activation/telemetry state or attribute automation to its
    // resource owner. Cloudflare request logs identify the service principal.
    if (auth.serviceProjectIds) return;
    waitUntil(incrementSelfHostMcpToolCallCount());
    waitUntil(
      captureServerEvent({
        distinctId: auth.userId,
        event: "mcp:tool_call",
        organizationId: auth.organizationId,
        properties: {
          tool: toolName,
          success: outcome.success,
          error_code: outcome.errorCode,
          client_id: auth.clientId,
          source: auth.clientId ? "mcp_client" : "in_app_agent",
        },
      }),
    );
  } catch {
    // no auth context — skip analytics
  }
}

const CREATE_RESEARCH_USAGE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS mcp_service_research_usage (
  bucket_key TEXT PRIMARY KEY NOT NULL,
  count INTEGER NOT NULL CHECK (count >= 0),
  cap INTEGER NOT NULL CHECK (cap > 0),
  updated_at TEXT NOT NULL,
  CHECK (count <= cap)
)
`.trim();

const UPSERT_RESEARCH_BUCKETS_SQL = `
INSERT INTO mcp_service_research_usage (bucket_key, count, cap, updated_at)
VALUES (?1, 1, ?2, ?5), (?3, 1, ?4, ?5)
ON CONFLICT(bucket_key) DO UPDATE SET
  cap = excluded.cap,
  count = mcp_service_research_usage.count + 1,
  updated_at = excluded.updated_at
`.trim();

const SELECT_RESEARCH_BUCKETS_SQL = `
SELECT bucket_key, count
FROM mcp_service_research_usage
WHERE bucket_key IN (?1, ?2)
`.trim();

type ResearchBudgetDb = Pick<D1Database, "prepare">;
const initializedBudgetDbs = new WeakSet<object>();

function getResearchCapDb(): ResearchBudgetDb | null {
  const maybeEnv: unknown = env;
  if (typeof maybeEnv !== "object" || maybeEnv === null) return null;
  const maybeDb: unknown = Reflect.get(maybeEnv, "DB");
  if (typeof maybeDb !== "object" || maybeDb === null) return null;
  const prepare: unknown = Reflect.get(maybeDb, "prepare");
  if (typeof prepare !== "function") return null;
  return env.DB;
}

function isCheckConstraintError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return /constraint/i.test(message);
}

async function ensureResearchUsageTable(db: ResearchBudgetDb): Promise<void> {
  if (initializedBudgetDbs.has(db)) return;
  try {
    await db.prepare(CREATE_RESEARCH_USAGE_TABLE_SQL).run();
    initializedBudgetDbs.add(db);
  } catch {
    throw new AppError(
      "UPSTREAM_UNAVAILABLE",
      "Service research cap storage unavailable",
    );
  }
}

async function consumeServiceResearchBudget(
  clientId: string | null,
  dailyCap: number,
  monthlyCap: number,
): Promise<void> {
  if (!clientId) {
    throw new AppError("FORBIDDEN");
  }
  const db = getResearchCapDb();
  if (!db) {
    throw new AppError(
      "UPSTREAM_UNAVAILABLE",
      "Service research cap storage unavailable",
    );
  }

  await ensureResearchUsageTable(db);

  const now = new Date();
  const nowIso = now.toISOString();
  const dayKey = getServiceResearchDayBucketKey(clientId, now);
  const monthKey = getServiceResearchMonthBucketKey(clientId, now);

  try {
    // Single multi-row UPSERT is atomic in SQLite/D1: if either bucket
    // violates CHECK (count <= cap), both rows roll back together.
    await db
      .prepare(UPSERT_RESEARCH_BUCKETS_SQL)
      .bind(dayKey, dailyCap, monthKey, monthlyCap, nowIso)
      .run();
    return;
  } catch (error) {
    if (!isCheckConstraintError(error)) {
      throw new AppError(
        "UPSTREAM_UNAVAILABLE",
        "Service research cap storage unavailable",
      );
    }
  }

  // Determine which bucket hit its cap for an actionable RATE_LIMITED error.
  let dayCount: number | null = null;
  let monthCount: number | null = null;
  try {
    const queryResult = await db
      .prepare(SELECT_RESEARCH_BUCKETS_SQL)
      .bind(dayKey, monthKey)
      .all<{ bucket_key: string; count: number }>();
    for (const row of queryResult.results ?? []) {
      if (row.bucket_key === dayKey && typeof row.count === "number") {
        dayCount = row.count;
      } else if (row.bucket_key === monthKey && typeof row.count === "number") {
        monthCount = row.count;
      }
    }
  } catch {
    // Fall back to generic cap message below if diagnostic read fails.
  }

  if (dayCount !== null && dayCount >= dailyCap) {
    throw new AppError(
      "RATE_LIMITED",
      `Daily service research cap reached (${dayCount}/${dailyCap})`,
    );
  }
  if (monthCount !== null && monthCount >= monthlyCap) {
    throw new AppError(
      "RATE_LIMITED",
      `Monthly service research cap reached (${monthCount}/${monthlyCap})`,
    );
  }
  throw new AppError(
    "RATE_LIMITED",
    `Service research cap reached (daily ${dailyCap}, monthly ${monthlyCap})`,
  );
}

async function enforceServiceToolPolicy(
  toolName: string,
  args: unknown,
  auth: ReturnType<typeof getAuth>,
): Promise<void> {
  if (!auth.serviceProjectIds) return;
  if (SERVICE_READ_TOOLS.has(toolName)) return;

  const dailyCap = auth.serviceResearchDailyCap ?? 0;
  const monthlyCap = auth.serviceResearchMonthlyCap ?? 0;
  if (
    dailyCap <= 0 ||
    monthlyCap <= 0 ||
    !SERVICE_BUDGETED_RESEARCH_TOOLS.has(toolName)
  ) {
    throw new AppError("FORBIDDEN");
  }

  if (
    typeof args === "object" &&
    args !== null &&
    "projectId" in args &&
    typeof args.projectId === "string" &&
    !auth.serviceProjectIds.includes(args.projectId)
  ) {
    throw new AppError("FORBIDDEN");
  }

  const clampViolation = validateServiceResearchArgs(toolName, args);
  if (clampViolation) {
    throw new AppError("VALIDATION_ERROR", clampViolation);
  }

  await consumeServiceResearchBudget(auth.clientId, dailyCap, monthlyCap);
}

/**
 * Wraps an MCP tool handler so failures reach PostHog. Unlike TanStack server
 * functions (covered by errorHandlingMiddleware), the MCP route has no error
 * middleware, so tool failures are otherwise invisible in error reporting.
 *
 * This captures two classes of failure:
 *  - Exceptions thrown by the handler (DataForSEO outages, auth failures, …),
 *    gated by shouldCaptureAppErrorCode to keep expected errors out of PostHog.
 *  - Output-schema validation failures. The SDK validates structuredContent
 *    against the output schema *after* the handler returns and converts a
 *    failure into a -32602 JSON-RPC error it never rethrows, so we re-run the
 *    same validation (via the SDK's own helpers) to surface the mismatch
 *    instead of shipping it silently.
 */
export function instrumentMcpToolHandler<TArgs>(
  toolName: string,
  outputSchema: AnySchema | ZodRawShapeCompat | undefined,
  handler: ToolHandler<TArgs>,
): (args: TArgs, extra: ToolExtra) => Promise<CallToolResult> {
  const normalizedOutputSchema = normalizeObjectSchema(outputSchema);

  return async (args, extra) => {
    const auth = getAuth(extra);
    // Enforce on invocation too: discovery hints and the tools/list response
    // are not authorization. Unknown future tools are denied by default.
    await enforceServiceToolPolicy(toolName, args, auth);
    try {
      const result = await handler(args, extra);
      // The SDK converts an output-schema mismatch into a client-visible
      // JSON-RPC error, so count it as a failed call, not a success.
      let outputValidationFailed = false;
      if (
        normalizedOutputSchema &&
        !result.isError &&
        result.structuredContent
      ) {
        const validation = await safeParseAsync(
          normalizedOutputSchema,
          result.structuredContent,
        );
        if (!validation.success) {
          outputValidationFailed = true;
          // getParseErrorMessage reports type-level mismatches (expected vs
          // received *types*), so it carries no row data. Keep it that way:
          // output schemas must not gain value-echoing refinements (enums on
          // user data, etc.) that would surface response values in PostHog.
          if (!auth.serviceProjectIds)
            waitUntil(
              captureServerError(
                new Error(`MCP output validation failed for ${toolName}`),
                {
                  errorCode: "MCP_OUTPUT_VALIDATION",
                  tool: toolName,
                  issues: getParseErrorMessage(validation.error).slice(0, 500),
                },
              ),
            );
        }
      }
      captureMcpToolCall(
        toolName,
        extra,
        outputValidationFailed
          ? { success: false, errorCode: "MCP_OUTPUT_VALIDATION" }
          : { success: !result.isError },
      );
      // Dashboard activation milestone: a successful call from an external
      // MCP client (OAuth clientId; SAM and the self-hosted transport are
      // first-party with clientId null). Awaited so the write stays inside
      // the request's DB scope; a per-isolate memo keeps this off the hot
      // path after the first call.
      if (!result.isError && !outputValidationFailed) {
        try {
          if (auth.clientId && !auth.serviceProjectIds) {
            await recordExternalMcpToolCall(auth.organizationId);
          }
        } catch {
          // no auth context — skip milestone tracking
        }
      }
      return result;
    } catch (error) {
      if (auth.serviceProjectIds) throw error;
      const appError = asAppError(error);
      captureMcpToolCall(toolName, extra, {
        success: false,
        errorCode: appError?.code ?? "INTERNAL_ERROR",
      });
      if (shouldCaptureAppErrorCode(appError?.code)) {
        console.error(`mcp.tool error (${toolName}):`, error);
        waitUntil(
          captureServerError(error, {
            errorCode: appError?.code ?? "INTERNAL_ERROR",
            tool: toolName,
          }),
        );
      }
      throw error;
    }
  };
}
