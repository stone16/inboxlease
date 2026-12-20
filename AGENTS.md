## Where things live

| Path | Responsibility |
| --- | --- |
| src/lib.ts | Public library entry point |
| .github/ | CI and npm release workflows |
| migrations/ | D1 schema |
| src/auth/ | Magic Link, Access and form security |
| src/console/ | Server-rendered console and approval routes |
| src/core/ | Thread transitions, leases, policy and quotas |
| src/engine/ | Email, MCP, outbound dispatch, webhooks and scheduled work |
| src/shared/ | Input safety and tenancy |
| scripts/ | Admin CLI via Wrangler |
| docs/ | Read deployment steps before changing a Cloudflare environment |
| test/ | Local workerd verification |
| .agents/skills/verify/ | End-to-end local Workers verification skill and feature map |

## Data-plane rules

- Derive tenant IDs from authenticated principals or authoritative database rows.
- Use composite foreign keys and scope every tenant query.
- Change thread state only in `src/core/state.ts`. Guard dependent writes with a credential row in a D1 batch.
- Keep D1 read replication disabled. Use primary queries only.
- Keep tenancy exemptions statement-scoped and update the test when adding one.
- Stream mail above 2 MiB without buffering the full message. Wrap external text in the MCP untrusted envelope.
- Keep mail bodies, OTP values, credentials and signing keys out of logs.
- Route OTP raw mail exclusively to the tenant-scoped ephemeral prefix.
- Require human approval for outbound mail. Never retry an ambiguous provider result automatically.
- Use synthetic email and reserved domains in examples and tests.

Run `npm run typecheck` and `npm test` locally. For end-to-end isolated local Workers verification with synthetic fixtures, follow [.agents/skills/verify/SKILL.md](.agents/skills/verify/SKILL.md). Use `npm run admin -- <command>` for local administration. See [deployment](docs/deploy.md) before passing `--remote`.
