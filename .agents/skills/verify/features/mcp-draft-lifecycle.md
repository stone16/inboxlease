# MCP draft lifecycle

A Worker-scoped MCP agent claims a triaged thread, records follow-up metadata, and submits a reply draft held for human approval; an independent subsequent read proves all mutations persisted in D1 while under-scoped tokens are rejected.

## Sub-features

- `mcp-scope-negative` confirms a Reader token calling `claim_thread` receives `isError: true` with `NOT_FOUND` (anti-enumeration) and an OTP-only token calling `list_threads` receives `SCOPE_DENIED`.
- `mcp-claim-and-followup` claims the seeded thread with a Worker token (`claim_thread`), confirms `state === "claimed"` and `lease.owner === "worker"` via an independent `get_thread` re-read, and updates `stage` and `next_action` (`set_followup`).
- `mcp-submit-held-draft` submits a synthetic reply (`submit_reply`) that transitions the thread to `needs_approval` with outbound status `held`.
- `mcp-write-then-reread` reads the thread back via an independent `get_thread` call using the Reader token and confirms `state === "needs_approval"`, `outbound[0].status === "held"`, and persisted follow-up fields.

## How to get to it (user POV)

- Connect an MCP client to `POST /mcp` with a Worker Bearer token (`read:<domain>` and `draft:<domain>`).
- Call `claim_thread`, `set_followup`, and `submit_reply`, then re-read with `get_thread`.

## Driving it with verify-harness

Preconditions:

- Local `workerd` harness is launched and `doctor` reports `"status": "healthy"`.
- Seeded thread from `test/fixtures/contact.eml` is in state `triaged`.

- **Run MCP draft lifecycle.** Run `node .agents/skills/verify/scripts/verify-harness.mjs run --state-dir "$STATE_DIR" --evidence-dir "$EVIDENCE_DIR" --only mcp-draft-lifecycle`. Exit code is `0` and `$EVIDENCE_DIR/mcp-draft-lifecycle.json` records `negativeReaderClaimCode: "NOT_FOUND"`, `negativeOtpListCode: "SCOPE_DENIED"`, `rereadThreadState: "needs_approval"`, `rereadOutboundStatus: "held"`, and `rereadStage: "quoted"`.
- **Inspect proof.** Run `cat "$EVIDENCE_DIR/mcp-draft-lifecycle.json"`. The file confirms `"status": "pass"` with the persisted `outboundId` and re-read state.

## Gotchas

- `submit_reply` never sends outbound mail automatically; every agent draft stops at `held` awaiting human approval in the console.
- Missing `draft:` scope on `claim_thread` intentionally returns `NOT_FOUND` rather than revealing whether the thread exists.
- Running `mcp-draft-lifecycle` mutates the seeded thread from `triaged` to `needs_approval`; launch a fresh `--state-dir` if you need a clean `triaged` state again.
