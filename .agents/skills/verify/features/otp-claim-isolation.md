# OTP claim isolation

An agent with a dedicated `otp:<domain>` token can claim a short-lived synthetic verification code ingested into local `workerd`, while a Reader token without `otp:` scope is rejected and no raw OTP value is written to logs or proof artifacts.

## Sub-features

- `otp-scope-negative` confirms a Reader token calling `get_otp` receives `isError: true` with `NOT_FOUND`.
- `otp-claim-success` confirms the OTP-scoped token claims the synthetic 6-digit code from `auth.example` (`kind: "code"`, `valueLength: 6`) while redacting the code from evidence output.

## How to get to it (user POV)

- Issue an OTP reader token (`otp:<domain>`) and call MCP tool `get_otp` with `domain`, `to_addr`, and `sender_domain`.

## Driving it with verify-harness

Preconditions:

- Local `workerd` harness is launched (which ingests a synthetic OTP email from `no-reply@auth.example` to `verify@shop-a.example` via `worker.email()`) and `doctor` reports `"status": "healthy"`.

- **Run OTP isolation checks.** Run `node .agents/skills/verify/scripts/verify-harness.mjs run --state-dir "$STATE_DIR" --evidence-dir "$EVIDENCE_DIR" --only otp-claim-isolation`. Exit code is `0` and `$EVIDENCE_DIR/otp-claim-isolation.json` records `negativeReaderOtpCode: "NOT_FOUND"`, `kind: "code"`, `valueLength: 6`, `senderDomain: "auth.example"`, and `redacted: true`.
- **Inspect proof.** Run `cat "$EVIDENCE_DIR/otp-claim-isolation.json"`. Confirm `"status": "pass"` and verify the raw 6-digit OTP value does not appear anywhere in the file.

## Gotchas

- Never print or persist raw OTP values in stdout, stderr, or evidence JSON; `AGENTS.md` requires keeping OTP values out of logs.
- Missing `otp:` scope returns `NOT_FOUND` to avoid revealing domain or OTP existence.
- OTP rows expire 10 minutes after receipt; once claimed, only the claiming agent can re-read the same claim within 60 seconds while unexpired (`src/engine/inbound/otp.ts`).
