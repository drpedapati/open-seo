// These tools read existing state or use the connected, no-credit GSC API.
// readOnlyHint is not sufficient: several research tools buy provider data.
// get_audit_status is excluded because it can update audit state.
export const SERVICE_READ_TOOLS: ReadonlySet<string> = new Set([
  "whoami",
  "list_projects",
  "list_saved_keywords",
  "get_rank_tracker",
  "get_audit_issues",
  "get_audit_pages",
  "get_search_console_performance",
  "inspect_urls",
]);

// Opt-in low-cost, read-only SEO research tools allowed for service tokens
// only when MCP_SERVICE_RESEARCH_DAILY_CAP > 0 and monthly cap > 0. Writes,
// audit triggers, and expensive backlink tools stay excluded.
export const SERVICE_BUDGETED_RESEARCH_TOOLS: ReadonlySet<string> = new Set([
  "get_serp_results",
  "get_keyword_metrics",
  "research_keywords",
  "find_serp_competitors",
  "get_domain_keyword_suggestions",
]);

export const MAX_SERVICE_RESEARCH_DAILY_CAP = 500;
export const MAX_SERVICE_RESEARCH_MONTHLY_CAP = 5_000;
const DEFAULT_SERVICE_RESEARCH_MONTHLY_MULTIPLIER = 10;

// Hard per-call input clamps for service tokens so no single call can fan out
// into large DataForSEO charges.
const SERVICE_SERP_MAX_QUERIES = 3;
const SERVICE_RESEARCH_MAX_SEEDS = 2;
const SERVICE_RESEARCH_MAX_RESULT_LIMIT = 150;
const SERVICE_KEYWORD_METRICS_MAX_KEYWORDS = 200;

function parseBoundedPositiveInt(raw: string | undefined, max: number): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > max) {
    return 0;
  }
  return parsed;
}

export function parseServiceResearchDailyCap(raw: string | undefined): number {
  return parseBoundedPositiveInt(raw, MAX_SERVICE_RESEARCH_DAILY_CAP);
}

/**
 * Parse optional monthly cap. When omitted/blank and dailyCap > 0, derives a
 * safe default of `min(dailyCap * 10, MAX_SERVICE_RESEARCH_MONTHLY_CAP)`.
 * When explicitly provided as 0 or invalid, returns 0 (fail closed).
 */
export function parseServiceResearchMonthlyCap(
  raw: string | undefined,
  dailyCap: number,
): number {
  if (dailyCap <= 0) return 0;
  if (raw === undefined || raw.trim() === "") {
    return Math.min(
      dailyCap * DEFAULT_SERVICE_RESEARCH_MONTHLY_MULTIPLIER,
      MAX_SERVICE_RESEARCH_MONTHLY_CAP,
    );
  }
  return parseBoundedPositiveInt(raw, MAX_SERVICE_RESEARCH_MONTHLY_CAP);
}

export function getServiceResearchDayBucketKey(
  clientId: string,
  now: Date = new Date(),
): string {
  const utcDate = now.toISOString().slice(0, 10);
  return `day:${clientId}:${utcDate}`;
}

export function getServiceResearchMonthBucketKey(
  clientId: string,
  now: Date = new Date(),
): string {
  const utcMonth = now.toISOString().slice(0, 7);
  return `month:${clientId}:${utcMonth}`;
}

/**
 * Enforce strict per-call input clamps on service-token research requests
 * before consuming budget or calling DataForSEO. Returns an error message when
 * rejected, or null when allowed.
 */
export function validateServiceResearchArgs(
  toolName: string,
  args: unknown,
): string | null {
  if (typeof args !== "object" || args === null) return null;

  if (toolName === "get_serp_results") {
    const queries: unknown = Reflect.get(args, "queries");
    if (Array.isArray(queries) && queries.length > SERVICE_SERP_MAX_QUERIES) {
      return `Service tokens allow at most ${SERVICE_SERP_MAX_QUERIES} queries per get_serp_results call`;
    }
    return null;
  }

  if (toolName === "research_keywords") {
    if (Reflect.get(args, "includeClickstreamData") === true) {
      return "Service tokens cannot enable includeClickstreamData (2x cost)";
    }
    const seeds: unknown = Reflect.get(args, "seeds");
    if (Array.isArray(seeds) && seeds.length > SERVICE_RESEARCH_MAX_SEEDS) {
      return `Service tokens allow at most ${SERVICE_RESEARCH_MAX_SEEDS} seeds per research_keywords call`;
    }
    const resultLimit: unknown = Reflect.get(args, "resultLimit");
    if (
      typeof resultLimit === "number" &&
      resultLimit > SERVICE_RESEARCH_MAX_RESULT_LIMIT
    ) {
      return `Service tokens allow resultLimit at most ${SERVICE_RESEARCH_MAX_RESULT_LIMIT} per research_keywords call`;
    }
    return null;
  }

  if (toolName === "get_keyword_metrics") {
    if (Reflect.get(args, "includeClickstreamData") === true) {
      return "Service tokens cannot enable includeClickstreamData (2x cost)";
    }
    const keywords: unknown = Reflect.get(args, "keywords");
    if (
      Array.isArray(keywords) &&
      keywords.length > SERVICE_KEYWORD_METRICS_MAX_KEYWORDS
    ) {
      return `Service tokens allow at most ${SERVICE_KEYWORD_METRICS_MAX_KEYWORDS} keywords per get_keyword_metrics call`;
    }
    return null;
  }

  return null;
}
