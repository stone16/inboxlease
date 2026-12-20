---
name: verify
description: Verify InboxLease end to end against an isolated local Cloudflare Workers (workerd) instance using synthetic email fixtures, MCP, A2A, CLI, and anonymous/console HTTP routes. Use before opening or merging changes to verify real API behavior, write-then-reread persistence, negative-path enforcement, and clean teardown.
---

# Verify InboxLease

Drive a disposable local `workerd` instance of InboxLease (`wrangler.example.jsonc` + local D1 + local R2) with synthetic `.eml` fixtures and reserved `.example` domains. No production access, real domains, live email providers, outbound sends, or deployments are permitted.

## Guardrails

- **Isolated local runtime only.** Use `.agents/skills/verify/scripts/verify-harness.mjs` with a fresh, empty (or non-existent) `--state-dir` and a separate `--evidence-dir` outside `--state-dir`. `launch` refuses non-empty state directories and `run` refuses an `--evidence-dir` inside `--state-dir`. Never target production, staging, `--remote` Wrangler commands, or live mail providers.
- **Synthetic mail only.** Inbound mail is parsed offline via local `worker.email()` using `test/fixtures/contact.eml` and synthetic `.example` fixtures. Outbound replies stop at `held` for human approval; never send real mail or use real domains/PII.
- **Zero-case / all-skipped / unknown `--only` = `exit 2` (`UNVERIFIED`).** If `0` cases execute, all selected cases are skipped, or any unknown feature name is passed to `--only`, `verify-harness.mjs run` exits `2` and writes `status: "UNVERIFIED"`. Treat `exit 2` as unverified, never as pass.
- **Never weaken assertions.** Do not delete, relax, or bypass assertions to make a run green. If a precondition or environment dependency (for example Node >= 24.4, `lsof`, or `node_modules`) is missing, report the gap explicitly and leave work unverified or Draft.
- **Write-then-reread required.** Every write verification (`claim_thread`, `set_followup`, `submit_reply`) must be confirmed by an independent subsequent read (`get_thread` or A2A `SendMessage`).
- **Negative checks require expected exit/status and evidence.** Verify exact HTTP statuses, JSON-RPC/MCP error codes, CLI exit codes (`2` usage, `3` auth/scope), and redacted stderr/logs (no tokens, raw mail bodies, or OTP values).
- **No port borrowing.** If `--api-port` or `--app-port` is already in use, `launch` fails immediately. Never attach to an already-running service.
- **Safe cross-shell cleanup.** `cleanup` requires a valid `state.json` matching `--state-dir` and `runId`, verifies the recorded PID command matches both `runId` and `--state-dir`, stops only that PID, confirms both local ports are actually released, unlinks only known harness files (`state.json`, `tokens.json`, `server.log`), refuses to delete unknown/external files or directories, and preserves `--evidence-dir`.

## Prerequisites

- Node.js `>= 24.4`, `lsof` on `PATH` (for port ownership verification in `doctor`), and installed dependencies (`npm ci`).
- Keep `.dev.vars` absent from the repository root during isolated runs (Wrangler automatically loads `.dev.vars` if present).
- Baseline repository checks:

```sh
npm run typecheck
npm test
```

## Launch

Start an isolated local `workerd` instance with applied D1 migrations, synthetic tenants/domains/tokens, and ingested synthetic `.eml` fixtures:

```sh
RUN_ID="$(date +%s)-$$"
STATE_DIR="/tmp/inboxlease-verify-state-${RUN_ID}"
EVIDENCE_DIR="/tmp/inboxlease-verify-evidence-${RUN_ID}"

node .agents/skills/verify/scripts/verify-harness.mjs launch --state-dir "$STATE_DIR"
```

Pass `--api-port <port> --app-port <port>` only if fixed loopback ports are needed; if either port is occupied, `launch` exits non-zero and refuses to borrow it. Launch is ready when JSON output reports `"status": "ready"`, `GET /healthz` returns `200 ok`, and `GET /llms.txt` returns `200`. Synthetic tokens are written to `$STATE_DIR/tokens.json` (`0600`) and never printed to stdout.

## Doctor

Run this read-only check before driving or whenever behavior looks off:

```sh
node .agents/skills/verify/scripts/verify-harness.mjs doctor --state-dir "$STATE_DIR"
```

Doctor verifies: recorded PID is alive and matches `verify-harness.mjs _serve`, both API and APP loopback ports are owned by that PID, `GET /healthz` is `200 ok`, `GET /llms.txt` is `200`, and `GET /.well-known/agent-card.json` is `200`.

## Drive

Run all mapped verification features and write structured evidence to `$EVIDENCE_DIR`:

```sh
node .agents/skills/verify/scripts/verify-harness.mjs run \
  --state-dir "$STATE_DIR" \
  --evidence-dir "$EVIDENCE_DIR"
```

Run a targeted subset of features (comma-separated) from [the feature map](features/README.md) against a **fresh** state and evidence directory (because `mcp-draft-lifecycle` mutates the seeded thread from `triaged` to `needs_approval`):

```sh
SUBSET_ID="$(date +%s)-subset-$$"
SUBSET_STATE="/tmp/inboxlease-verify-state-${SUBSET_ID}"
SUBSET_EVIDENCE="/tmp/inboxlease-verify-evidence-${SUBSET_ID}"

node .agents/skills/verify/scripts/verify-harness.mjs launch --state-dir "$SUBSET_STATE"
node .agents/skills/verify/scripts/verify-harness.mjs run \
  --state-dir "$SUBSET_STATE" \
  --evidence-dir "$SUBSET_EVIDENCE" \
  --only inbound-and-cli-read,mcp-draft-lifecycle
node .agents/skills/verify/scripts/verify-harness.mjs cleanup --state-dir "$SUBSET_STATE"
```

Exit codes for `run`:
- `0`: at least one feature executed and all executed features passed.
- `1`: one or more executed features failed.
- `2`: `UNVERIFIED` — `0` features executed, all skipped, or any unknown feature name was passed in `--only`.

## Evidence

Proof artifacts are written to `$EVIDENCE_DIR` (separate from `$STATE_DIR` so cleanup preserves them):

- `$EVIDENCE_DIR/summary.json`: run ID, executed/passed/failed/skipped counts, and overall status (`PASS`, `FAIL`, or `UNVERIFIED`).
- `$EVIDENCE_DIR/<feature>.json`: per-feature pass/fail record, duration, and observed HTTP/MCP/A2A/CLI evidence (with tokens and OTP values redacted).

Inspect `$EVIDENCE_DIR/summary.json` after cleanup to confirm proof artifacts survived teardown.

## Cleanup

Always run cleanup after every run, including failed runs, from the same or another shell:

```sh
node .agents/skills/verify/scripts/verify-harness.mjs cleanup --state-dir "$STATE_DIR"
```

Cleanup verifies `state.json` ownership (`stateDir` + `runId`) and PID command ownership, stops only that process (`SIGTERM`, then `SIGKILL` if needed), verifies both loopback ports are released (`apiPortReleased: true`, `appPortReleased: true`), removes only known harness files (`state.json`, `tokens.json`, `server.log`), and removes `$STATE_DIR` only if empty (refusing to delete unknown/external files). Never kill by process name (`pkill node`, `killall workerd`).

## Helpers

- [`.agents/skills/verify/scripts/verify-harness.mjs`](scripts/verify-harness.mjs): executable Node ESM harness providing `launch`, `doctor`, `run`, and `cleanup`.
- [`features/README.md`](features/README.md): maintained feature map covering InboxLease's primary user-facing surfaces.
