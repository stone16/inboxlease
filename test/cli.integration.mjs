import { runInNewContext } from 'node:vm';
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
  for (const [key, name, scope, revoked, expired] of [
    ['A', 'reader', 'read:' + domainA, null],
    ['B', 'otp', 'otp:' + domainA, null],
    ['C', 'revoked', 'read:' + domainA, 1],
    ['D', 'allDomains', 'read:*', null],
    ['E', 'draft', 'draft:' + domainA, null],
    ['F', 'expired', 'read:' + domainA, null, 1],
  ]) {
    const id = 'tok_' + key.repeat(26);
    await db.prepare(`INSERT INTO tokens(id,tenant_id,agent_name,secret_sha256,scopes,created_at,revoked_at,expires_at)
      VALUES (?,'tenant-a',?,?,?,0,?,?)`).bind(id, name, hash, JSON.stringify([scope]), revoked, expired ?? null).run();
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
    ['claim_thread','get_otp','get_thread','list_threads','reconcile_thread_state','record_external_inbound','record_external_outbound','release_thread','resolve_thread','set_followup','submit_reply','withdraw_draft']);
});

test('A2A v1.0.1 JSON-RPC exposes only scoped, synchronous thread status', { timeout: 180_000 }, async t => {
  const harness = createTestHarness({ workers: [{
    configPath: 'wrangler.example.jsonc', secrets: { WEBHOOK_MASTER_KEY: 'synthetic' },
  }] });
  t.after(() => harness.close());
  await harness.listen();
  const worker = harness.getWorker();
  await worker.applyD1Migrations('DB');
  const db = (await worker.getEnv()).DB;
  const tokens = await seed(db);
  const cardPath = '/.well-known/agent-card.json';
  const discovery = await harness.fetch(api + cardPath);
  assert.equal(discovery.status, 200);
  const card = await discovery.json();
  assert.deepEqual(card.supportedInterfaces, [{ url: api + '/a2a', protocolVersion: '1.0', protocolBinding: 'JSONRPC' }]);
  assert.deepEqual(card.capabilities, { streaming: false, pushNotifications: false, extendedAgentCard: false });
  assert.deepEqual(card.securitySchemes.bearerAuth, { httpAuthSecurityScheme: { scheme: 'Bearer' } });
  assert.deepEqual(card.securityRequirements, [{ schemes: { bearerAuth: { list: [] } } }]);
  assert.deepEqual(card.skills.map(skill => skill.id), ['thread_status_lookup']);
  assert.equal(card.version, metadata.version);
  assert.equal(discovery.headers.get('Cache-Control'), 'public, max-age=300');
  assert.ok(discovery.headers.get('ETag'));
  assert.equal((await harness.fetch(api + cardPath, { headers: { 'If-None-Match': discovery.headers.get('ETag') } })).status, 304);
  assert.equal((await harness.fetch(app + cardPath)).status, 404);
  assert.equal((await harness.fetch(api + '/a2a')).status, 404);
  const schemaUrl = app + '/docs/a2a-schema.json';
  const schemaResponse = await harness.fetch(schemaUrl);
  assert.equal(schemaResponse.status, 200);
  const reference = await schemaResponse.json();
  assert.equal(reference.version, card.version);
  assert.equal(reference.protocolVersion, card.supportedInterfaces[0].protocolVersion);
  assert.equal(reference.endpoint, card.supportedInterfaces[0].url);
  assert.equal(reference.agentCard, api + cardPath);
  assert.equal(reference.skill.id, card.skills[0].id);
  assert.equal(reference.skill.mediaType, card.defaultInputModes[0]);
  assert.deepEqual(reference.skill.inputSchema.required, ['threadId']);
  const llms = await (await harness.fetch(app + '/llms.txt')).text();
  assert.ok(llms.includes(schemaUrl) && llms.includes(reference.agentCard));

  function call(method, params, headers = {}, body = JSON.stringify({ jsonrpc: '2.0', id: 'rpc-id', method, params })) {
    const requestHeaders = new Headers({
      'A2A-Version': '1.0', 'Content-Type': 'application/json', Authorization: 'Bearer ' + tokens.reader, ...headers,
    });
    if (headers['A2A-Version'] === null) requestHeaders.delete('A2A-Version');
    return harness.fetch(api + '/a2a', { method: 'POST', body, headers: requestHeaders });
  }
  const message = threadId => ({ messageId: 'client-id', role: 'ROLE_USER', parts: [{ data: { threadId } }] });
  async function rpc(method, params, headers) {
    const response = await call(method, params, headers);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Type'), /^application\/json/);
    const reply = await response.json();
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, 'rpc-id');
    return reply;
  }
  async function lookup(id, headers) {
    const reply = await rpc('SendMessage', { message: message(id) }, headers);
    const { messageId, contextId, ...payload } = reply.result.message;
    assert.ok(messageId && contextId);
    assert.deepEqual(Object.keys(reply.result), ['message']);
    assert.equal(payload.role, 'ROLE_AGENT');
    assert.deepEqual(payload.parts, [{ mediaType: 'application/json', data: payload.parts[0].data }]);
    assert.deepEqual(Object.keys(payload).sort(), ['parts', 'role']);
    return payload.parts[0].data;
  }
  const before = await db.prepare("SELECT * FROM threads WHERE id='thread-2'").first();
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await lookup('thread-2'), { found: true, threadId: 'thread-2', state: 'triaged' });
  }
  assert.deepEqual(await db.prepare("SELECT * FROM threads WHERE id='thread-2'").first(), before);
  for (const id of ['missing','thread-outside-domain','thread-outside-tenant']) {
    assert.deepEqual(await lookup(id), { found: false });
  }
  for (const id of ['thread-disabled','thread-outside-tenant']) {
    assert.deepEqual(await lookup(id, { Authorization: 'Bearer ' + tokens.allDomains }), { found: false });
  }
  for (const token of ['', 'invalid', tokens.revoked, tokens.expired]) {
    const denied = await call('ListTasks', {}, { Authorization: token && 'Bearer ' + token });
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get('WWW-Authenticate'), 'Bearer');
  }
  for (const token of [tokens.otp, tokens.draft]) {
    assert.equal((await call('ListTasks', {}, { Authorization: 'Bearer ' + token })).status, 403);
  }
  assert.deepEqual((await rpc('ListTasks')).result, { tasks: [], pageSize: 50, totalSize: 0, nextPageToken: '' });
  assert.deepEqual((await rpc('ListTasks', {
    tenant: '', contextId: 'context', status: 'TASK_STATE_WORKING', pageSize: 1, pageToken: '',
    includeArtifacts: false, historyLength: 0, statusTimestampAfter: '2000-01-01T00:00:00Z',
  })).result, { tasks: [], pageSize: 1, totalSize: 0, nextPageToken: '' });
  for (const [method, params, code] of [
    ['GetTask', { id: 'thread-2', historyLength: 0 }, -32001],
    ['CancelTask', { id: 'other-task' }, -32001],
    ['SendMessage', { message: { ...message('thread-2'), taskId: 'thread-2' } }, -32001],
    ['SendMessage', { message: { ...message('thread-2'), parts: [{ text: 'test' }] } }, -32005],
    ['SendMessage', { message: { ...message('thread-2'), parts: [{ data: { threadId: 'thread-2', body: true } }] } }, -32602],
    ['SendMessage', { tenant: 'tenant-a', message: message('thread-2') }, -32602],
    ['GetTask', {}, -32602],
    ['CancelTask', { id: '' }, -32602],
    ['ListTasks', { pageToken: 'invented' }, -32602],
    ['ListTasks', { pageSize: 0 }, -32602],
    ['ListTasks', { pageSize: 101 }, -32602],
    ['ListTasks', { status: 'working' }, -32602],
    ['ListTasks', { historyLength: -1 }, -32602],
    ['ListTasks', { statusTimestampAfter: 'bad' }, -32602],
    ['ListTasks', { includeArtifacts: 'false' }, -32602],
    ['message/send', {}, -32601],
    ...['SendStreamingMessage','SubscribeToTask','GetExtendedAgentCard'].map(method => [method, {}, -32004]),
    ...['CreateTaskPushNotificationConfig','GetTaskPushNotificationConfig','ListTaskPushNotificationConfigs',
      'DeleteTaskPushNotificationConfig'].map(method => [method, {}, -32003]),
  ]) {
    const { error } = await rpc(method, params);
    assert.equal(error.code, code, method);
    assert.ok(Array.isArray(error.data) && error.data.length > 0, method);
    for (const detail of error.data) {
      assert.equal(detail['@type'], 'type.googleapis.com/google.rpc.ErrorInfo', method);
      assert.ok(detail.reason, method);
    }
  }
  for (const version of ['', '0.3', '1.0.1', '2.0']) {
    assert.equal((await rpc('ListTasks', {}, { 'A2A-Version': version })).error.code, -32009);
  }
  assert.equal((await rpc('ListTasks', {}, { 'A2A-Version': null })).error.code, -32009);
  assert.equal((await rpc('ListTasks', {}, { 'Content-Type': 'text/plain' })).error.code, -32005);
  for (const [body, code] of [['{', -32700], ['{}', -32600], ['[]', -32600]]) {
    const reply = await (await call(null, null, {}, body)).json();
    assert.equal(reply.id, null);
    assert.equal(reply.error.code, code);
  }
  assert.equal((await call(null, null, {}, ' '.repeat(65537))).status, 413);

  const sdkPython = process.env.INBOXLEASE_A2A_SDK_PYTHON;
  const tckCheckout = process.env.INBOXLEASE_A2A_TCK;
  if (!sdkPython && !tckCheckout) return;
  let tckMode = false;
  const bridge = createServer(async (req, res) => {
    try {
      const path = tckMode && req.url === '/a2a/' ? '/a2a' : req.url;
      if (path !== cardPath && path !== '/a2a') return res.writeHead(404).end();
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const { host, ...headers } = req.headers;
      // The pinned TCK does not consume its documented auth variables.
      if (tckMode && path === '/a2a') headers.authorization ??= 'Bearer ' + tokens.reader;
      const response = await harness.fetch(api + path, {
        method: req.method, headers, body: req.method === 'POST' ? Buffer.concat(chunks) : undefined,
      });
      const responseHeaders = Object.fromEntries(response.headers);
      if (tckMode && path === cardPath && response.ok) {
        const card = await response.json();
        card.supportedInterfaces[0].url = loopback + '/a2a';
        delete responseHeaders['content-length'];
        return res.writeHead(response.status, responseHeaders).end(JSON.stringify(card));
      }
      res.writeHead(response.status, responseHeaders);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  }).listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  t.after(() => new Promise(resolve => bridge.close(resolve)));
  const loopback = 'http://127.0.0.1:' + bridge.address().port;
  if (sdkPython) {
    const result = await exec(sdkPython, ['test/a2a-sdk.py', loopback, api], {
      env: { ...process.env, A2A_AUTH_TOKEN: tokens.reader }, timeout: 15_000,
    });
    t.diagnostic(result.stdout.trim());
  }
  if (tckCheckout) {
    tckMode = true;
    const tckPython = process.env.INBOXLEASE_A2A_TCK_PYTHON;
    const result = await exec(tckPython || 'uv', [...(tckPython ? [] : ['run', '--locked', 'python']), 'run_tck.py',
      '--sut-host', loopback, '--transport', 'jsonrpc', '--', '-rs'], {
      cwd: tckCheckout,
      timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
    }).catch(error => {
      t.diagnostic(error.stdout || '');
      t.diagnostic(error.stderr || '');
      throw new Error('Pinned upstream TCK exited with code ' + error.code);
    });
    t.diagnostic(result.stdout.trim());
  }
});

