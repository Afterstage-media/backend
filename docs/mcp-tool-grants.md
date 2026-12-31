# MCP tool grants and catalog refresh

OAuth scopes authorize capability families. Current workspace roles and per-tool
policy narrow the tools that appear in `tools/list` and are checked again for
every `tools/call`.

New OAuth approvals use a scope-derived tool grant. On access-token verification
and refresh, Afterstage recalculates the available tools from the scopes already
consented to and the user's current roles and permissions. A new tool that uses
an existing scope can therefore appear after catalog refresh without adding a
scope. A tool requiring a scope that was not consented to remains unavailable.

An explicitly limited tool grant stays explicit and never grows during refresh.
The current role policy still removes tools after a role or permission is
revoked, even when the token itself has not expired. Revoking the OAuth grant,
changing workspace, or changing the resource continues to invalidate access as
before.

Compatibility is conservative. A stored grant with an explicit `grantedTools`
list is normally treated as explicit. The server recognizes one verified,
complete pre-refresh catalog snapshot (the automatically generated catalog at
the 2026-12-30 release). Only an exact set match after applying the same current
scopes and user policy migrates to scope-derived authorization. This is a
frozen migration fingerprint, not a tool authorization list; new tools do not
need to be added to it. A limited or otherwise non-matching grant stays
explicit and never widens. A grant created before per-tool lists existed and
with no `grantedTools` list is scope-derived. An unmatched frozen list can be
replaced only by normal OAuth re-consent; this does not add scopes.

The `recuperar_fallo_publicacion` MCP action is separately limited to one known
preflight failure from the legacy rendered-story filter. It is idempotent,
requires a current revision and a reason, rejects any remote container or
uncertain/published outcome, clears the exhausted retry count, and returns the
note to `draft`. It does not approve, schedule, or publish. The existing review
gate and scheduler remain responsible for subsequent steps.

## Diagnose the connected MCP catalog

Call the existing read-only `get_profile` tool from the Afterstage MCP
connection. Its response now includes `consentedScopes`, `toolGrantPolicy`,
`toolGrantPolicySource`, `explicitlyGrantedTools`, and `effectiveToolNames`.
The effective names are computed against this authenticated session's current
roles, permissions, scopes, saved grant, and the tools actually registered by
the server. `toolGrantPolicySource` reports `legacy_full_catalog_snapshot`
when the exact historical full-catalog match was migrated. No token,
credential identifier, or other user's data is returned.

If the expected tool name appears in `effectiveToolNames` but not in the
client's available tool list, the backend authorizes and exposes it for this
session; refresh or reopen the catalog in the official client. If it is absent
and `toolGrantPolicy` is `explicit`, check `explicitlyGrantedTools`; a saved
limited list is intentionally not widened and requires normal OAuth re-consent
with existing scopes. Exact historical full-catalog lists are migrated
automatically. If the grant is scope-derived, compare the tool's
required scope and the current roles/permissions against the returned values.
Missing scope requires normal consent for that scope; a role restriction must
be resolved through the user's normal access administration. Never use a
different route to invoke a tool that the server does not expose.
