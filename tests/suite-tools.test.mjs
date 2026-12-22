import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  auditBrainSessions,
  cleanPreview,
  formatAuditReport,
  formatTimestampShort,
  parseArgs as parseTokenArgs,
  redactSecrets as redactTokenSecrets,
  resolveBrainDirs,
} from '../plugins/agy-suite-core/bin/token-audit.mjs';
import {
  FILE_MAX_TAIL_BYTES,
  HTTP_MAX_BODY_BYTES,
  compileMatcher,
  parseArgs as parseWatchArgs,
  redactSecrets as redactWatchSecrets,
  runWatch,
  validateHttpUrl,
} from '../plugins/agy-suite-core/bin/event-watch.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const EVENT_WATCH_BIN = path.join(REPO_ROOT, 'plugins', 'agy-suite-core', 'bin', 'event-watch.mjs');

function makeTempDir(prefix = 'agy-suite-tools-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTranscript(brainDir, cid, records, { filename = 'transcript.jsonl', mtimeMs = null } = {}) {
  const logsDir = path.join(brainDir, cid, '.system_generated', 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const filePath = path.join(logsDir, filename);
  const body = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(filePath, body, 'utf8');
  if (mtimeMs !== null) {
    const dt = new Date(mtimeMs);
    fs.utimesSync(filePath, dt, dt);
  }
  return filePath;
}

// Construct synthetic secrets dynamically so repository leakage scanners never flag literal test fixtures.
function makeSyntheticSecrets() {
  return {
    googleApiKey: `AIza${'A'.repeat(35)}`,
    githubPat: `ghp_${'1'.repeat(36)}`,
    githubFinePat: `github_pat_${'a'.repeat(24)}`,
    openaiKey: `sk-proj-${'x'.repeat(24)}`,
    bearer: `Bearer ${'z'.repeat(32)}`,
    jwt: `eyJ${'a'.repeat(12)}.eyJ${'b'.repeat(12)}.${'c'.repeat(16)}`,
    pemHeader: ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' '),
    pemFooter: ['-----END', 'RSA', 'PRIVATE KEY-----'].join(' '),
    urlCreds: 'https://alice:topsecretpass@example.invalid/api/v1',
  };
}

function startLocalServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => server.close(() => res())),
      });
    });
  });
}

// ============================================================================
// token-audit.mjs tests
// ============================================================================

