import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  extractTranscriptRecovery,
  formatRecoveryMarkdown,
  maskSecrets,
  resolveTranscriptPath,
  stripUserWrappers,
  truncatePreservingEnds,
  unwrapArg,
} from '../plugins/agy-suite-core/skills/rc/scripts/recover-context.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const RC_SKILL_DIR = path.join(REPO_ROOT, 'plugins', 'agy-suite-core', 'skills', 'rc');
const RC_SCRIPT = path.join(RC_SKILL_DIR, 'scripts', 'recover-context.mjs');
const RC_SKILL_MD = path.join(RC_SKILL_DIR, 'SKILL.md');

function makeTempDir(prefix = 'agy-rc-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeTranscript(brainDir, convId, records) {
  const dir = path.join(brainDir, convId, '.system_generated', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(filePath, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return filePath;
}

test('rc extractor: stripUserWrappers, truncatePreservingEnds, and unwrapArg handle system noise', () => {
  const raw =
    '<USER_REQUEST>\nNever push to origin without approval.\n</USER_REQUEST>\n' +
    '<ADDITIONAL_METADATA>\nLocal time: 2026-12-05\n</ADDITIONAL_METADATA>\n' +
    '<USER_SETTINGS_CHANGE>\nModel changed.\n</USER_SETTINGS_CHANGE>';
  assert.equal(stripUserWrappers(raw), 'Never push to origin without approval.');

  const longText = `${'A'.repeat(400)}MIDDLE${'Z'.repeat(400)}`;
  const cut = truncatePreservingEnds(longText, 200);
  assert.ok(cut.startsWith('A'.repeat(100)));
  assert.ok(cut.endsWith('Z'.repeat(50)));
  assert.match(cut, /truncated \d+ chars/);

  assert.equal(unwrapArg('"src/app.mjs"'), 'src/app.mjs');
  assert.deepEqual(unwrapArg('[1,2]'), [1, 2]);
  assert.equal(unwrapArg('plain-text'), 'plain-text');
});

test('rc extractor: aggregates CHECKPOINTs, multi-variant file tools, commands, and delegations', async () => {
  const tmpDir = makeTempDir();
  try {
    const convId = '1111aaaa-2222-3333-4444-5555bbbb6666';
    const tPath = writeTranscript(tmpDir, convId, [
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-05T07:00:00Z',
        content: '<USER_REQUEST>\nKeep public API backward compatible.\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-05T07:00:05Z',
        model: 'gemini-4-neon-high',
        input_tokens: 28000,
        cache_read_tokens: 0,
        output_tokens: 450,
        tool_calls: [
          { name: 'edit_file', args: { Path: '"repo/src/index.mjs"' } },
          { name: 'write_to_file', args: { TargetFile: '"repo/docs/guide.md"' } },
          { name: 'replace_file_content', args: { AbsolutePath: '"repo/src/index.mjs"' } },
          { name: 'run_command', args: { CommandLine: '"npm test"', toolSummary: '"Run tests"' } },
          { name: 'invoke_subagent', args: { TypeName: '"research"', Role: '"Auditor"', Model: '"flash"' } },
        ],
      },
      { step_index: 2, type: 'CHECKPOINT', created_at: '2026-12-05T07:10:00Z' },
      {
        step_index: 3,
        type: 'USER_INPUT',
        created_at: '2026-12-05T07:11:00Z',
        content: '<USER_REQUEST>\nAlso verify POSIX paths.\n</USER_REQUEST>',
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-05T07:11:10Z',
        model: 'gemini-4-neon-high',
        input_tokens: 4000,
        cache_read_tokens: 24000,
        output_tokens: 300,
        tool_calls: [
          { name: 'run_shell_command', args: { command: '"git status -sb"' } },
          { name: 'schedule', args: { DurationSeconds: '300', TimerCondition: '"any"' } },
        ],
      },
    ]);

    const resolved = resolveTranscriptPath({ conv: '1111aaaa', brainDir: tmpDir });
    assert.equal(resolved.conversationId, convId);
    assert.equal(resolved.transcriptPath, tPath);

    const data = await extractTranscriptRecovery(tPath, { conversationId: convId, utc: true });
    assert.equal(data.telemetry.checkpointCount, 1);
    assert.equal(data.telemetry.totalSteps, 2);
    assert.equal(data.telemetry.totalUncachedIn, 32000);
    assert.equal(data.telemetry.totalCacheRead, 24000);
    assert.equal(data.userDirectives.length, 2);
    assert.equal(data.userDirectives[0].text, 'Keep public API backward compatible.');
    assert.equal(data.userDirectives[1].text, 'Also verify POSIX paths.');
    assert.deepEqual(data.touchedFiles, [
      { path: 'repo/src/index.mjs', edits: 2 },
      { path: 'repo/docs/guide.md', edits: 1 },
    ]);
    assert.equal(data.keyCommands.length, 2);
    assert.equal(data.delegations.length, 2);

    const md = formatRecoveryMarkdown(data);
    assert.match(md, /# Context Recovery Extract \(`1111aaaa`\)/);
    assert.match(md, /Compactions \(CHECKPOINT\)\*\*: `1`/);
    assert.match(md, /UTC/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rc extractor: maskSecrets redacts bearer tokens, key/value tokens, and cloud/git tokens', () => {
  const synthGoogle = ['AIza', 'X'.repeat(35)].join('');
  const synthGit = ['ghp_', 'Y'.repeat(36)].join('');
  const synthOpen = ['sk-', 'Z'.repeat(24)].join('');
  const rawCmd = `curl -H "Authorization: Bearer mySecretToken999" --token=abc123456 ${synthGoogle} ${synthGit} ${synthOpen}`;
  const masked = maskSecrets(rawCmd);

  assert.doesNotMatch(masked, /mySecretToken999/);
  assert.doesNotMatch(masked, /abc123456/);
  assert.equal(masked.includes(synthGoogle), false);
  assert.equal(masked.includes(synthGit), false);
  assert.equal(masked.includes(synthOpen), false);
  assert.match(masked, /\[REDACTED\]/);
});

test('rc CLI: --out auto writes scratch/rc_extract.md and emits 1-line JSON summary; --json emits full data', () => {
  const tmpDir = makeTempDir();
  try {
    const convId = '2222bbbb-3333-4444-5555-6666cccc7777';
    writeTranscript(tmpDir, convId, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-05T08:00:00Z', content: '<USER_REQUEST>Check build</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', created_at: '2026-12-05T08:05:00Z' },
      { step_index: 2, type: 'CHECKPOINT', created_at: '2026-12-05T08:10:00Z' },
    ]);

    const autoOut = execFileSync(
      process.execPath,
      [RC_SCRIPT, '--brain-dir', tmpDir, '--conv', '2222bbbb', '--out', 'auto'],
      { encoding: 'utf8', windowsHide: true },
    );
    const meta = JSON.parse(autoOut);
    const expectedPath = path.join(tmpDir, convId, 'scratch', 'rc_extract.md');

    assert.equal(meta.ok, true);
    assert.equal(meta.conversationId, convId);
    assert.equal(path.resolve(meta.out), path.resolve(expectedPath));
    assert.equal(meta.checkpoints, 2);
    assert.equal(meta.turns, 1);
    assert.ok(meta.chars > 80);
    assert.equal(fs.existsSync(expectedPath), true);

    const jsonOut = execFileSync(
      process.execPath,
      [RC_SCRIPT, '--brain-dir', tmpDir, '--conv', '2222bbbb', '--json'],
      { encoding: 'utf8', windowsHide: true },
    );
    const full = JSON.parse(jsonOut);
    assert.equal(full.telemetry.checkpointCount, 2);
    assert.equal(full.userDirectives.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rc SKILL.md contract: frontmatter name, relative script path, --out auto, and origin credits', () => {
  assert.ok(fs.existsSync(RC_SKILL_MD), 'plugins/agy-suite-core/skills/rc/SKILL.md must exist');
  const md = fs.readFileSync(RC_SKILL_MD, 'utf8');
  assert.match(md, /^---\r?\nname:\s*rc\r?\n/);
  assert.ok(md.includes('./scripts/recover-context.mjs'), 'SKILL.md must reference relative ./scripts/recover-context.mjs');
  assert.ok(md.includes('--out auto'), 'SKILL.md must instruct one-shot --out auto extraction');
  assert.ok(md.includes('12000'), 'SKILL.md must define 12000-char subagent isolation threshold');
  assert.ok(
    md.includes('https://gall.dcinside.com/ai_utilize/218689'),
    'SKILL.md must include original concept credit URL',
  );
  assert.ok(md.includes('뉘신지'), 'SKILL.md must credit original author');
  assert.ok(md.includes('shift6035'), 'SKILL.md must credit original author ID');
});

test('rc SKILL.md v1.2.0 contract: Neon High+ floor, Hydrogen/flash guard, optional /rc opus, and 5-part Unverified separation', () => {
  const md = fs.readFileSync(RC_SKILL_MD, 'utf8');
  assert.ok(md.includes('Neon High'), 'SKILL.md must set Neon High+ default auditor floor');
  assert.ok(md.includes('Hydrogen'), 'SKILL.md must warn against lightweight Hydrogen downgrade');
  assert.ok(md.includes('/rc opus'), 'SKILL.md must document opt-in /rc opus escalation');
  assert.ok(md.includes('--disable-slash-commands'), 'SKILL.md must use --disable-slash-commands for headless agy -p');
  assert.ok(md.includes('Unverified / Inferred Claims'), 'SKILL.md must require strict Unverified / Inferred separation');
});
