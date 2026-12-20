# A2A thread status

The A2A v1.0.1 JSON-RPC endpoint (`POST /a2a`) lets an agent with a Reader token check the synchronous status of a known thread while enforcing the `A2A-Version: 1.0` header, bearer authentication, active-domain checks, and tenant isolation.

## Sub-features

- `a2a-status-lookup` returns `found: true` and the live thread state (`triaged` or `needs_approval`) for a domain-scoped Reader token (`read:<domain>`) and a wildcard Reader token (`read:*`) on an active domain.
- `a2a-version-negative` rejects requests missing `A2A-Version` with JSON-RPC error `-32009`.
- `a2a-isolation-negative` uses a wildcard Reader token (`read:*`) to confirm a disabled-domain thread and a cross-tenant thread both return `found: false` (exercising the active-domain and tenant-isolation guards rather than domain-scope filtering).
- `a2a-auth-negative` returns HTTP `401` for a revoked Bearer token.

## How to get to it (user POV)

- Discover `POST /a2a` from `GET /.well-known/agent-card.json`.
- Send JSON-RPC `SendMessage` with `Authorization: Bearer <reader-token>`, `Content-Type: application/json`, and `A2A-Version: 1.0`.

## Driving it with verify-harness

Preconditions:

- Local `workerd` harness is launched and `doctor` reports `"status": "healthy"`.

- **Run A2A status checks.** Run `node .agents/skills/verify/scripts/verify-harness.mjs run --state-dir "$STATE_DIR" --evidence-dir "$EVIDENCE_DIR" --only a2a-thread-status`. Exit code is `0` and `$EVIDENCE_DIR/a2a-thread-status.json` records `found: true`, `wildcardFound: true`, `negativeMissingVersionCode: -32009`, `negativeDisabledDomainFound: false`, `negativeOtherTenantFound: false`, and `negativeRevokedStatus: 401`.
- **Inspect proof.** Run `cat "$EVIDENCE_DIR/a2a-thread-status.json"`. The file confirms `"status": "pass"` across both positive and negative checks.

## Gotchas

- `A2A-Version: 1.0` is mandatory; omitting it yields HTTP `200` with JSON-RPC error code `-32009`, not HTTP `400`.
- When run after `mcp-draft-lifecycle` in the same harness session, `observedState` is `needs_approval`; on a fresh session, it is `triaged`.
