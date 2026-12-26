#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { createTestHarness } from 'wrangler';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '../../../..');
const API_ORIGIN = 'https://api.mail-gw.example.net';
const APP_ORIGIN = 'https://app.mail-gw.example.net';

const ALL_FEATURES = [
  'discovery-and-docs',
  'inbound-and-cli-read',
  'mcp-draft-lifecycle',
  'a2a-thread-status',
  'otp-claim-isolation',
];

function usage() {
  console.error(`Usage:
  verify-harness.mjs launch  --state-dir <dir> [--api-port <port>] [--app-port <port>]
  verify-harness.mjs doctor  --state-dir <dir>
  verify-harness.mjs run     --state-dir <dir> --evidence-dir <dir> [--only <feature,...>]
  verify-harness.mjs cleanup --state-dir <dir>
  verify-harness.mjs _serve  --state-dir <dir> --run-id <id> [--api-port <port>] [--app-port <port>]`);
}

function isPathInside(parentDir, childPath) {
  const rel = relative(parentDir, childPath);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function matchesOwnedServeCommand(cmd, absStateDir, runId) {
  return (
    cmd.includes('verify-harness.mjs') &&
    cmd.includes('_serve') &&
    Boolean(runId) &&
    cmd.includes(`--run-id ${runId}`) &&
    cmd.includes(`--state-dir ${absStateDir}`)
  );
}

const KNOWN_STATE_FILES = ['state.json', 'tokens.json', 'server.log'];

function parsePort(raw, label) {
  if (raw === undefined) return 0;
  if (!/^[0-9]+$/.test(raw)) throw new Error(`Invalid ${label}: ${raw}`);
  const port = Number(raw);
  if (port < 0 || port > 65535) throw new Error(`Out-of-range ${label}: ${raw}`);
  return port;
}

function isPortListening(port, host = '127.0.0.1') {
  return new Promise(resolvePort => {
    const socket = createConnection({ port, host });
    socket.setTimeout(500);
    socket.once('connect', () => {
      socket.destroy();
      resolvePort(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolvePort(false);
    });
    socket.once('error', () => {
      socket.destroy();
      resolvePort(false);
    });
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function getProcessCommand(pid) {
  try {
    const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'command=']);
    return stdout.trim();
  } catch {
    return '';
  }
}

async function getPortOwnerPids(port) {
  try {
    const { stdout } = await execFileAsync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
    return stdout
      .split(/\s+/)
      .map(s => Number(s.trim()))
      .filter(n => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

async function listenStrict(server, port, label) {
  if (port > 0 && await isPortListening(port)) {
    throw new Error(`${label} port ${port} is already in use; refusing to borrow an existing service.`);
  }
  await new Promise((resolveListen, rejectListen) => {
    const onError = err => {
      server.off('listening', onListening);
      rejectListen(new Error(`Failed to bind ${label} on 127.0.0.1:${port}: ${err.message}`));
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
  return server.address().port;
}

function makeProxy(harness, targetOrigin) {
  return createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? Buffer.concat(chunks) : undefined;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (k.toLowerCase() === 'host' || v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) headers.append(k, item);
        } else {
          headers.set(k, v);
        }
      }
      const response = await harness.fetch(targetOrigin + req.url, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body,
        redirect: 'manual',
      });
      const outHeaders = {};
      for (const [k, v] of response.headers.entries()) {
        if (k.toLowerCase() === 'set-cookie') continue;
        outHeaders[k] = v;
      }
      const setCookies = response.headers.getSetCookie?.() ?? [];
      if (setCookies.length) outHeaders['set-cookie'] = setCookies;
      res.writeHead(response.status, outHeaders);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('Verify proxy error: ' + (err instanceof Error ? err.message : String(err)));
    }
  });
}

async function seedAndIngest(worker) {
  await worker.applyD1Migrations('DB');
  const env = await worker.getEnv();
  const db = env.DB;

  const domA = 'dom_' + 'A'.repeat(26);
  const domDisabled = 'dom_' + 'D'.repeat(26);
  const domOther = 'dom_' + 'C'.repeat(26);

  await db.batch([
    db.prepare(`INSERT INTO tenants(id,slug,plan,created_at) VALUES
      ('ten_verify','verify-shop','self_hosted',0),
      ('ten_other','other-shop','self_hosted',0)`),
    db.prepare(`INSERT INTO domains(id,tenant_id,name,status,created_at,updated_at) VALUES
      (?1,'ten_verify','shop-a.example','active',0,0),
      (?2,'ten_verify','shop-disabled.example','disabled',0,0),
      (?3,'ten_other','shop-other.example','active',0,0)`).bind(domA, domDisabled, domOther),
    db.prepare(`INSERT INTO threads(id,tenant_id,domain_id,our_addr,counterparty,subject,state,created_at,updated_at) VALUES
      ('thr_disabled_fixture','ten_verify',?1,'sales@shop-disabled.example','buyer@customer.example','Disabled fixture','triaged',0,0),
      ('thr_other_tenant_fixture','ten_other',?2,'sales@shop-other.example','buyer@customer.example','Other tenant fixture','triaged',0,0)`)
      .bind(domDisabled, domOther),
  ]);

  const secret = 's'.repeat(32);
  const hash = createHash('sha256').update(secret).digest('hex');
  const tokens = {};
  const tokenDefs = [
    ['A', 'ten_verify', 'reader', [`read:${domA}`], null],
    ['D', 'ten_verify', 'allDomainsReader', ['read:*'], null],
    ['W', 'ten_verify', 'worker', [`read:${domA}`, `draft:${domA}`], null],
    ['O', 'ten_verify', 'otp', [`otp:${domA}`], null],
    ['R', 'ten_verify', 'revoked', [`read:${domA}`], 1],
  ];
  for (const [key, tenantId, name, scopes, revokedAt] of tokenDefs) {
    const id = 'tok_' + key.repeat(26);
    await db.prepare(`INSERT INTO tokens(id,tenant_id,agent_name,secret_sha256,scopes,created_at,revoked_at,expires_at)
      VALUES (?,?,?,?,?,0,?,NULL)`)
      .bind(id, tenantId, name, hash, JSON.stringify(scopes), revokedAt)
      .run();
    tokens[name] = `ilk_${id}_${secret}`;
  }

  // Ingest real synthetic fixture email through local Worker inbound handler (offline postal-mime, local D1/R2).
  const contactEml = readFileSync(resolve(REPO_ROOT, 'test/fixtures/contact.eml'), 'utf8').replace(/\r?\n/g, '\r\n');
  const contactRes = await worker.email({
    from: 'buyer@customer.example',
    to: 'sales@shop-a.example',
    raw: contactEml,
  });
  if (contactRes.outcome !== 'ok') {
    throw new Error(`Synthetic contact.eml ingestion failed: ${JSON.stringify(contactRes)}`);
  }

  const threadRow = await db.prepare(
    `SELECT id FROM threads WHERE tenant_id='ten_verify' AND domain_id=?1 AND our_addr='sales@shop-a.example' AND subject='Quote request' ORDER BY created_at DESC, id DESC LIMIT 1`,
  )
    .bind(domA)
    .first();
  if (!threadRow?.id) {
    throw new Error('Expected ingested contact.eml thread in D1, found none.');
  }

  // Ingest synthetic OTP email through local Worker inbound handler (reserved .example domains only).
  const otpEml = [
    'From: Synthetic Auth <no-reply@auth.example>',
    'To: verify@shop-a.example',
    'Message-ID: <otp-verify-1@auth.example>',
    'Subject: Your verification code',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'Your synthetic verification code is 482913. It expires in 10 minutes.',
  ].join('\r\n');
  const otpRes = await worker.email({
    from: 'no-reply@auth.example',
    to: 'verify@shop-a.example',
    raw: otpEml,
  });
  if (otpRes.outcome !== 'ok') {
    throw new Error(`Synthetic OTP email ingestion failed: ${JSON.stringify(otpRes)}`);
  }

  return {
    tokens,
    seededThreadId: String(threadRow.id),
    disabledThreadId: 'thr_disabled_fixture',
    otherTenantThreadId: 'thr_other_tenant_fixture',
  };
}

async function cmdServe(stateDir, apiPort, appPort, runIdArg) {
  const absStateDir = resolve(stateDir);
  mkdirSync(absStateDir, { recursive: true });
  const runId = runIdArg || randomBytes(6).toString('hex');
  const harness = createTestHarness({
    workers: [{
      configPath: resolve(REPO_ROOT, 'wrangler.example.jsonc'),
      secrets: {
        WEBHOOK_MASTER_KEY: 'synthetic-verify-webhook-key',
        SESSION_PEPPER: 'synthetic-verify-session-pepper',
      },
    }],
  });

  await harness.listen();
  const worker = harness.getWorker();
  const seeded = await seedAndIngest(worker);

  const apiServer = makeProxy(harness, API_ORIGIN);
  const appServer = makeProxy(harness, APP_ORIGIN);
  let boundApiPort;
  let boundAppPort;
  try {
    boundApiPort = await listenStrict(apiServer, apiPort, 'API');
    boundAppPort = await listenStrict(appServer, appPort, 'APP');
  } catch (err) {
    apiServer.close();
    appServer.close();
    await harness.close();
    throw err;
  }

  const tokensPath = resolve(absStateDir, 'tokens.json');
  writeFileSync(tokensPath, JSON.stringify(seeded.tokens, null, 2));
  chmodSync(tokensPath, 0o600);

  const state = {
    runId,
    pid: process.pid,
    stateDir: absStateDir,
    scriptPath: SCRIPT_PATH,
    startedAt: new Date().toISOString(),
    apiPort: boundApiPort,
    appPort: boundAppPort,
    apiUrl: `http://127.0.0.1:${boundApiPort}`,
    appUrl: `http://127.0.0.1:${boundAppPort}`,
    tokensPath,
    seededThreadId: seeded.seededThreadId,
    disabledThreadId: seeded.disabledThreadId,
    otherTenantThreadId: seeded.otherTenantThreadId,
  };
  writeFileSync(resolve(absStateDir, 'state.json'), JSON.stringify(state, null, 2));

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await Promise.all([
      new Promise(r => apiServer.close(r)),
      new Promise(r => appServer.close(r)),
    ]);
    await harness.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

async function cmdLaunch(stateDir, apiPort, appPort) {
  const absStateDir = resolve(stateDir);
  if (existsSync(absStateDir)) {
    const stat = lstatSync(absStateDir);
    if (!stat.isDirectory()) {
      throw new Error(`State path ${absStateDir} exists and is not a directory.`);
    }
    const existingEntries = readdirSync(absStateDir);
    if (existingEntries.length > 0) {
      throw new Error(`State dir ${absStateDir} is not empty (${existingEntries.length} entries); refusing to launch into a non-empty directory.`);
    }
  }
  if (apiPort > 0 && await isPortListening(apiPort)) {
    throw new Error(`API port ${apiPort} is already in use; refusing to borrow an existing service.`);
  }
  if (appPort > 0 && await isPortListening(appPort)) {
    throw new Error(`APP port ${appPort} is already in use; refusing to borrow an existing service.`);
  }

  mkdirSync(absStateDir, { recursive: true });
  const statePath = resolve(absStateDir, 'state.json');
  const runId = randomBytes(6).toString('hex');
  const logPath = resolve(absStateDir, 'server.log');
  writeFileSync(logPath, '');
  const args = [SCRIPT_PATH, '_serve', '--state-dir', absStateDir, '--run-id', runId];
  if (apiPort > 0) args.push('--api-port', String(apiPort));
  if (appPort > 0) args.push('--app-port', String(appPort));

  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootLog = '';
  child.stdout?.on('data', chunk => {
    bootLog += chunk.toString();
    writeFileSync(logPath, bootLog);
  });
  child.stderr?.on('data', chunk => {
    bootLog += chunk.toString();
    writeFileSync(logPath, bootLog);
  });
  child.unref();

  const deadline = Date.now() + 30_000;
  let state = null;
  while (Date.now() < deadline) {
    if (!isPidAlive(child.pid)) {
      throw new Error(`Harness exited early (pid=${child.pid}). Log:\n${bootLog}`);
    }
    if (existsSync(statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(statePath, 'utf8'));
        if (parsed.pid === child.pid && parsed.apiUrl && parsed.appUrl) {
          const [hRes, lRes] = await Promise.all([
            fetch(`${parsed.apiUrl}/healthz`),
            fetch(`${parsed.appUrl}/llms.txt`),
          ]);
          if (hRes.status === 200 && (await hRes.text()) === 'ok' && lRes.status === 200) {
            state = parsed;
            break;
          }
        }
      } catch {
        // Not ready yet
      }
    }
    await new Promise(r => setTimeout(r, 200));
  }
  child.stdout?.destroy();
  child.stderr?.destroy();

  if (!state) {
    try { process.kill(child.pid, 'SIGTERM'); } catch {}
    throw new Error(`Timed out waiting for local Workers harness readiness. Log:\n${bootLog}`);
  }

  console.log(JSON.stringify({
    status: 'ready',
    runId: state.runId,
    pid: state.pid,
    apiUrl: state.apiUrl,
    appUrl: state.appUrl,
    seededThreadId: state.seededThreadId,
    stateDir: absStateDir,
  }, null, 2));
}

async function cmdDoctor(stateDir) {
  const absStateDir = resolve(stateDir);
  const statePath = resolve(absStateDir, 'state.json');
  if (!existsSync(statePath)) {
    throw new Error(`No state.json found at ${statePath}. Run launch first.`);
  }
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (state.stateDir !== absStateDir || !state.runId) {
    throw new Error(`State file at ${statePath} does not match state-dir ${absStateDir} or lacks runId.`);
  }
  const checks = [];

  const alive = isPidAlive(state.pid);
  checks.push({ name: 'pid_alive', ok: alive, pid: state.pid });
  if (!alive) throw new Error(`Recorded harness PID ${state.pid} is not running.`);

  const cmd = await getProcessCommand(state.pid);
  const ownedCmd = matchesOwnedServeCommand(cmd, absStateDir, state.runId);
  checks.push({ name: 'pid_matches_harness', ok: ownedCmd, runId: state.runId });
  if (!ownedCmd) throw new Error(`PID ${state.pid} does not match verify-harness.mjs _serve for runId=${state.runId} and state-dir=${absStateDir}.`);

  const apiOwners = await getPortOwnerPids(state.apiPort);
  const appOwners = await getPortOwnerPids(state.appPort);
  const apiOwned = apiOwners.includes(state.pid);
  const appOwned = appOwners.includes(state.pid);
  checks.push({ name: 'api_port_owned', ok: apiOwned, port: state.apiPort, owners: apiOwners });
  checks.push({ name: 'app_port_owned', ok: appOwned, port: state.appPort, owners: appOwners });
  if (!apiOwned || !appOwned) {
    throw new Error(`Port ownership mismatch: expected PID ${state.pid}, got api=${JSON.stringify(apiOwners)} app=${JSON.stringify(appOwners)}.`);
  }

  const [healthRes, llmsRes, cardRes] = await Promise.all([
    fetch(`${state.apiUrl}/healthz`),
    fetch(`${state.appUrl}/llms.txt`),
    fetch(`${state.apiUrl}/.well-known/agent-card.json`),
  ]);
  const healthBody = await healthRes.text();
  checks.push({ name: 'api_healthz', ok: healthRes.status === 200 && healthBody === 'ok', status: healthRes.status });
  checks.push({ name: 'app_llms', ok: llmsRes.status === 200, status: llmsRes.status });
  checks.push({ name: 'api_agent_card', ok: cardRes.status === 200, status: cardRes.status });

  const allOk = checks.every(c => c.ok);
  console.log(JSON.stringify({ status: allOk ? 'healthy' : 'unhealthy', runId: state.runId, pid: state.pid, checks }, null, 2));
  if (!allOk) process.exit(1);
}

async function mcpCall(apiUrl, token, toolName, args) {
  let version;
  let session;
  let nextId = 0;
  async function rpc(method, params, notification = false) {
    const id = notification ? undefined : ++nextId;
    const res = await fetch(`${apiUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(version ? { 'MCP-Protocol-Version': version } : {}),
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (!res.ok) {
      return { httpStatus: res.status, body: await res.text() };
    }
    if (notification && res.status === 202) return { httpStatus: 202 };
    const json = await res.json();
    if (method === 'initialize') session = res.headers.get('Mcp-Session-Id');
    return { httpStatus: res.status, json };
  }

  const init = await rpc('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'inboxlease-verify', version: '1' },
  });
  if (init.httpStatus !== 200) return init;
  version = init.json.result.protocolVersion;
  await rpc('notifications/initialized', undefined, true);
  return await rpc('tools/call', { name: toolName, arguments: args });
}

async function runCli(apiUrl, token, cliArgs) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [resolve(REPO_ROOT, 'scripts/cli.mjs'), ...cliArgs], {
      cwd: REPO_ROOT,
      env: { ...process.env, INBOXLEASE_MCP_URL: `${apiUrl}/mcp`, INBOXLEASE_TOKEN: token },
      timeout: 15_000,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

async function cmdRun(stateDir, evidenceDir, onlyList) {
  const absStateDir = resolve(stateDir);
  const absEvidenceDir = resolve(evidenceDir);
  if (isPathInside(absStateDir, absEvidenceDir)) {
    throw new Error(`Evidence dir ${absEvidenceDir} must not be inside or equal to state dir ${absStateDir}.`);
  }
  mkdirSync(absEvidenceDir, { recursive: true });

  const state = JSON.parse(readFileSync(resolve(absStateDir, 'state.json'), 'utf8'));
  const tokens = JSON.parse(readFileSync(state.tokensPath, 'utf8'));

  const selected = onlyList && onlyList.length ? onlyList : ALL_FEATURES;
  const knownSelected = selected.filter(f => ALL_FEATURES.includes(f));
  const unknownFeatures = selected.filter(f => !ALL_FEATURES.includes(f));
  if (knownSelected.length === 0 || unknownFeatures.length > 0) {
    const summary = {
      status: 'UNVERIFIED',
      runId: state.runId,
      reason: unknownFeatures.length > 0 ? 'Unknown feature(s) in --only' : '0 cases selected or all skipped',
      requested: selected,
      unknownFeatures,
      executed: 0,
      passed: 0,
      failed: 0,
      skipped: selected.length,
    };
    writeFileSync(resolve(absEvidenceDir, 'summary.json'), JSON.stringify(summary, null, 2));
    console.error(JSON.stringify(summary, null, 2));
    process.exit(2);
  }

  const results = [];
  const record = async (feature, fn) => {
    const started = Date.now();
    try {
      const evidence = await fn();
      const entry = { runId: state.runId, feature, status: 'pass', durationMs: Date.now() - started, evidence };
      results.push(entry);
      writeFileSync(resolve(absEvidenceDir, `${feature}.json`), JSON.stringify(entry, null, 2));
    } catch (err) {
      const entry = {
        runId: state.runId,
        feature,
        status: 'fail',
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      };
      results.push(entry);
      writeFileSync(resolve(absEvidenceDir, `${feature}.json`), JSON.stringify(entry, null, 2));
    }
  };

  for (const feature of knownSelected) {
    if (feature === 'discovery-and-docs') {
      await record(feature, async () => {
        const health = await fetch(`${state.apiUrl}/healthz`);
        assert.equal(health.status, 200);
        assert.equal(await health.text(), 'ok');

        const llms = await fetch(`${state.appUrl}/llms.txt`);
        assert.equal(llms.status, 200);
        const llmsText = await llms.text();
        assert.match(llmsText, /\/docs\/mcp-schema\.json/);

        const mcpSchemaRes = await fetch(`${state.appUrl}/docs/mcp-schema.json`);
        assert.equal(mcpSchemaRes.status, 200);
        const mcpSchema = await mcpSchemaRes.json();
        assert.deepEqual(mcpSchema.tools.map(tool => tool.name).sort(), [
          'claim_thread', 'get_otp', 'get_thread', 'list_threads', 'reconcile_thread_state',
          'record_external_inbound', 'record_external_outbound', 'release_thread', 'resolve_thread',
          'set_followup', 'submit_reply', 'withdraw_draft',
        ]);

        const a2aSchemaRes = await fetch(`${state.appUrl}/docs/a2a-schema.json`);
        assert.equal(a2aSchemaRes.status, 200);

        const cardRes = await fetch(`${state.apiUrl}/.well-known/agent-card.json`);
        assert.equal(cardRes.status, 200);
        const card = await cardRes.json();
        assert.equal(card.skills[0].id, 'thread_status_lookup');

        // Negative checks: unauthenticated console redirects (303) to /auth/login, POST /auth/login without CSRF returns 403.
        const unauthConsole = await fetch(`${state.appUrl}/console/threads`, { redirect: 'manual' });
        assert.equal(unauthConsole.status, 303);
        assert.equal(unauthConsole.headers.get('location'), '/auth/login');

        const badCsrf = await fetch(`${state.appUrl}/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'email=owner@shop-a.example',
        });
        assert.equal(badCsrf.status, 403);

        return {
          healthz: 200,
          llmsStatus: 200,
          mcpToolCount: mcpSchema.tools.length,
          agentCardSkill: card.skills[0].id,
          negativeUnauthConsoleStatus: unauthConsole.status,
          negativeUnauthConsoleLocation: unauthConsole.headers.get('location'),
          negativeMissingCsrfStatus: badCsrf.status,
        };
      });
    } else if (feature === 'inbound-and-cli-read') {
      await record(feature, async () => {
        const listRes = await runCli(state.apiUrl, tokens.reader, ['threads', 'list', '--domain', 'shop-a.example', '--limit', '10']);
        assert.equal(listRes.exitCode, 0, listRes.stderr);
        const listJson = JSON.parse(listRes.stdout);
        const found = listJson.threads.find(t => t.thread_id === state.seededThreadId);
        assert.ok(found, 'Ingested contact.eml thread must appear in CLI threads list');
        assert.equal(found.untrusted.subject, 'Quote request');

        const getRes = await runCli(state.apiUrl, tokens.reader, ['threads', 'get', state.seededThreadId]);
        assert.equal(getRes.exitCode, 0, getRes.stderr);
        const getJson = JSON.parse(getRes.stdout);
        assert.equal(getJson.messages.length, 1);
        assert.match(getJson.messages[0].untrusted.body, /EXTERNAL_EMAIL/);
        assert.match(getJson.messages[0].untrusted.body, /Visible request/);
        assert.doesNotMatch(getJson.messages[0].untrusted.body, /script content|hidden content/);

        // Negative checks: bad CLI flag -> exit 2; revoked token -> exit 3 with redacted stderr.
        const badArg = await runCli(state.apiUrl, tokens.reader, ['threads', 'list', '--limit', '999']);
        assert.equal(badArg.exitCode, 2);
        assert.doesNotMatch(badArg.stderr, /ilk_|Visible request/);

        const revoked = await runCli(state.apiUrl, tokens.revoked, ['threads', 'list']);
        assert.equal(revoked.exitCode, 3);
        assert.doesNotMatch(revoked.stderr, /ilk_|Visible request/);

        return {
          seededThreadId: state.seededThreadId,
          listExitCode: listRes.exitCode,
          getExitCode: getRes.exitCode,
          subject: found.untrusted.subject,
          externalEmailWrapped: true,
          negativeInvalidFlagExitCode: badArg.exitCode,
          negativeRevokedTokenExitCode: revoked.exitCode,
        };
      });
    } else if (feature === 'mcp-draft-lifecycle') {
      await record(feature, async () => {
        // Negative checks: reader token cannot claim (NOT_FOUND anti-enumeration); OTP-only token cannot list_threads (SCOPE_DENIED).
        const deniedClaim = await mcpCall(state.apiUrl, tokens.reader, 'claim_thread', { thread_id: state.seededThreadId });
        assert.equal(deniedClaim.httpStatus, 200);
        assert.equal(deniedClaim.json.result.isError, true);
        assert.equal(deniedClaim.json.result.structuredContent.code, 'NOT_FOUND');

        const deniedList = await mcpCall(state.apiUrl, tokens.otp, 'list_threads', { limit: 1 });
        assert.equal(deniedList.httpStatus, 200);
        assert.equal(deniedList.json.result.isError, true);
        assert.equal(deniedList.json.result.structuredContent.code, 'SCOPE_DENIED');

        // Worker writes: claim_thread -> set_followup -> submit_reply (held for human approval).
        const claimRes = await mcpCall(state.apiUrl, tokens.worker, 'claim_thread', {
          thread_id: state.seededThreadId,
          lease_seconds: 300,
        });
        assert.equal(claimRes.httpStatus, 200);
        assert.ok(!claimRes.json.result.isError, JSON.stringify(claimRes.json));
        const { fence, version } = claimRes.json.result.structuredContent;

        // Write-then-reread after claim_thread: independent get_thread confirms claimed state & lease owner.
        const rereadClaim = await mcpCall(state.apiUrl, tokens.reader, 'get_thread', { thread_id: state.seededThreadId });
        assert.equal(rereadClaim.httpStatus, 200);
        assert.ok(!rereadClaim.json.result.isError, JSON.stringify(rereadClaim.json));
        assert.equal(rereadClaim.json.result.structuredContent.thread.state, 'claimed');
        assert.equal(rereadClaim.json.result.structuredContent.thread.lease?.owner, 'worker');

        const followupRes = await mcpCall(state.apiUrl, tokens.worker, 'set_followup', {
          thread_id: state.seededThreadId,
          stage: 'quoted',
          next_action: 'Await human approval on synthetic draft',
        });
        assert.equal(followupRes.httpStatus, 200);
        assert.ok(!followupRes.json.result.isError, JSON.stringify(followupRes.json));

        const draftRes = await mcpCall(state.apiUrl, tokens.worker, 'submit_reply', {
          thread_id: state.seededThreadId,
          fence,
          based_on_version: version,
          idempotency_key: `verify-draft-${state.runId}`,
          body_text: 'Synthetic reply draft held for human approval.',
        });
        assert.equal(draftRes.httpStatus, 200);
        assert.ok(!draftRes.json.result.isError, JSON.stringify(draftRes.json));
        const draftOut = draftRes.json.result.structuredContent;
        assert.equal(draftOut.status, 'held');
        assert.equal(draftOut.thread_state, 'needs_approval');

        // Write-then-reread: independent get_thread call via Reader token confirms persisted state in D1.
        const reread = await mcpCall(state.apiUrl, tokens.reader, 'get_thread', { thread_id: state.seededThreadId });
        assert.equal(reread.httpStatus, 200);
        assert.ok(!reread.json.result.isError, JSON.stringify(reread.json));
        const persisted = reread.json.result.structuredContent;
        assert.equal(persisted.thread.state, 'needs_approval');
        assert.equal(persisted.thread.untrusted.stage, 'quoted');
        assert.equal(persisted.thread.untrusted.next_action, 'Await human approval on synthetic draft');
        assert.equal(persisted.outbound[0].outbound_id, draftOut.outbound_id);
        assert.equal(persisted.outbound[0].status, 'held');

        const ref = { thread_id: state.seededThreadId, outbound_id: draftOut.outbound_id };
        const denied = await mcpCall(state.apiUrl, tokens.reader, 'withdraw_draft', ref);
        assert.equal(denied.httpStatus, 200);
        assert.equal(denied.json.result.isError, true);
        assert.equal(denied.json.result.structuredContent.code, 'NOT_FOUND');
        const withdrawn = await mcpCall(state.apiUrl, tokens.worker, 'withdraw_draft', ref);
        assert.equal(withdrawn.httpStatus, 200);
        assert.equal(withdrawn.json.result.structuredContent.status, 'cancelled');
        const after = await mcpCall(state.apiUrl, tokens.reader, 'get_thread', { thread_id: state.seededThreadId });
        assert.equal(after.httpStatus, 200);
        assert.equal(after.json.result.structuredContent.thread.state, 'triaged');
        assert.equal(after.json.result.structuredContent.outbound[0].outbound_id, ref.outbound_id);
        assert.equal(after.json.result.structuredContent.outbound[0].status, 'cancelled');

        return {
          withdrawnState: after.json.result.structuredContent.thread.state,
          negativeReaderWithdrawalCode: denied.json.result.structuredContent.code,
          negativeReaderClaimCode: deniedClaim.json.result.structuredContent.code,
          negativeOtpListCode: deniedList.json.result.structuredContent.code,
          outboundId: draftOut.outbound_id,
          rereadThreadState: persisted.thread.state,
          rereadOutboundStatus: persisted.outbound[0].status,
          rereadStage: persisted.thread.untrusted.stage,
        };
      });
    } else if (feature === 'a2a-thread-status') {
      await record(feature, async () => {
        const callA2a = async (threadId, headers = { 'A2A-Version': '1.0' }, token = tokens.reader) => {
          const res = await fetch(`${state.apiUrl}/a2a`, {
            method: 'POST',
            headers: {
              ...(token ? { Authorization: `Bearer ${token}` } : {}),
              'Content-Type': 'application/json',
              ...headers,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 'verify-a2a-1',
              method: 'SendMessage',
              params: {
                message: {
                  messageId: 'verify-msg-1',
                  role: 'ROLE_USER',
                  parts: [{ data: { threadId } }],
                },
              },
            }),
          });
          return { status: res.status, json: res.headers.get('content-type')?.includes('json') ? await res.json() : null };
        };

        // Positive check 1: domain-scoped reader token (read:<domA>) finds the seeded thread.
        const okRes = await callA2a(state.seededThreadId);
        assert.equal(okRes.status, 200);
        const data = okRes.json.result.message.parts[0].data;
        assert.equal(data.found, true);
        assert.equal(data.threadId, state.seededThreadId);
        assert.ok(['triaged', 'needs_approval'].includes(data.state));

        // Positive check 2: wildcard reader token (read:*) also finds the seeded active-domain thread.
        const wildcardOkRes = await callA2a(state.seededThreadId, { 'A2A-Version': '1.0' }, tokens.allDomainsReader);
        assert.equal(wildcardOkRes.status, 200);
        const wildcardData = wildcardOkRes.json.result.message.parts[0].data;
        assert.equal(wildcardData.found, true);
        assert.equal(wildcardData.threadId, state.seededThreadId);
        assert.equal(wildcardData.state, data.state);

        // Negative checks:
        // - missing A2A-Version -> -32009
        // - disabled domain with read:* token -> found: false (exercises d.status='active' guard)
        // - cross-tenant thread with read:* token -> found: false (exercises t.tenant_id guard)
        // - revoked token -> HTTP 401
        const noVer = await callA2a(state.seededThreadId, {});
        assert.equal(noVer.status, 200);
        assert.equal(noVer.json.error.code, -32009);

        const disabledRes = await callA2a(state.disabledThreadId, { 'A2A-Version': '1.0' }, tokens.allDomainsReader);
        assert.equal(disabledRes.status, 200);
        assert.equal(disabledRes.json.result.message.parts[0].data.found, false);

        const otherTenantRes = await callA2a(state.otherTenantThreadId, { 'A2A-Version': '1.0' }, tokens.allDomainsReader);
        assert.equal(otherTenantRes.status, 200);
        assert.equal(otherTenantRes.json.result.message.parts[0].data.found, false);

        const revokedRes = await callA2a(state.seededThreadId, { 'A2A-Version': '1.0' }, tokens.revoked);
        assert.equal(revokedRes.status, 401);

        return {
          found: data.found,
          wildcardFound: wildcardData.found,
          observedState: data.state,
          negativeMissingVersionCode: noVer.json.error.code,
          negativeDisabledDomainFound: disabledRes.json.result.message.parts[0].data.found,
          negativeOtherTenantFound: otherTenantRes.json.result.message.parts[0].data.found,
          negativeRevokedStatus: revokedRes.status,
        };
      });
    } else if (feature === 'otp-claim-isolation') {
      await record(feature, async () => {
        // Negative check: reader token lacks otp scope -> NOT_FOUND (anti-enumeration).
        const denied = await mcpCall(state.apiUrl, tokens.reader, 'get_otp', { domain: 'shop-a.example' });
        assert.equal(denied.httpStatus, 200);
        assert.equal(denied.json.result.isError, true);
        assert.equal(denied.json.result.structuredContent.code, 'NOT_FOUND');

        // Scoped OTP token claims the synthetic code (never write the raw OTP value to logs or evidence).
        const claimed = await mcpCall(state.apiUrl, tokens.otp, 'get_otp', {
          domain: 'shop-a.example',
          to_addr: 'verify@shop-a.example',
          sender_domain: 'auth.example',
        });
        assert.equal(claimed.httpStatus, 200);
        assert.ok(!claimed.json.result.isError, JSON.stringify(claimed.json));
        const otp = claimed.json.result.structuredContent;
        assert.equal(otp.kind, 'code');
        assert.equal(otp.value.length, 6);
        assert.equal(otp.sender_domain, 'auth.example');

        return {
          negativeReaderOtpCode: denied.json.result.structuredContent.code,
          otpId: otp.otp_id,
          kind: otp.kind,
          valueLength: otp.value.length,
          senderDomain: otp.sender_domain,
          redacted: true,
        };
      });
    }
  }

  const passed = results.filter(r => r.status === 'pass').length;
  const failed = results.filter(r => r.status === 'fail').length;
  const summary = {
    status: failed > 0 ? 'FAIL' : passed === 0 ? 'UNVERIFIED' : 'PASS',
    runId: state.runId,
    executed: results.length,
    passed,
    failed,
    skipped: 0,
    evidenceDir: absEvidenceDir,
    results: results.map(({ feature, status, durationMs, error }) => ({ feature, status, durationMs, ...(error ? { error } : {}) })),
  };
  writeFileSync(resolve(absEvidenceDir, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));

  if (failed > 0) process.exit(1);
  if (passed === 0) process.exit(2);
}

