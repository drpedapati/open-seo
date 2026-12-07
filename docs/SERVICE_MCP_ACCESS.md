# Read-only service access to self-hosted OpenSEO

This optional mode accepts a dedicated Cloudflare Access service token on
`/mcp` only. It requires `AUTH_MODE=cloudflare_access`; it does not replace
human sign-in or enable machine access to the dashboard, server functions,
or chat. It is disabled until all three settings below are present.

| Setting                            | Value                                                                                              |
| ---------------------------------- | -------------------------------------------------------------------------------------------------- |
| `MCP_SERVICE_CLIENT_ID`            | One dedicated Access service token's client ID                                                     |
| `MCP_SERVICE_OWNER_USER_ID`        | Existing Cloudflare user's OpenSEO database ID                                                     |
| `MCP_SERVICE_PROJECT_IDS`          | Comma-separated explicit project IDs                                                               |
| `MCP_SERVICE_RESEARCH_DAILY_CAP`   | Optional integer `1`–`500` (default `0` = disabled) enabling budgeted research tools               |
| `MCP_SERVICE_RESEARCH_MONTHLY_CAP` | Optional integer `1`–`5000` (defaults to `min(daily * 10, 5000)` when daily > 0; `0` fails closed) |

The owner must already exist. Its workspace remains `delegated-<user ID>`,
matching normal Cloudflare human authentication. Every project request also
checks current organization ownership. No synthetic user, organization or
membership is created. `whoami` distinguishes the service actor from its
resource owner. Removing any setting disables service access; human access
does not depend on these settings.

## Allowed operations

The initial tool set is `whoami`, `list_projects`, `list_saved_keywords`,
`get_rank_tracker`, `get_audit_issues`, `get_audit_pages`,
`get_search_console_performance`, and `inspect_urls`.

The first six read existing state. The last two use an existing project GSC
connection and consume Google's API quota; normal OAuth token renewal may
update the stored connection credentials. They do not purchase SEO data.
Missing GSC configuration or consent is reported rather than established by
the service. Missing audit/rank data never starts a new paid refresh.

Paid research, saving keywords, starting audits, backlink queries, and
unclassified future tools are denied at invocation and omitted from discovery by
default. `get_audit_status` is deliberately excluded because its implementation
can update audit state. The application's existing scheduled rank checks are
unchanged and are not controlled by this credential. This is not a global
account spending cap.

### Optional budgeted research tools

When `MCP_SERVICE_RESEARCH_DAILY_CAP` is unset, empty, `0`, or invalid (not an
integer in `1`–`500`), or `MCP_SERVICE_RESEARCH_MONTHLY_CAP` is explicitly set
to `0` or an invalid value, behavior stays strictly read-only (the eight tools
above).

When `MCP_SERVICE_RESEARCH_DAILY_CAP` is set to an integer in `1`–`500` (and
monthly cap is omitted or a valid integer in `1`–`5000`), the service token
also receives five low-cost, read-only DataForSEO research tools:
`get_serp_results`, `get_keyword_metrics`, `research_keywords`,
`find_serp_competitors`, and `get_domain_keyword_suggestions`. Write tools
(`save_keywords`), audit triggers (`run_site_audit`, `get_audit_status`), local
tools, and expensive backlink tools (`get_backlinks_overview`,
`get_backlinks_profile`) remain hidden and denied.

Two layers of hard spending guardrails apply before any DataForSEO call:

1. **Per-call input clamps (service tokens only):**
   - `includeClickstreamData: true` is rejected (`VALIDATION_ERROR`) on
     `research_keywords` and `get_keyword_metrics` (removes the 2× cost
     multiplier).
   - `get_serp_results` allows at most `3` queries per call (and requests
     `depth: 20` instead of `100`, matching its 20-item response slice).
   - `research_keywords` allows at most `2` seeds and `resultLimit <= 150`.
   - `get_keyword_metrics` allows at most `200` keywords per call.
   - Rejected calls never consume daily or monthly budget.
