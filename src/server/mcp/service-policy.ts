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
// only when MCP_SERVICE_RESEARCH_DAILY_CAP > 0. Writes, audit triggers, and
// expensive backlink tools stay excluded.
export const SERVICE_BUDGETED_RESEARCH_TOOLS: ReadonlySet<string> = new Set([
  "get_serp_results",
  "get_keyword_metrics",
  "research_keywords",
  "find_serp_competitors",
  "get_domain_keyword_suggestions",
]);

export const MAX_SERVICE_RESEARCH_DAILY_CAP = 500;
export const SERVICE_RESEARCH_CAP_TTL_SECONDS = 172_800;

export function parseServiceResearchDailyCap(raw: string | undefined): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number(trimmed);
  if (
    !Number.isSafeInteger(parsed) ||
    parsed < 1 ||
    parsed > MAX_SERVICE_RESEARCH_DAILY_CAP
  ) {
    return 0;
  }
  return parsed;
}

export function getServiceResearchCapKey(
  clientId: string,
  now: Date = new Date(),
): string {
  const utcDate = now.toISOString().slice(0, 10);
  return `mcp:service:research-cap:${clientId}:${utcDate}`;
}
