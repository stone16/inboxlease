# Inbound email and CLI read

Synthetic inbound `.eml` mail is parsed offline by the local Worker `email()` handler into D1 and R2, then read through the shipped `scripts/cli.mjs` CLI with untrusted `EXTERNAL_EMAIL` wrapping and strict exit codes on invalid usage or revoked tokens.

## Sub-features

- `inbound-eml-parse` ingests `test/fixtures/contact.eml` into `shop-a.example`, stripping `<script>` and hidden HTML elements.
- `cli-threads-list` lists triaged threads for `shop-a.example` via `scripts/cli.mjs threads list`.
- `cli-threads-get` fetches the ingested thread via `scripts/cli.mjs threads get` and verifies `EXTERNAL_EMAIL` wrapping around `Visible request`.
- `cli-negative-exits` verifies invalid CLI flags exit `2` and revoked tokens exit `3` with redacted stderr.

## How to get to it (user POV)

- Run `node scripts/cli.mjs threads list --domain shop-a.example --limit 10` with `INBOXLEASE_MCP_URL` and `INBOXLEASE_TOKEN` set.
- Run `node scripts/cli.mjs threads get "$THREAD_ID"` with a returned `thread_id`.
- Pass out-of-range flags or a revoked token to observe exit codes `2` and `3`.

## Driving it with verify-harness

Preconditions:

- Local `workerd` harness is launched (which ingests `test/fixtures/contact.eml` via `worker.email()`) and `doctor` reports `"status": "healthy"`.

- **Run inbound and CLI read checks.** Run `node .agents/skills/verify/scripts/verify-harness.mjs run --state-dir "$STATE_DIR" --evidence-dir "$EVIDENCE_DIR" --only inbound-and-cli-read`. Exit code is `0` and `$EVIDENCE_DIR/inbound-and-cli-read.json` records `listExitCode: 0`, `getExitCode: 0`, `subject: "Quote request"`, `externalEmailWrapped: true`, `negativeInvalidFlagExitCode: 2`, and `negativeRevokedTokenExitCode: 3`.
- **Inspect proof.** Run `cat "$EVIDENCE_DIR/inbound-and-cli-read.json"`. The file confirms `"status": "pass"` and no secret token or raw body leakage in failure stderr.

## Gotchas

- `scripts/cli.mjs` allows plain `http://` only for `localhost` and `127.0.0.1`.
- Never use real domains or live email providers for inbound tests; keep all fixtures on `.example` domains.
