import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { createTestHarness } from 'wrangler';
import metadata from '../package.json' with { type: 'json' };

const exec = promisify(execFile);
const api = 'https://api.mail-gw.example.net';
const app = 'https://app.mail-gw.example.net';
const fixtureBody = 'Synthetic external message body';
const secret = 's'.repeat(32);

async function seed(db) {
  await db.prepare(`INSERT INTO tenants(id,slug,plan,created_at) VALUES
    ('tenant-a','fixture-a','self_hosted',0),('tenant-b','fixture-b','self_hosted',0)`).run();
  const domains = [
    ['A', 'tenant-a', 'shop-a.example', 'active', ['thread-2', 'thread-1']],
    ['B', 'tenant-a', 'shop-b.example', 'active', ['thread-outside-domain']],
    ['C', 'tenant-b', 'shop-c.example', 'active', ['thread-outside-tenant']],
    ['D', 'tenant-a', 'shop-d.example', 'disabled', ['thread-disabled']],
  ];
  for (const [key, tenant, name, status, threads] of domains) {
    const domain = 'dom_' + key.repeat(26);
    await db.prepare('INSERT INTO domains(id,tenant_id,name,status,created_at,updated_at) VALUES (?,?,?,?,0,0)')
      .bind(domain, tenant, name, status).run();
    for (const thread of threads) {
      await db.prepare(`INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,state,created_at,updated_at)
        VALUES (?,?,?,?,?,'triaged',0,0)`).bind(thread, tenant, domain, 'sales@' + name, 'buyer@customer.example').run();
    }
  }
  const domainA = 'dom_' + 'A'.repeat(26);
  await db.prepare(`INSERT INTO messages(id,tenant_id,domain_id,thread_id,from_addr,to_addrs,received_at,raw_key,
    raw_sha256,size_bytes,body_text,parse_status)
    VALUES ('message','tenant-a',?,'thread-2','buyer@customer.example','[]',0,'synthetic','synthetic',0,?,'ok')`)
    .bind(domainA, fixtureBody).run();
  const hash = createHash('sha256').update(secret).digest('hex');
  const tokens = {};
  for (const [key, name, scope, revoked] of [
    ['A', 'reader', 'read:' + domainA, null],
    ['B', 'otp', 'otp:' + domainA, null],
    ['C', 'revoked', 'read:' + domainA, 1],
    ['D', 'allDomains', 'read:*', null],
  ]) {
    const id = 'tok_' + key.repeat(26);
    await db.prepare(`INSERT INTO tokens(id,tenant_id,agent_name,secret_sha256,scopes,created_at,revoked_at)
      VALUES (?,'tenant-a',?,?,?,0,?)`).bind(id, name, hash, JSON.stringify([scope]), revoked).run();
    tokens[name] = 'ilk_' + id + '_' + secret;
  }
  return tokens;
}