test('login enables submission only after Turnstile completes and recovers from failures', async t => {
  const harness = createTestHarness({
    workers: [{
      configPath: 'wrangler.example.jsonc',
      secrets: { WEBHOOK_MASTER_KEY: 'synthetic', SESSION_PEPPER: 'synthetic',
        TURNSTILE_SITE_KEY: 'synthetic-site', TURNSTILE_SECRET_KEY: 'synthetic-secret' },
    }],
  });
  t.after(() => harness.close());
  await harness.listen();
  const response = await harness.fetch(app + '/auth/login');
  const body = await response.text();
  assert.match(body, /<button class="primary" disabled>Send sign-in link/);
  assert.match(body, /role="status">Waiting for verification/);
  const script = body.match(/<script>([^]*?)<\/script>/)[1];
  assert.ok(body.indexOf(script) < body.indexOf('src="https://challenges.cloudflare.com'));
  const hash = createHash('sha256').update(script).digest('base64');
  const csp = response.headers.get('Content-Security-Policy');
  assert.equal(csp.match(/script-src [^;]+/)[0], `script-src https://challenges.cloudflare.com 'sha256-${hash}'`);
  assert.match(csp, /frame-src https:\/\/challenges.cloudflare.com/);

  const button = { disabled: true };
  const status = {};
  const events = {};
  let timer;
  const window = { addEventListener(name, fn) { events[name] = fn; } };
  const document = { querySelector(selector) {
    if (selector === '.auth-form button') return button;
    assert.equal(selector, '#verification-status');
    assert.ok(body.includes('id="verification-status"'));
    return status;
  }};
  runInNewContext(script, { window, document, setTimeout(fn) { timer = fn; }, clearTimeout() { timer = null; } });
  const callback = attr => window[body.match(new RegExp('data-' + attr + '="([^"]+)"'))[1]];
  assert.ok(body.includes('id="turnstile-api"'));
  timer();
  assert.match(status.textContent, /reload/i);
  assert.equal(button.disabled, true);
  events.error({ target: { id: 'turnstile-api' } });
  assert.match(status.textContent, /could not load/i);
  for (const fail of [callback('error-callback'), callback('expired-callback'), callback('timeout-callback'),
    events.offline, () => events.pageshow({ persisted: true }), () => callback('callback')('')]) {
    callback('callback')('synthetic-token');
    assert.equal(button.disabled, false);
    assert.equal(timer, null);
    fail();
    assert.equal(button.disabled, true);
    assert.match(status.textContent, /reload/i);
  }
});
