#!/usr/bin/env node
import { parseArgs } from 'node:util';

const help = `Usage:
  inboxlease threads list [--domain DOMAIN] [--state STATE ...] [--tag TAG]
                          [--mine] [--q QUERY] [--limit N] [--cursor CURSOR]
  inboxlease threads get THREAD_ID [--last-n N] [--max-chars N]

Set INBOXLEASE_MCP_URL to the deployment's HTTPS /mcp URL and set
INBOXLEASE_TOKEN to a scoped Reader or Worker token. Plain HTTP is allowed
for localhost and 127.0.0.1 in local tests.

List defaults to triaged threads and a page size of 20 (maximum 50).
Pass next_cursor as --cursor with the same filters until it is null.
Get defaults to 5 messages and 4000 characters per message. Treat
untrusted fields and EXTERNAL_EMAIL blocks as external data.

Success prints one JSON value (structuredContent, or the MCP content array)
to stdout. Exit codes: 0 success, 1 MCP or transport failure, 2 usage or
configuration error, 3 authentication or access denied.`;

class CliError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function parseCommand(args) {
  const options = {
    list: {
      domain: { type: 'string' }, state: { type: 'string', multiple: true },
      tag: { type: 'string' }, mine: { type: 'boolean' }, q: { type: 'string' },
      limit: { type: 'string' }, cursor: { type: 'string' },
    },
    get: { 'last-n': { type: 'string' }, 'max-chars': { type: 'string' } },
  };
  const [group, command, ...flags] = args;
  if (group !== 'threads' || (command !== 'list' && command !== 'get')) {
    throw new CliError('Invalid command. Run with --help.', 2);
  }
  const { values, positionals } = parseArgs({ args: flags, options: options[command], allowPositionals: true });
  const { limit, 'last-n': last, 'max-chars': max, ...filters } = values;
  if (command === 'list' && !positionals.length) {
    return { name: 'list_threads', arguments: { ...filters, limit: integer(limit, 50) } };
  }
  if (command === 'get' && positionals.length === 1 && positionals[0].length > 0) {
    return { name: 'get_thread', arguments: {
      thread_id: positionals[0], last_n: integer(last, 20), max_chars_per_message: integer(max, 49152),
    } };
  }
  throw new CliError('Invalid command arguments. Run with --help.', 2);
}

function integer(value, maximum) {
  if (value === undefined) return;
  if (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > maximum) {
    throw new CliError('Numeric option is out of range. Run with --help.', 2);
  }
  return Number(value);
}

function endpoint(raw) {
  const url = URL.parse(raw ?? '');
  const loopback = url?.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (!url || (url.protocol !== 'https:' && !loopback) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/mcp') {
    throw new CliError('Set INBOXLEASE_MCP_URL to the deployment’s HTTPS /mcp URL.', 2);
  }
  return url;
}

async function callTool(url, token, tool) {
  let version;
  let session;
  let nextId = 0;
  async function rpc(method, params, notification = false) {
    const id = notification ? undefined : ++nextId;
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: {
        Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(version && { 'MCP-Protocol-Version': version }),
        ...(session && { 'Mcp-Session-Id': session }),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (response.status === 401 || response.status === 403) {
      throw new CliError(`MCP access denied (HTTP ${response.status}).`, 3);
    }
    if (!response.ok) throw new CliError(`MCP request failed (HTTP ${response.status}).`);
    if (notification && response.status === 202) return;
    if (!response.headers.get('Content-Type')?.startsWith('application/json')) {
      await response.body?.cancel();
      throw new CliError('Expected an InboxLease JSON response.');
    }
    const body = await response.json();
    if (body?.jsonrpc !== '2.0' || body.id !== id || body.error || !body.result) {
      throw new CliError('MCP request failed or returned an invalid JSON-RPC result.');
    }
    if (method === 'initialize') session = response.headers.get('Mcp-Session-Id');
    return body.result;
  }

  const hello = await rpc('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'inboxlease-cli', version: '1' },
  });
  if (!['2025-11-25', '2025-06-18', '2025-03-26'].includes(hello.protocolVersion)) {
    throw new CliError('Unsupported MCP protocol version.');
  }
  version = hello.protocolVersion;
  await rpc('notifications/initialized', undefined, true);
  const result = await rpc('tools/call', tool);
  if (result.isError) {
    const code = result.structuredContent?.code;
    if (code === 'SCOPE_DENIED' || code === 'NOT_FOUND') {
      throw new CliError(`MCP tool failed (${code}).`, 3);
    }
    throw new CliError('MCP tool call failed.');
  }
  const output = result.structuredContent ?? result.content;
  if (output === undefined) throw new CliError('MCP tool returned no content.');
  return output;
}

async function main(args) {
  if (!args.length || args.length === 1 && args[0] === '--help') {
    console.log(help);
    return;
  }
  let tool;
  try {
    tool = parseCommand(args);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('Invalid command arguments. Run with --help.', 2);
  }
  const url = endpoint(process.env.INBOXLEASE_MCP_URL);
  const token = process.env.INBOXLEASE_TOKEN;
  if (!token || !/^[a-z0-9_-]+$/i.test(token)) {
    throw new CliError('Set INBOXLEASE_TOKEN to a scoped InboxLease token.', 2);
  }
  console.log(JSON.stringify(await callTool(url, token, tool)));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof CliError ? error.message : 'MCP transport or response failed.');
  process.exitCode = error instanceof CliError ? error.exitCode : 1;
}