test('anonymous agent docs and the shipped CLI agree with the local workerd MCP endpoint', { timeout: 60_000 }, async t => {
  const harness = createTestHarness({
    workers: [{
      configPath: 'wrangler.example.jsonc',
      secrets: { WEBHOOK_MASTER_KEY: 'synthetic' },
    }],
  });
  t.after(() => harness.close());
  await harness.listen();
  assert.equal((await harness.fetch(api + '/healthz')).status, 200);
  const worker = harness.getWorker();
  await worker.applyD1Migrations('DB');
  const tokens = await seed((await worker.getEnv()).DB);

  let redirect = false;
  let redirectedRequests = 0;
  const requests = [];
  // Loopback ingress preserves the configured public API host inside workerd.
  const server = createServer(async (req, res) => {
    try {
      if (req.url === '/redirect-target') {
        redirectedRequests++;
        return res.writeHead(200).end();
      }
      if (redirect) return res.writeHead(307, { Location: '/redirect-target' }).end();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      requests.push(JSON.parse(body).method);
      const { host, ...headers } = req.headers;      const response = await harness.fetch(api + req.url, {
        method: req.method, headers, body,
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port + '/mcp';
  const cli = async (args, token = tokens.reader, url = endpoint) => {
    try {
      const { stdout, stderr } = await exec(process.execPath, ['scripts/cli.mjs', ...args], {
        env: { ...process.env, INBOXLEASE_TOKEN: token, INBOXLEASE_MCP_URL: url }, timeout: 10_000,
      });
      assert.equal(stderr, '');
      return { code: 0, stdout };
    } catch (error) {
      if (typeof error.code !== 'number') throw error;
      assert.equal(error.stdout, '');
      assert.doesNotMatch(error.stderr, /ilk_|Synthetic external message body|fixture-a|shop-a\.example/);
      return { code: error.code, stderr: error.stderr };
    }
  };

  assert.match((await cli(['--help'], '', '')).stdout, /INBOXLEASE_TOKEN/);
  assert.equal(requests.length, 0);
  const firstRun = await cli(['threads','list','--domain','shop-a.example','--limit','1']);
  assert.equal(firstRun.code, 0, firstRun.stderr + JSON.stringify(requests));
  const first = JSON.parse(firstRun.stdout);
  assert.deepEqual(requests, ['initialize','notifications/initialized','tools/call']);
  assert.deepEqual(first.threads.map(thread => thread.thread_id), ['thread-2']);
  assert.equal(first.next_cursor, 'thread-2');
  const next = JSON.parse((await cli(['threads','list','--domain','shop-a.example','--limit','1','--cursor',first.next_cursor])).stdout);
  assert.deepEqual(next.threads.map(thread => thread.thread_id), ['thread-1']);
  assert.equal(next.next_cursor, null);
  const detail = JSON.parse((await cli(['threads','get','thread-2','--last-n','1'])).stdout);
  assert.equal(detail.thread.thread_id, 'thread-2');
  assert.match(detail.messages[0].untrusted.body, /<<<EXTERNAL_EMAIL[\s\S]+Synthetic external message body/);

  const missing = await cli(['threads','get','missing']);
  assert.equal(missing.code, 3);
  assert.match(missing.stderr, /NOT_FOUND/);
  for (const thread of ['thread-outside-domain', 'thread-outside-tenant']) {
    assert.deepEqual(await cli(['threads','get',thread]), missing);
  }
  assert.deepEqual(await cli(['threads','get','thread-disabled'], tokens.allDomains), missing);
  assert.deepEqual(await cli(['threads','list'], tokens.otp),
    { code: 3, stderr: 'MCP tool failed (SCOPE_DENIED).\n' });
  assert.deepEqual(await cli(['threads','list'], tokens.revoked),
    { code: 3, stderr: 'MCP access denied (HTTP 401).\n' });
  assert.equal((await cli(['threads','list'], '')).code, 2);
  assert.equal((await cli(['threads','list'], tokens.reader, 'http://api.example/mcp')).code, 2);
  assert.equal((await cli(['threads','list','--token',tokens.reader])).code, 2);
  redirect = true;
  assert.equal((await cli(['threads','list'])).code, 1);
  assert.equal(redirectedRequests, 0);
  redirect = false;

  for (const [path, type, content] of [
    ['/docs', 'text/html', /<h1>Connect an agent<\/h1>/],
    ['/llms.txt', 'text/plain', /https:\/\/app\.mail-gw\.example\.net\/docs\/mcp-schema\.json/],
    ['/docs/mcp-schema.json', 'application/json', /"tools":\[/],
  ]) {
    const response = await harness.fetch(app + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Cache-Control'), 'public, max-age=300');
    assert.match(response.headers.get('Content-Type'), new RegExp(type));
    assert.equal(response.headers.get('Set-Cookie'), null);
    const body = await response.text();
    assert.match(body, content);
    assert.doesNotMatch(body, /ilk_|fixture-a|buyer@|Synthetic external message body|WEBHOOK_MASTER_KEY/);
    assert.equal((await harness.fetch(api + path)).status, 404);
    assert.equal((await harness.fetch('https://other.example' + path)).status, 404);
    assert.equal((await harness.fetch(app + path, { method: 'POST' })).status, 404);
  }

  const reference = await (await harness.fetch(app + '/docs/mcp-schema.json')).json();
  const rpc = await harness.fetch(api + '/mcp', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tokens.reader, 'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-03-26' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  const { result } = await rpc.json();
  assert.equal(reference.version, metadata.version);
  assert.deepEqual(reference.tools, result.tools.map(({ name, inputSchema, outputSchema }) =>
    ({ name, inputSchema, outputSchema })));
  assert.deepEqual(reference.tools.map(tool => tool.name).sort(),
    ['claim_thread','get_otp','get_thread','list_threads','release_thread','resolve_thread','set_followup','submit_reply']);
});