async function cmdCleanup(stateDir) {
  const absStateDir = resolve(stateDir);
  const statePath = resolve(absStateDir, 'state.json');
  if (!existsSync(statePath)) {
    throw new Error(`Refusing cleanup: no harness state.json found at ${statePath}.`);
  }
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (state.stateDir !== absStateDir || !state.runId) {
    throw new Error(`Refusing cleanup: state.json ownership mismatch (expected stateDir=${absStateDir} with runId).`);
  }
  const pid = state.pid;
  let stopped = false;

  if (pid && isPidAlive(pid)) {
    const cmd = await getProcessCommand(pid);
    if (!matchesOwnedServeCommand(cmd, absStateDir, state.runId)) {
      throw new Error(`Refusing to kill PID ${pid}: command does not match verify-harness.mjs _serve for runId=${state.runId} and state-dir=${absStateDir} (${cmd}).`);
    }
    process.kill(pid, 'SIGTERM');
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await new Promise(r => setTimeout(r, 100));
    }
    if (isPidAlive(pid)) {
      process.kill(pid, 'SIGKILL');
      const killDeadline = Date.now() + 3_000;
      while (Date.now() < killDeadline && isPidAlive(pid)) {
        await new Promise(r => setTimeout(r, 100));
      }
    }
    if (isPidAlive(pid)) {
      throw new Error(`Process ${pid} did not exit after SIGKILL.`);
    }
    stopped = true;
  }

  // Verify both ports are actually released.
  const portDeadline = Date.now() + 5_000;
  let apiReleased = false;
  let appReleased = false;
  while (Date.now() < portDeadline) {
    apiReleased = !(await isPortListening(state.apiPort));
    appReleased = !(await isPortListening(state.appPort));
    if (apiReleased && appReleased) break;
    await new Promise(r => setTimeout(r, 100));
  }
  if (!apiReleased || !appReleased) {
    throw new Error(`Ports not released after cleanup: apiPort=${state.apiPort} released=${apiReleased}, appPort=${state.appPort} released=${appReleased}`);
  }

  // Remove only known harness files; never delete unknown/external files.
  for (const name of KNOWN_STATE_FILES) {
    const filePath = resolve(absStateDir, name);
    if (existsSync(filePath) && lstatSync(filePath).isFile()) {
      unlinkSync(filePath);
    }
  }
  const remaining = readdirSync(absStateDir);
  let removedStateDir = false;
  if (remaining.length === 0) {
    rmdirSync(absStateDir);
    removedStateDir = true;
  }

  const output = {
    status: remaining.length === 0 ? 'cleaned' : 'cleaned_with_preserved_entries',
    runId: state.runId,
    pid,
    stopped,
    apiPortReleased: apiReleased,
    appPortReleased: appReleased,
    removedStateDir,
    stateDir: absStateDir,
    ...(remaining.length > 0 ? { preservedUnexpectedEntries: remaining } : {}),
  };
  console.log(JSON.stringify(output, null, 2));
  if (remaining.length > 0) {
    process.exit(1);
  }
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') {
    usage();
    process.exit(command ? 0 : 2);
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      'state-dir': { type: 'string' },
      'evidence-dir': { type: 'string' },
      'api-port': { type: 'string' },
      'app-port': { type: 'string' },
      'run-id': { type: 'string' },
      only: { type: 'string' },
    },
  });

  if (!values['state-dir']) {
    usage();
    process.exit(2);
  }

  if (command === '_serve') {
    await cmdServe(values['state-dir'], parsePort(values['api-port'], 'api-port'), parsePort(values['app-port'], 'app-port'), values['run-id']);
  } else if (command === 'launch') {
    await cmdLaunch(values['state-dir'], parsePort(values['api-port'], 'api-port'), parsePort(values['app-port'], 'app-port'));
  } else if (command === 'doctor') {
    await cmdDoctor(values['state-dir']);
  } else if (command === 'run') {
    if (!values['evidence-dir']) {
      usage();
      process.exit(2);
    }
    const onlyList = values.only ? values.only.split(',').map(s => s.trim()).filter(Boolean) : [];
    await cmdRun(values['state-dir'], values['evidence-dir'], onlyList);
  } else if (command === 'cleanup') {
    await cmdCleanup(values['state-dir']);
  } else {
    usage();
    process.exit(2);
  }
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
