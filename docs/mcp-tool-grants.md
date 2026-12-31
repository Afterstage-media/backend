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
list but no grant-policy marker is treated as explicit, because the server
cannot distinguish an old broad snapshot from a deliberately limited list. A
grant created before per-tool lists existed and with no `grantedTools` list is
treated as scope-derived. Users with an ambiguous frozen list need to reconnect
once through the normal Afterstage OAuth consent flow to adopt scope-derived
catalog refresh. This does not add scopes; the consent screen remains the source
of truth for scopes. Do not silently widen an ambiguous list.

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
the server. No token, credential identifier, or other user's data is returned.

If the expected tool name appears in `effectiveToolNames` but not in the
client's available tool list, the backend authorizes and exposes it for this
session; refresh or reopen the catalog in the official client. If it is absent
and `toolGrantPolicy` is `explicit`, check `explicitlyGrantedTools`; a legacy
saved list is intentionally not widened and requires normal OAuth re-consent
with existing scopes. If the grant is scope-derived, compare the tool's
required scope and the current roles/permissions against the returned values.
Missing scope requires normal consent for that scope; a role restriction must
be resolved through the user's normal access administration. Never use a
different route to invoke a tool that the server does not expose.