2. **Atomic daily + monthly caps in Cloudflare D1 (`env.DB`):**
   - Stored in `mcp_service_research_usage` (bootstrapped idempotently with
     `CREATE TABLE IF NOT EXISTS`, no manual migration needed) with
     `CHECK (count <= cap)`.
   - Every budgeted research call atomically upserts both the UTC-day bucket
     (`day:<clientId>:<YYYY-MM-DD>`) and the UTC-month bucket
     (`month:<clientId>:<YYYY-MM>`) in one multi-row SQL `INSERT ... ON CONFLICT`
     statement. If either limit is exceeded, SQLite rolls back both rows and
     returns `RATE_LIMITED` (`Daily service research cap reached (<count>/<cap>)`
     or `Monthly service research cap reached (<count>/<cap>)`) before calling
     DataForSEO.
   - If `env.DB` is unavailable or throws an unexpected error, the call fails
     closed (`UPSTREAM_UNAVAILABLE`) so the spending guardrail is never
     bypassed silently.
   - The eight read-only tools in `SERVICE_READ_TOOLS` never touch D1 budget
     counters and remain available even when a cap is exhausted.
   - Keep DataForSEO auto-recharge disabled and set an account spend limit in
     the DataForSEO dashboard as an independent provider-side wall.

Service calls skip MCP analytics/activation writes. Existing Cloudflare
request logging remains available; no token or client secret is logged.
`readOnlyHint` is descriptive metadata, not the authorization boundary.

## Activation

1. Confirm the deployed Worker source revision, bindings and current database
   match the checkout being released. Record the existing Access application,
   audience, human policies, Worker version and a rollback version. Do not
   replace an unknown deployment or database with repository defaults.
2. Identify the existing owner and permitted project IDs through authorized
   read access. Review their domains and organization ownership.
3. Deploy the tested code through the installation's established release
   process with service settings absent. No database migration is needed.
   The repository's generic `pnpm deploy` runs production migrations; do not
   use it casually to enable this feature.
4. Create one expiring Access service token. Save its client ID and one-time
   client secret directly in the approved secret vault. Give the automation
   only this pair, not a Cloudflare management API key or vault-wide access.
5. Add a **Service Auth** policy including that exact token to the existing
   OpenSEO Access application. Preserve its human Allow policy and audience.
   Do not use Bypass, broad “any service token,” or change global Access
   behavior. The application enforces `/mcp`-only machine access even when
   the Access application covers the entire hostname.
6. Configure the three non-secret settings above through the deployment's
   authoritative configuration. `alchemy.run.ts` passes them through for
   installations using Alchemy. Preserve all other bindings and secrets.
7. Verify the client against the exact HTTPS hostname with redirects disabled.
   Send `CF-Access-Client-Id` and `CF-Access-Client-Secret` on **every** request;
   do not depend on cookies or forward these headers to another origin.

The Worker trusts only the signed Access assertion after signature,
issuer, audience and expiry verification. A service assertion must have
`type=app`, empty `sub`, no email, and `common_name` equal to the configured
client ID. Supplying raw client headers directly to an origin cannot create
an authenticated principal.

## Acceptance and rollback

Verify `initialize`, `tools/list`, `whoami`, and `list_projects`, then one
existing-state read for each permitted project. Confirm the list exposes
exactly the eight tools and only permitted projects. Check a disallowed
project, unknown token, expired assertion, and normal dashboard/chat paths
fail. Test forbidden tool dispatch with fixtures or a controlled test
installation, so an incorrectly deployed production guard cannot buy data.
Retest human sign-in separately. Do not claim live acceptance from fixture
tests alone.

To revoke, remove the service token's Access policy or revoke the token,
and remove `MCP_SERVICE_CLIENT_ID` from authoritative Worker settings.
Removing the application allowlist also rejects still-valid service JWTs.
The previous Worker version can be restored without a data migration;
preserve the original human policies. Store rollback evidence without secrets.

Official references:

- [Cloudflare Access service tokens](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
- [Access application JWT claims](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/)
