# Discovery and docs

Anonymous discovery and health endpoints expose InboxLease's API liveness, machine-readable MCP and A2A schemas, and Agent Card, while unauthenticated console and login form routes enforce authentication and CSRF gates.

## Sub-features

- `api-healthz` returns `200 ok` on the API host.
- `app-discovery` serves `/llms.txt`, `/docs/mcp-schema.json` (11 tools), and `/docs/a2a-schema.json` on the APP host.
- `agent-card` serves `/.well-known/agent-card.json` advertising `thread_status_lookup` on the API host.
- `console-auth-and-csrf` redirects unauthenticated `/console/threads` requests (`303` to `/auth/login`) and rejects `POST /auth/login` without a valid CSRF token (`403`).

## How to get to it (user POV)

- Fetch `GET /healthz` and `GET /.well-known/agent-card.json` on the API host.
- Fetch `GET /llms.txt`, `GET /docs`, `GET /docs/mcp-schema.json`, and `GET /docs/a2a-schema.json` on the APP host.
- Visit `GET /console/threads` unauthenticated or submit `POST /auth/login` without a CSRF cookie/field on the APP host.

## Driving it with verify-harness

Preconditions:

- Local `workerd` harness is launched and `verify-harness.mjs doctor --state-dir "$STATE_DIR"` reports `"status": "healthy"`.

- **Run discovery and gate checks.** Run `node .agents/skills/verify/scripts/verify-harness.mjs run --state-dir "$STATE_DIR" --evidence-dir "$EVIDENCE_DIR" --only discovery-and-docs`. Exit code is `0` and `$EVIDENCE_DIR/discovery-and-docs.json` records `healthz: 200`, `llmsStatus: 200`, `mcpToolCount: 8`, `agentCardSkill: "thread_status_lookup"`, `negativeUnauthConsoleStatus: 303`, `negativeUnauthConsoleLocation: "/auth/login"`, and `negativeMissingCsrfStatus: 403`.
- **Inspect proof.** Run `cat "$EVIDENCE_DIR/discovery-and-docs.json"`. The file confirms `"status": "pass"` with both positive and negative statuses captured.

## Gotchas

- `src/index.ts` requires `API_HOST !== APP_HOST` and exact `Host === url.host` matching; hitting the wrong host returns `404`.
- Unauthenticated console redirects use HTTP `303 See Other`, not `302`.