test('token-audit: fork deduplication vs --no-dedup', async () => {
  const tmp = makeTempDir('agy-tok-dedup-');
  try {
    const brainDir = path.join(tmp, 'brain');
    const nowMs = Date.parse('2026-12-20T12:00:00Z');

    const sharedSteps = [
      { type: 'USER_INPUT', content: '<USER_REQUEST>Build parser</USER_REQUEST>' },
      {
        type: 'MODEL_RESPONSE',
        created_at: '2026-12-20T10:00:00Z',
        step_index: 1,
        model: 'model-a',
        input_tokens: 10000,
        cache_read_tokens: 50000,
        output_tokens: 500,
        tool_calls: [{ name: 'read_file' }],
      },
      {
        type: 'MODEL_RESPONSE',
        created_at: '2026-12-20T10:01:00Z',
        step_index: 2,
        model: 'model-a',
        input_tokens: 2000,
        cache_read_tokens: 60000,
        output_tokens: 400,
        tool_calls: [],
      },
    ];

    writeTranscript(brainDir, 'aaaa1111-parent', sharedSteps, { mtimeMs: nowMs - 60_000 });
    writeTranscript(
      brainDir,
      'bbbb2222-forked',
      [
        ...sharedSteps,
        {
          type: 'MODEL_RESPONSE',
          created_at: '2026-12-20T10:05:00Z',
          step_index: 3,
          model: 'model-a',
          input_tokens: 3000,
          cache_read_tokens: 65000,
          output_tokens: 300,
          tool_calls: [],
        },
      ],
      { mtimeMs: nowMs - 30_000 },
    );

    // Default (dedup enabled)
    const dedupReport = await auditBrainSessions({ brainDir, nowMs, days: 7 });
    assert.equal(dedupReport.dedup.enabled, true);
    assert.equal(dedupReport.dedup.forkedSessions, 1);
    assert.equal(dedupReport.dedup.duplicateSteps, 2);
    assert.equal(dedupReport.totals.steps, 3);
    assert.equal(dedupReport.totals.uncachedIn, 15000);
    assert.equal(dedupReport.rawTotals.steps, 5);
    assert.equal(dedupReport.rawTotals.uncachedIn, 27000);

    const forkedSession = dedupReport.topSessions.find((s) => s.conversationId === 'bbbb2222-forked');
    assert.equal(forkedSession.forkedSteps, 2);
    assert.equal(forkedSession.uniqueSteps, 1);
    assert.match(forkedSession.preview, /\[fork -2\]/);

    // --no-dedup
    const parsedNoDedup = parseTokenArgs(['--no-dedup', '--brain-dir', brainDir]);
    assert.equal(parsedNoDedup.dedup, false);
    const rawReport = await auditBrainSessions({ ...parsedNoDedup, nowMs });
    assert.equal(rawReport.dedup.enabled, false);
    assert.equal(rawReport.dedup.duplicateSteps, 0);
    assert.equal(rawReport.totals.steps, 5);
    assert.equal(rawReport.totals.uncachedIn, 27000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('token-audit: detects all 4 waste alerts with public recommendations', async () => {
  const tmp = makeTempDir('agy-tok-alerts-');
  try {
    const brainDir = path.join(tmp, 'brain');
    const nowMs = Date.parse('2026-12-20T12:00:00Z');

    // 1. ORCHESTRATOR_SWITCH_THRASH (>= 3 cold switches & >= 300K cold switch uncached)
    writeTranscript(
      brainDir,
      'sw111111-thrash',
      [
        { type: 'USER_INPUT', content: 'Switch thrash test' },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T09:00:00Z', step_index: 1, model: 'model-a', input_tokens: 10000, cache_read_tokens: 90000, output_tokens: 200 },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T09:01:00Z', step_index: 2, model: 'model-b', input_tokens: 120000, cache_read_tokens: 0, output_tokens: 200 },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T09:02:00Z', step_index: 3, model: 'model-a', input_tokens: 120000, cache_read_tokens: 0, output_tokens: 200 },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T09:03:00Z', step_index: 4, model: 'model-b', input_tokens: 120000, cache_read_tokens: 0, output_tokens: 200 },
      ],
      { mtimeMs: nowMs - 10_000 },
    );

    // 2. CRON_WASTE (cron schedule call + low hit %)
    writeTranscript(
      brainDir,
      'cr222222-cron',
      [
        { type: 'USER_INPUT', content: 'Poll inbox every 5 min' },
        {
          type: 'MODEL_RESPONSE',
          created_at: '2026-12-20T08:00:00Z',
          step_index: 1,
          model: 'model-a',
          input_tokens: 50000,
          cache_read_tokens: 10000,
          output_tokens: 300,
          tool_calls: [{ name: 'schedule', args: { CronExpression: '*/5 * * * *' } }],
        },
      ],
      { mtimeMs: nowMs - 20_000 },
    );

    // 3. HEAVY_COMPACTION (>= 3 CHECKPOINTs)
    writeTranscript(
      brainDir,
      'cp333333-compact',
      [
        { type: 'USER_INPUT', content: 'Long refactor' },
        { type: 'CHECKPOINT', created_at: '2026-12-20T07:00:00Z', step_index: 1 },
        { type: 'CHECKPOINT', created_at: '2026-12-20T07:10:00Z', step_index: 2 },
        { type: 'CHECKPOINT', created_at: '2026-12-20T07:20:00Z', step_index: 3 },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T07:25:00Z', step_index: 4, model: 'model-a', input_tokens: 5000, cache_read_tokens: 95000, output_tokens: 500 },
      ],
      { mtimeMs: nowMs - 30_000 },
    );

    // 4. LOW_CACHE_HIT (uncached >= 1M & hit < 82%)
    writeTranscript(
      brainDir,
      'lc444444-lowhit',
      [
        { type: 'USER_INPUT', content: 'Huge uncached session' },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T06:00:00Z', step_index: 1, model: 'model-c', input_tokens: 1_200_000, cache_read_tokens: 300_000, output_tokens: 1000 },
      ],
      { mtimeMs: nowMs - 40_000 },
    );

    const report = await auditBrainSessions({ brainDir, nowMs, days: 7 });
    assert.equal(report.alerts.ORCHESTRATOR_SWITCH_THRASH.length, 1);
    assert.equal(report.alerts.ORCHESTRATOR_SWITCH_THRASH[0].shortId, 'sw111111');
    assert.equal(report.alerts.ORCHESTRATOR_SWITCH_THRASH[0].coldSwitchCount, 3);

    assert.equal(report.alerts.CRON_WASTE.length, 1);
    assert.equal(report.alerts.CRON_WASTE[0].shortId, 'cr222222');
    assert.match(report.alerts.CRON_WASTE[0].recommendation, /event-watch\.mjs/);
    assert.match(report.alerts.CRON_WASTE[0].recommendation, /\/watch/);

    assert.equal(report.alerts.HEAVY_COMPACTION.length, 1);
    assert.equal(report.alerts.HEAVY_COMPACTION[0].shortId, 'cp333333');
    assert.match(report.alerts.HEAVY_COMPACTION[0].recommendation, /recover-context\.mjs/);
    assert.match(report.alerts.HEAVY_COMPACTION[0].recommendation, /\/rc/);
    assert.doesNotMatch(report.alerts.HEAVY_COMPACTION[0].recommendation, /recover-context-extract/);

    assert.equal(report.alerts.LOW_CACHE_HIT.length, 1);
    assert.equal(report.alerts.LOW_CACHE_HIT[0].shortId, 'lc444444');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('token-audit: --utc vs local timezone formatting (zero KST hardcoding)', async () => {
  const tmp = makeTempDir('agy-tok-tz-');
  try {
    const brainDir = path.join(tmp, 'brain');
    const fixedMs = Date.parse('2026-12-20T14:35:00Z');
    writeTranscript(
      brainDir,
      'tz111111-session',
      [
        { type: 'USER_INPUT', content: 'Timezone test' },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T14:35:00Z', step_index: 1, model: 'model-a', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 100 },
      ],
      { mtimeMs: fixedMs },
    );

    const localReport = await auditBrainSessions({ brainDir, nowMs: fixedMs + 1000, utc: false });
    const localMd = formatAuditReport(localReport);
    assert.equal(localReport.utc, false);
    assert.ok(localMd.includes('Updated (Local)'));
    assert.equal(localMd.includes('KST'), false);
    assert.equal(localReport.topSessions[0].mtimeFormatted, formatTimestampShort(fixedMs, { utc: false }));

    const utcOpts = parseTokenArgs(['--utc', '--brain-dir', brainDir]);
    assert.equal(utcOpts.utc, true);
    const utcReport = await auditBrainSessions({ ...utcOpts, nowMs: fixedMs + 1000 });
    const utcMd = formatAuditReport(utcReport);
    assert.equal(utcReport.utc, true);
    assert.ok(utcMd.includes('Updated (UTC)'));
    assert.equal(utcMd.includes('KST'), false);
    assert.equal(utcReport.topSessions[0].mtimeFormatted, '12-20 14:35');
    assert.ok(utcMd.includes('| 12-20 14:35 |'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('token-audit: secret masking inside cleanPreview() and redactSecrets()', () => {
  const sec = makeSyntheticSecrets();
  const samples = [
    `Use key ${sec.googleApiKey} now`,
    `Token ${sec.githubPat} and ${sec.githubFinePat}`,
    `Auth: ${sec.bearer}`,
    `JWT ${sec.jwt}`,
    `OpenAI ${sec.openaiKey}`,
    `${sec.pemHeader}\nMIIEowIBAAKCAQEAtest\n${sec.pemFooter}`,
    `Remote ${sec.urlCreds}`,
    'api_key=super_secret_value_123456',
  ];

  for (const sample of samples) {
    const redacted = redactTokenSecrets(sample);
    const preview = cleanPreview(`<USER_REQUEST>${sample}</USER_REQUEST>`);
    for (const secretVal of [
      sec.googleApiKey,
      sec.githubPat,
      sec.githubFinePat,
      sec.openaiKey,
      sec.jwt,
      'topsecretpass',
      'super_secret_value_123456',
      'zzzzzzzz',
      sec.pemHeader,
    ]) {
      assert.equal(redacted.includes(secretVal), false, `redactSecrets leaked ${secretVal}`);
      assert.equal(preview.includes(secretVal), false, `cleanPreview leaked ${secretVal}`);
    }
  }
});

test('token-audit: multi-root resolution, env overrides, transcript_full.jsonl fallback, and --conv / --current', async () => {
  const tmp = makeTempDir('agy-tok-roots-');
  try {
    const homeDir = path.join(tmp, 'home');
    const brainA = path.join(homeDir, '.gemini', 'antigravity', 'brain');
    const brainIde = path.join(homeDir, '.gemini', 'antigravity-ide', 'brain');
    const appData = path.join(tmp, 'custom-appdata');
    const appDataBrain = path.join(appData, 'brain');
    const customEnvBrain = path.join(tmp, 'env-brain');
    const nowMs = Date.parse('2026-12-20T12:00:00Z');

    // Multi-root default: session in antigravity/brain (compact) + session in antigravity-ide/brain (transcript_full.jsonl fallback)
    writeTranscript(
      brainA,
      'aa110000-compact',
      [
        { type: 'USER_INPUT', content: 'Compact transcript session' },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T10:00:00Z', step_index: 1, model: 'model-a', input_tokens: 1000, cache_read_tokens: 9000, output_tokens: 100 },
      ],
      { filename: 'transcript.jsonl', mtimeMs: nowMs - 60_000 },
    );
    writeTranscript(
      brainIde,
      'bb220000-fullonly',
      [
        { type: 'USER_INPUT', content: 'Fallback full transcript session' },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T11:00:00Z', step_index: 1, model: 'model-b', input_tokens: 2000, cache_read_tokens: 8000, output_tokens: 200 },
      ],
      { filename: 'transcript_full.jsonl', mtimeMs: nowMs - 5_000 },
    );

    const multiRes = await auditBrainSessions({ homeDir, env: {}, nowMs, days: 7 });
    assert.equal(multiRes.activeSessions, 2);
    assert.equal(multiRes.totalTranscripts, 2);
    assert.deepEqual(
      multiRes.topSessions.map((s) => s.conversationId).sort(),
      ['aa110000-compact', 'bb220000-fullonly'],
    );

    // --current without ANTIGRAVITY_CONVERSATION_ID falls back to newest (transcript_full.jsonl session)
    const latestCurrent = await auditBrainSessions({ homeDir, env: {}, current: true, nowMs });
    assert.equal(latestCurrent.activeSessions, 1);
    assert.equal(latestCurrent.topSessions[0].conversationId, 'bb220000-fullonly');

    // --current with ANTIGRAVITY_CONVERSATION_ID selects matching session
    const envCurrent = await auditBrainSessions({
      homeDir,
      env: { ANTIGRAVITY_CONVERSATION_ID: 'aa110000' },
      current: true,
      nowMs,
    });
    assert.equal(envCurrent.activeSessions, 1);
    assert.equal(envCurrent.topSessions[0].conversationId, 'aa110000-compact');

    // --conv prefix match and non-matching --conv (returns 0, never falls back)
    const convMatch = await auditBrainSessions({ homeDir, env: {}, conv: 'BB220000', nowMs });
    assert.equal(convMatch.activeSessions, 1);
    assert.equal(convMatch.topSessions[0].conversationId, 'bb220000-fullonly');

    const convMiss = await auditBrainSessions({ homeDir, env: {}, conv: 'does-not-exist', nowMs });
    assert.equal(convMiss.activeSessions, 0);
    assert.equal(convMiss.topSessions.length, 0);

    // ANTIGRAVITY_APP_DATA_DIR resolution
    writeTranscript(
      appDataBrain,
      'cc330000-appdata',
      [
        { type: 'USER_INPUT', content: 'AppData brain' },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T11:30:00Z', step_index: 1, model: 'model-a', input_tokens: 500, cache_read_tokens: 500, output_tokens: 50 },
      ],
      { mtimeMs: nowMs - 1000 },
    );
    assert.deepEqual(resolveBrainDirs({ env: { ANTIGRAVITY_APP_DATA_DIR: appData }, homeDir }), [appDataBrain]);
    const appDataRes = await auditBrainSessions({ env: { ANTIGRAVITY_APP_DATA_DIR: appData }, homeDir, nowMs });
    assert.equal(appDataRes.activeSessions, 1);
    assert.equal(appDataRes.topSessions[0].conversationId, 'cc330000-appdata');

    // AGY_BRAIN_DIR takes priority over ANTIGRAVITY_APP_DATA_DIR
    writeTranscript(
      customEnvBrain,
      'dd440000-envbrain',
      [
        { type: 'USER_INPUT', content: 'AGY_BRAIN_DIR brain' },
        { type: 'MODEL_RESPONSE', created_at: '2026-12-20T11:45:00Z', step_index: 1, model: 'model-a', input_tokens: 500, cache_read_tokens: 500, output_tokens: 50 },
      ],
      { mtimeMs: nowMs - 500 },
    );
    const envBrainRes = await auditBrainSessions({
      env: { AGY_BRAIN_DIR: customEnvBrain, ANTIGRAVITY_APP_DATA_DIR: appData },
      homeDir,
      nowMs,
    });
    assert.equal(envBrainRes.activeSessions, 1);
    assert.equal(envBrainRes.topSessions[0].conversationId, 'dd440000-envbrain');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// event-watch.mjs tests
// ============================================================================

test('event-watch: command happy paths (--match, --fixed, --json-gt, --expect-change, --timeout-exit)', async () => {
  // 1. --fixed literal matching (regex metacharacters matched literally)
  const fixedRes = await runWatch(
    {
      mode: 'command',
      cmd: 'ignored',
      match: '[status]+(ok)?',
      fixed: true,
      interval: 0.05,
      maxWait: 1,
      label: 'fixed-test',
    },
    {
      runCmdImpl: async () => ({ exitCode: 0, stdout: 'result: [status]+(ok)? done', stderr: '', timedOut: false }),
    },
  );
  assert.equal(fixedRes.event, 'triggered');
  assert.equal(fixedRes.label, 'fixed-test');
  assert.match(fixedRes.output, /\[status\]\+\(ok\)\?/);

  // 2. --json-gt triggers on second poll when value exceeds threshold
  let jsonCalls = 0;
  const jsonRes = await runWatch(
    {
      mode: 'command',
      cmd: 'ignored',
      jsonGt: 'items.length:0',
      interval: 0.05,
      maxWait: 2,
    },
    {
      runCmdImpl: async () => {
        jsonCalls += 1;
        return {
          exitCode: 0,
          stdout: JSON.stringify({ items: jsonCalls >= 2 ? ['a', 'b'] : [] }),
          stderr: '',
          timedOut: false,
        };
      },
    },
  );
  assert.equal(jsonRes.event, 'triggered');
  assert.equal(jsonRes.checks, 2);
  assert.match(jsonRes.reason, /json items\.length=2 > 0/);

  // 3. --expect-change triggers when stdout changes
  let changeCalls = 0;
  const changeRes = await runWatch(
    {
      mode: 'command',
      cmd: 'ignored',
      expectChange: true,
      interval: 0.05,
      maxWait: 2,
    },
    {
      runCmdImpl: async () => {
        changeCalls += 1;
        return { exitCode: 0, stdout: changeCalls === 1 ? 'v1' : 'v2', stderr: '', timedOut: false };
      },
    },
  );
  assert.equal(changeRes.event, 'triggered');
  assert.equal(changeRes.checks, 2);

  // 4. Real CLI smoke test with --timeout-exit 124
  const cliRes = spawnSync(
    process.execPath,
    [
      EVENT_WATCH_BIN,
      '--mode', 'command',
      '--cmd', `${JSON.stringify(process.execPath)} -e "console.log('still-waiting')"`,
      '--match', 'NEVER_MATCHES',
      '--fixed',
      '--interval', '0.05',
      '--max-wait', '0.15',
      '--timeout-exit', '124',
    ],
    { encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(cliRes.status, 124);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.event, 'timeout');
});

test('event-watch: invalid --match regex fails closed immediately (programmatic & CLI)', async () => {
  let executed = false;
  await assert.rejects(
    () =>
      runWatch(
        {
          mode: 'command',
          cmd: 'echo should-not-run',
          match: '[unterminated',
          interval: 0.05,
          maxWait: 1,
        },
        {
          runCmdImpl: async () => {
            executed = true;
            return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
          },
        },
      ),
    /Invalid --match regular expression/,
  );
  assert.equal(executed, false);

  // CLI exits non-zero immediately without running command.
  const cliRes = spawnSync(
    process.execPath,
    [
      EVENT_WATCH_BIN,
      '--mode', 'command',
      '--cmd', `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
      '--match', '(invalid',
      '--max-wait', '5',
    ],
    { encoding: 'utf8', timeout: 5000 },
  );
  assert.notEqual(cliRes.status, 0);
  assert.match(cliRes.stderr, /Invalid --match regular expression/);

  // Same pattern with --fixed is allowed as a literal substring!
  const fixedMatcher = compileMatcher('[unterminated', { fixed: true });
  assert.equal(fixedMatcher.test('hello [unterminated world'), true);
});

test('event-watch: file mode happy path, (size, mtimeMs) change gate, 512KB tail cap, and regular-file check', async () => {
  const tmp = makeTempDir('agy-watch-file-');
  try {
    const logPath = path.join(tmp, 'app.log');
    fs.writeFileSync(logPath, 'init line\n', 'utf8');

    // 1. (size, mtimeMs) gate: when file is untouched, readTailImpl is called ONLY once (baseline), never on unchanged polls!
    let readCount = 0;
    const gateRes = await runWatch(
      {
        mode: 'file',
        path: logPath,
        interval: 0.05,
        debounceMs: 0,
        maxWait: 0.25,
      },
      {
        readTailImpl: (p, size, maxBytes) => {
          readCount += 1;
          return fs.readFileSync(p, 'utf8').slice(-maxBytes);
        },
      },
    );
    assert.equal(gateRes.event, 'timeout');
    assert.ok(gateRes.checks >= 2, `Expected >= 2 polls, got ${gateRes.checks}`);
    assert.equal(readCount, 1, 'Expected 0 file reads on unchanged (size, mtimeMs) polls');

    // 2. Large file > 512KB: reads at most 512KB tail and triggers on appended match
    const bigLogPath = path.join(tmp, 'big.log');
    fs.writeFileSync(bigLogPath, 'A'.repeat(FILE_MAX_TAIL_BYTES + 80_000) + '\n', 'utf8');
    setTimeout(() => {
      fs.appendFileSync(bigLogPath, 'READY_MARKER_XYZ\n', 'utf8');
    }, 100);

    const bigRes = await runWatch({
      mode: 'file',
      path: bigLogPath,
      match: 'READY_MARKER_XYZ',
      fixed: true,
      interval: 0.05,
      debounceMs: 20,
      maxWait: 3,
      maxOutput: 2000,
    });
    assert.equal(bigRes.event, 'triggered');
    assert.ok(bigRes.output.includes('READY_MARKER_XYZ'));

    // 3. Rejects non-regular targets (directory)
    await assert.rejects(
      () => runWatch({ mode: 'file', path: tmp, interval: 0.05, maxWait: 1 }),
      /requires a regular file/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('event-watch: http mode happy path, 1MB body cap, redirect: manual, and IMDS/scheme blocking', async () => {
  // 1. IMDS & scheme validation tests (zero network calls)
  const blockedUrls = [
    'http://169.254.169.254/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://[::ffff:169.254.169.254]/',
    'file:///etc/passwd',
    'ftp://example.com/data',
  ];
  let fetchCalled = false;
  const guardFetch = async () => {
    fetchCalled = true;
    throw new Error('fetch must not be called for blocked URL');
  };
  for (const badUrl of blockedUrls) {
    assert.throws(() => validateHttpUrl(badUrl), /Blocked|Disallowed/);
    await assert.rejects(
      () => runWatch({ mode: 'http', url: badUrl, expectStatus: 200, maxWait: 1 }, { fetchImpl: guardFetch }),
      /Blocked|Disallowed/,
    );
  }
  assert.equal(fetchCalled, false);

  // Local dev server hosts are allowed
  assert.ok(validateHttpUrl('http://localhost:3000/health'));
  assert.ok(validateHttpUrl('http://127.0.0.1:8080/ready'));
  assert.ok(validateHttpUrl('http://[::1]:8080/ready'));

  // 2. Real local HTTP server tests: happy path, redirect: manual, and 1 MB streaming cap
  let healthHits = 0;
  let redirectTargetHits = 0;
  const srv = await startLocalServer((req, res) => {
    if (req.url === '/health') {
      healthHits += 1;
      if (healthHits < 2) {
        res.writeHead(503, { 'content-type': 'text/plain' });
        res.end('starting');
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('service ok');
      }
      return;
    }
    if (req.url === '/redirect-to-imds') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end('redirecting');
      return;
    }
    if (req.url === '/redirect-local') {
      res.writeHead(302, { Location: `${srv.baseUrl}/redirect-landed` });
      res.end('redirecting');
      return;
    }
    if (req.url === '/redirect-landed') {
      redirectTargetHits += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('landed');
      return;
    }
    if (req.url === '/huge') {
      res.writeHead(200, { 'content-type': 'text/plain' });
      // Stream 1.5 MB (> 1 MB cap) with a marker only at the very end past 1 MB.
      const chunk = 'X'.repeat(64 * 1024);
      for (let i = 0; i < 24; i += 1) {
        res.write(chunk);
      }
      res.end('PAST_1MB_TAIL_MARKER');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    // Happy path: 503 -> 200 with --expect-status 200 and --match
    const healthRes = await runWatch({
      mode: 'http',
      url: `${srv.baseUrl}/health`,
      expectStatus: 200,
      match: 'service ok',
      fixed: true,
      interval: 0.05,
      maxWait: 3,
    });
    assert.equal(healthRes.event, 'triggered');
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.checks, 2);

    // redirect: 'manual' — observes 302 directly without following Location
    const redir302 = await runWatch({
      mode: 'http',
      url: `${srv.baseUrl}/redirect-to-imds`,
      expectStatus: 302,
      interval: 0.05,
      maxWait: 2,
    });
    assert.equal(redir302.event, 'triggered');
    assert.equal(redir302.status, 302);

    const redirNoFollow = await runWatch({
      mode: 'http',
      url: `${srv.baseUrl}/redirect-local`,
      expectStatus: 200,
      interval: 0.05,
      maxWait: 0.15,
    });
    assert.equal(redirNoFollow.event, 'timeout');
    assert.equal(redirectTargetHits, 0, 'redirect: manual must never follow Location header');

    // 1 MB streaming body cap: bodyTruncated === true, marker past 1 MB is NOT read
    const hugeRes = await runWatch({
      mode: 'http',
      url: `${srv.baseUrl}/huge`,
      expectStatus: 200,
      interval: 0.05,
      maxWait: 3,
      maxOutput: HTTP_MAX_BODY_BYTES + 1000,
    });
    assert.equal(hugeRes.event, 'triggered');
    assert.equal(hugeRes.bodyTruncated, true);
    assert.ok(Buffer.byteLength(hugeRes.output, 'utf8') <= HTTP_MAX_BODY_BYTES);
    assert.equal(hugeRes.output.includes('PAST_1MB_TAIL_MARKER'), false);
  } finally {
    await srv.close();
  }
});

test('event-watch: redacts high-confidence secrets in output, reason, and error', async () => {
  const sec = makeSyntheticSecrets();
  const noisy = [
    `key=${sec.googleApiKey}`,
    `pat=${sec.githubPat}`,
    `auth=${sec.bearer}`,
    `url=${sec.urlCreds}`,
    `${sec.pemHeader}\nSECRETBODY\n${sec.pemFooter}`,
  ].join(' | ');

  // Trigger via --match capturing a secret so BOTH reason and output must be scrubbed!
  const cmdRes = await runWatch(
    {
      mode: 'command',
      cmd: 'ignored',
      match: 'pat=[^ ]+',
      interval: 0.05,
      maxWait: 1,
    },
    {
      runCmdImpl: async () => ({ exitCode: 0, stdout: noisy, stderr: '', timedOut: false }),
    },
  );
  assert.equal(cmdRes.event, 'triggered');
  for (const leaked of [sec.googleApiKey, sec.githubPat, 'topsecretpass', 'SECRETBODY', 'zzzzzzzz', sec.pemHeader]) {
    assert.equal(cmdRes.output.includes(leaked), false, `output leaked ${leaked}`);
    assert.equal(cmdRes.reason.includes(leaked), false, `reason leaked ${leaked}`);
  }

  // HTTP error redacts credentials in error & timeout reason
  const errRes = await runWatch(
    {
      mode: 'http',
      url: 'http://alice:supersecret@127.0.0.1:1/test',
      expectStatus: 200,
      interval: 0.05,
      maxWait: 0.12,
    },
    {
      fetchImpl: async (url) => {
        throw new Error(`connect ECONNREFUSED ${url} Authorization: ${sec.bearer}`);
      },
    },
  );
  assert.equal(errRes.event, 'timeout');
  assert.ok(errRes.error);
  assert.equal(errRes.error.includes('supersecret'), false);
  assert.equal(errRes.error.includes('zzzzzzzz'), false);
  assert.equal(errRes.reason.includes('supersecret'), false);
  assert.equal(errRes.reason.includes('zzzzzzzz'), false);
  assert.ok(redactWatchSecrets(sec.urlCreds).includes('https://***@example.invalid'));

  // parseWatchArgs parses all supported flags cleanly
  const parsed = parseWatchArgs([
    '--mode', 'http',
    '--url', 'http://127.0.0.1:3000',
    '--max-wait', '120',
    '--interval', '5',
    '--debounce-ms', '250',
    '--match', 'ok',
    '--fixed',
    '--expect-status', '200',
    '--label', 'srv',
    '--timeout-exit', '124',
  ]);
  assert.equal(parsed.fixed, true);
  assert.equal(parsed.timeoutExit, 124);
  assert.equal(parsed.debounceMs, 250);
  assert.equal(parsed.label, 'srv');
});
