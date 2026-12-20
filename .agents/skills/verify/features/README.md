# InboxLease verification map

This directory is the maintained source for verifying the user-facing behavior of InboxLease against an isolated local Cloudflare Workers (`workerd`) runtime. Read this index before driving the app, then follow the matching feature recipe.

## Baseline preconditions

- Node.js `>= 24.4` with `npm ci` completed in the repository checkout.
- Launch an isolated local instance with `node .agents/skills/verify/scripts/verify-harness.mjs launch --state-dir "$STATE_DIR"`.
- Keep `$EVIDENCE_DIR` outside `$STATE_DIR` so cleanup never deletes proof artifacts.
- Run `node .agents/skills/verify/scripts/verify-harness.mjs doctor --state-dir "$STATE_DIR"` and require `"status": "healthy"` with port ownership matching the recorded PID.
- Never borrow an already-listening service or point verification at production, real domains, or live email providers.

## Driving conventions

- Start from the baseline seeded state: synthetic tenant `ten_verify` (`shop-a.example` active, `shop-disabled.example` disabled), synthetic tenant `ten_other` (`shop-other.example` active), ingested `test/fixtures/contact.eml`, and a synthetic OTP email to `verify@shop-a.example`.
- Treat all commands as literal. Keep synthetic tokens in `$STATE_DIR/tokens.json` (`0600`) and out of stdout/stderr/evidence.
- Confirm every write (`claim_thread`, `set_followup`, `submit_reply`) with an independent read (`get_thread` or A2A `SendMessage`).
- Pair happy-path checks with negative checks that assert exact HTTP status, JSON-RPC/MCP error code, or CLI exit code (`2` usage, `3` auth/scope).
- If `0` cases run or all cases are skipped, require exit code `2` and `UNVERIFIED`. Never weaken assertions to make a check pass.

## Proof and skip reporting

- Record per-feature evidence in `$EVIDENCE_DIR/<feature>.json` and overall status in `$EVIDENCE_DIR/summary.json`.
- After `cleanup`, verify both local ports are released and `$EVIDENCE_DIR/summary.json` still exists.
- Report any unreachable path or missing environment dependency explicitly as skipped/unverified; never claim a skipped path passed through another check.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior, followed by four H2 sections in order:

1. `Sub-features`
2. `How to get to it (user POV)`
3. `Driving it with verify-harness`
4. `Gotchas`

## Features

- [Discovery and docs](./discovery-and-docs.md) covers anonymous health, discovery, schema endpoints, and console auth/CSRF gates.
- [Inbound email and CLI read](./inbound-and-cli-read.md) covers offline `.eml` ingestion, CLI thread listing/reading, untrusted envelope wrapping, and CLI negative exit codes.
- [MCP draft lifecycle](./mcp-draft-lifecycle.md) covers Worker thread claiming, follow-up updates, held reply drafting, write-then-reread persistence, and scope enforcement.
- [A2A thread status](./a2a-thread-status.md) covers A2A v1.0.1 `SendMessage` thread status lookup, version-header enforcement, and tenant/domain isolation.
- [OTP claim isolation](./otp-claim-isolation.md) covers scoped `get_otp` claiming against a synthetic OTP email without logging secrets and scope rejection for Reader tokens.
