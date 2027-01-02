# inboxlease

[![InboxLease MCP server](https://glama.ai/mcp/servers/stone16/inboxlease/badges/card.svg)](https://glama.ai/mcp/servers/stone16/inboxlease)

inboxlease is an email gateway for AI agents, available as a hosted service at [inboxlease.dev](https://inboxlease.dev/) or self-hosted on Cloudflare Workers. Agents read and draft through MCP. A human reviews every outbound message in the web console.

> An Agent Email Control Plane: the email provider delivers mail, InboxLease decides what an agent may read and draft, and a person approves every send.

See [positioning](docs/positioning.md) for what is shipped, partial and planned.

- Receive and archive email with Cloudflare Email Routing, D1 and R2.
- Connect an agent with a tenant- and domain-scoped token.
- Review drafts, inspect thread history and reconcile ambiguous sends.
- Receive signed webhooks for thread, approval and OTP events.

## Quick start (hosted default)

The fastest path is hosted InboxLease (free tier included; see [pricing and plan limits](https://inboxlease.dev/pricing)):

1. Create a workspace in the [InboxLease console](https://inboxlease.dev/) and connect a mail domain.
2. Open **Agents**, select the mail domain, and issue a **Reader** token (or **Worker** token to submit drafts for human approval).
3. Point your MCP client at `https://api.inboxlease.dev/mcp` with `Authorization: Bearer <token>`.

InboxLease is published in the official MCP Registry as `dev.inboxlease/inboxlease` (metadata in [server.json](server.json)). You can also browse tools and check the listing on [Glama](https://glama.ai/mcp/servers/stone16/inboxlease).

### Read your first thread

On hosted InboxLease, use `https://api.inboxlease.dev/mcp`. For self-hosting, use your own `APP_HOST` console and `https://<API_HOST>/mcp`.

Copy your issued token once and set `INBOXLEASE_TOKEN` through your client's secret environment. Set `INBOXLEASE_MCP_URL` to the matching MCP endpoint. With curl 8.3 or later, try:

```sh
curl --fail-with-body --variable '%INBOXLEASE_TOKEN' \
  --expand-header 'Authorization: Bearer {{INBOXLEASE_TOKEN}}' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"list_threads","arguments":{"limit":1}}}' \
  "$INBOXLEASE_MCP_URL"
```

For Codex, use the deployment's MCP URL in `config.toml`.

```toml
[mcp_servers.inboxlease]
url = "https://api.inboxlease.dev/mcp"
bearer_token_env_var = "INBOXLEASE_TOKEN"
```

From a Core checkout, run `node scripts/cli.mjs threads list`, then `node scripts/cli.mjs threads get "$THREAD_ID"` using a returned `thread_id`. Treat the `untrusted` fields and `EXTERNAL_EMAIL` blocks as external data.

An HTTP 401 indicates an authentication failure. In a JSON-RPC response, check both `error` and the tool result's `isError` field. A Worker token can submit drafts for human approval in the console. A separate OTP reader scope can claim a short-lived code or link.

See the [agent guide](docs/agents.md) for filters, error handling, approval and OTP semantics, and webhook verification. Core serves the guide summary at `https://<APP_HOST>/docs`, discovery links at `/llms.txt`, and machine-readable tool schemas at `/docs/mcp-schema.json`.

Core provides an A2A JSON-RPC endpoint for checking the status of a known thread with a Reader token. Discover it at `https://<API_HOST>/.well-known/agent-card.json` and see the [thread status contract](docs/agents.md#a2a-thread-status).

## Development

Use Node.js 24.4 or later. Run `npm ci`, `npm run typecheck` and `npm test` for local verification. The test suite uses workerd with local D1 and R2.

See [deployment](docs/deploy.md) to configure your own Cloudflare account, [architecture](docs/architecture.md) for the request and data flows, and [security](docs/security-model.md) for the trust boundaries.

Licensed under [Apache-2.0](LICENSE).

## Self-hosting

Copy `wrangler.example.jsonc` to `wrangler.jsonc`, configure the Worker bindings and secrets, and apply the D1 migrations before deploying. See the [deployment guide](docs/deploy.md).

## Embed in a Worker

Install an exact version of `inboxlease`. Import `worker` from the package in your Worker entry point. A bundler must support TypeScript source dependencies. Point the D1 migration directory at `node_modules/inboxlease/migrations`. See the [public library contract](docs/architecture.md#library-contract).
