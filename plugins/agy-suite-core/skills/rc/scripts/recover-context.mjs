#!/usr/bin/env node
/**
 * recover-context.mjs — Zero-token transcript extractor for Antigravity /rc (Recover Context).
 *
 * Cross-platform (Windows / macOS / Linux), zero external dependencies, Node.js >= 18.
 * Parses a session's local transcript.jsonl and outputs a compact Markdown (or JSON) brief:
 *   1. Session Telemetry (models, tokens, KV cache hit %, CHECKPOINT compaction count)
 *   2. User Directives Timeline (chronological USER_INPUT with system wrappers stripped)
 *   3. Touched Files & Key Commands (write/edit counts, masked key shell commands)
 *   4. Delegations & Timers (invoke_subagent, swarm, schedule history)
 *
 * Use `--out auto` to write directly into `<brain>/<conversation-id>/scratch/rc_extract.md`
 * and emit only a single-line JSON metadata summary to stdout (0-byte main context pollution).
 *
 * Concept inspired by 뉘신지 (shift6035) on DCInside AI Utilize Gallery:
 * https://gall.dcinside.com/ai_utilize/218689
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const DEFAULT_BRAIN_DIR =
  process.env.AGY_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
export const DEFAULT_MAX_USER_CHARS = 1200;

const FILE_WRITE_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const CMD_TOOLS = new Set(['run_command', 'run_shell_command']);

const KEY_CMD_RE =
  /\b(git|npm|npx|pnpm|yarn|node|uv|python|python3|pytest|vitest|playwright|deploy|ssh|scp|docker|wrangler|cargo|go|make|build|test)\b/i;

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
}

export function formatTimestamp(isoOrMs, { utc = false } = {}) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs || ''));
  if (!Number.isFinite(ms)) return 'unknown';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  if (utc) {
    return (
      `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
      `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} UTC`
    );
  }
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

export function unwrapArg(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

export function maskSecrets(text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]')
    .replace(
      /((?:api[_-]?key|token|secret|password|authorization|csrf)\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,
      '$1[REDACTED]',
    )
    .replace(
      /\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
      '[REDACTED]',
    );
}

export function stripUserWrappers(raw) {
  let text = String(raw || '');
  text = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '');
  text = text.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '');
  text = text.replace(/<\/?USER_REQUEST>/gi, '');
  text = text.replace(/\r\n/g, '\n').trim();
  return text;
}

export function truncatePreservingEnds(text, maxChars = DEFAULT_MAX_USER_CHARS) {
  const str = String(text || '');
  if (!Number.isFinite(maxChars) || maxChars <= 0 || str.length <= maxChars) {
    return str;
  }
  const headLen = Math.max(40, Math.floor(maxChars * 0.7));
  const tailLen = Math.max(20, maxChars - headLen);
  const omitted = str.length - headLen - tailLen;
  return `${str.slice(0, headLen)}\n... [truncated ${omitted} chars] ...\n${str.slice(str.length - tailLen)}`;
}

export function resolveTranscriptPath(options = {}) {
  const brainDir = options.brainDir || DEFAULT_BRAIN_DIR;
  const requestedConv = (options.conv || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();

  if (!fs.existsSync(brainDir)) {
    throw new Error(`Brain directory not found: ${brainDir}`);
  }

  if (requestedConv) {
    const exact = path.join(brainDir, requestedConv, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(exact)) {
      return { conversationId: requestedConv, transcriptPath: exact };
    }
    const entries = fs.readdirSync(brainDir, { withFileTypes: true });
    const matches = [];
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.toLowerCase().startsWith(requestedConv.toLowerCase())) {
        const candidate = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (fs.existsSync(candidate)) {
          const st = fs.statSync(candidate);
          matches.push({ conversationId: ent.name, transcriptPath: candidate, mtimeMs: st.mtimeMs });
        }
      }
    }
    if (matches.length > 0) {
      matches.sort((a, b) => b.mtimeMs - a.mtimeMs);
      return { conversationId: matches[0].conversationId, transcriptPath: matches[0].transcriptPath };
    }
    if (options.conv) {
      throw new Error(`Conversation transcript not found for "${requestedConv}" in ${brainDir}`);
    }
  }

  let latest = null;
  for (const ent of fs.readdirSync(brainDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const candidate = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (!fs.existsSync(candidate)) continue;
    const st = fs.statSync(candidate);
    if (!latest || st.mtimeMs > latest.mtimeMs) {
      latest = { conversationId: ent.name, transcriptPath: candidate, mtimeMs: st.mtimeMs };
    }
  }

  if (!latest) {
    throw new Error(`No transcript.jsonl found under ${brainDir}`);
  }
  return { conversationId: latest.conversationId, transcriptPath: latest.transcriptPath };
}

export async function extractTranscriptRecovery(transcriptPath, options = {}) {
  const maxUserChars = Number(options.maxUserChars ?? DEFAULT_MAX_USER_CHARS);
  const utc = Boolean(options.utc);
  const conversationId =
    options.conversationId || path.basename(path.dirname(path.dirname(path.dirname(transcriptPath))));

  const modelStats = {};
  const checkpoints = [];
  const userDirectives = [];
  const touchedFiles = new Map();
  const keyCommands = [];
  const delegations = [];

  let totalSteps = 0;
  let totalUncachedIn = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;

  const stream = fs.createReadStream(transcriptPath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  for await (const line of rl) {
    if (!line || !line.trim()) continue;
    let d;
    try {
      d = JSON.parse(line);
    } catch {
      continue;
    }

    const stepIndex = d.step_index ?? totalSteps;
    const type = String(d.type || '');
    const createdAt = d.created_at || '';

    if (type === 'CHECKPOINT') {
      checkpoints.push({
        stepIndex,
        time: formatTimestamp(createdAt, { utc }),
      });
    }

    if (type === 'USER_INPUT') {
      const cleaned = stripUserWrappers(d.content || '');
      if (cleaned) {
        userDirectives.push({
          turn: userDirectives.length + 1,
          stepIndex,
          time: formatTimestamp(createdAt, { utc }),
          rawLength: cleaned.length,
          text: truncatePreservingEnds(cleaned, maxUserChars),
        });
      }
    }

    if (d.model) {
      const m = String(d.model);
      const inp = Number(d.input_tokens || 0);
      const cac = Number(d.cache_read_tokens || 0);
      const out = Number(d.output_tokens || 0);
      if (!modelStats[m]) {
        modelStats[m] = { steps: 0, uncachedIn: 0, cacheRead: 0, output: 0 };
      }
      modelStats[m].steps += 1;
      modelStats[m].uncachedIn += inp;
      modelStats[m].cacheRead += cac;
      modelStats[m].output += out;

      totalSteps += 1;
      totalUncachedIn += inp;
      totalCacheRead += cac;
      totalOutput += out;
    }

    const toolCalls = Array.isArray(d.tool_calls) ? d.tool_calls : [];
    for (const tc of toolCalls) {
      const name = String(tc?.name || '');
      const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};

      if (FILE_WRITE_TOOLS.has(name)) {
        const p = String(unwrapArg(args.Path || args.AbsolutePath || args.TargetFile || '') || '').trim();
        if (p) {
          touchedFiles.set(p, (touchedFiles.get(p) || 0) + 1);
        }
      } else if (CMD_TOOLS.has(name)) {
        const rawCmd = String(unwrapArg(args.CommandLine || args.command || '') || '')
          .replace(/\s+/g, ' ')
          .trim();
        const summary = String(unwrapArg(args.toolSummary || '') || '').trim();
        if (rawCmd && KEY_CMD_RE.test(rawCmd)) {
          const masked = maskSecrets(rawCmd);
          keyCommands.push({
            stepIndex,
            time: formatTimestamp(createdAt, { utc }),
            summary,
            command: masked.length > 180 ? `${masked.slice(0, 177)}...` : masked,
          });
        }
      } else if (name === 'invoke_subagent' || name === 'swarm' || name === 'schedule') {
        const detail = {};
        if (name === 'invoke_subagent') {
          detail.type = String(unwrapArg(args.TypeName || '') || '');
          detail.role = String(unwrapArg(args.Role || '') || '');
          detail.model = String(unwrapArg(args.Model || 'inherit') || 'inherit');
        } else if (name === 'swarm') {
          detail.action = String(unwrapArg(args.action || '') || '');
          detail.name = String(unwrapArg(args.name || '') || '');
          detail.model = String(unwrapArg(args.model || '') || '');
        } else if (name === 'schedule') {
          if (args.CronExpression !== undefined) detail.cron = String(unwrapArg(args.CronExpression));
          if (args.DurationSeconds !== undefined) detail.durationSec = Number(unwrapArg(args.DurationSeconds));
          if (args.TimerCondition !== undefined) detail.condition = String(unwrapArg(args.TimerCondition));
          if (args.IsDaemon !== undefined) detail.isDaemon = Boolean(unwrapArg(args.IsDaemon));
        }
        delegations.push({
          stepIndex,
          time: formatTimestamp(createdAt, { utc }),
          tool: name,
          detail,
        });
      }
    }
  }

  const totalInputAll = totalUncachedIn + totalCacheRead;
  const cacheHitPct = totalInputAll > 0 ? Number(((100 * totalCacheRead) / totalInputAll).toFixed(1)) : 0;

  const models = Object.entries(modelStats)
    .map(([model, st]) => {
      const mIn = st.uncachedIn + st.cacheRead;
      return {
        model,
        steps: st.steps,
        uncachedIn: st.uncachedIn,
        cacheRead: st.cacheRead,
        cacheHitPct: mIn > 0 ? Number(((100 * st.cacheRead) / mIn).toFixed(1)) : 0,
        output: st.output,
      };
    })
    .sort((a, b) => b.uncachedIn + b.output - (a.uncachedIn + a.output));

  const files = Array.from(touchedFiles.entries())
    .map(([filePath, count]) => ({ path: filePath, edits: count }))
    .sort((a, b) => b.edits - a.edits || a.path.localeCompare(b.path));

  return {
    conversationId,
    transcriptPath,
    telemetry: {
      totalSteps,
      totalUncachedIn,
      totalCacheRead,
      cacheHitPct,
      totalOutput,
      checkpointCount: checkpoints.length,
      checkpoints,
      models,
    },
    userDirectives,
    touchedFiles: files,
    keyCommands: keyCommands.slice(-25),
    delegations: delegations.slice(-20),
  };
}

export function formatRecoveryMarkdown(data) {
  const lines = [];
  const t = data.telemetry;

  lines.push(`# Context Recovery Extract (\`${data.conversationId.slice(0, 8)}\`)`);
  lines.push('');
  lines.push('## 1. Session Telemetry');
  lines.push(`- **Conversation ID**: \`${data.conversationId}\``);
  lines.push(`- **Transcript**: \`${data.transcriptPath}\``);
  lines.push(
    `- **Steps / Tokens**: \`${t.totalSteps}\` steps | uncached \`${t.totalUncachedIn.toLocaleString('en-US')}\` | cache \`${t.totalCacheRead.toLocaleString('en-US')}\` (\`${t.cacheHitPct}%\`) | output \`${t.totalOutput.toLocaleString('en-US')}\``,
  );
  lines.push(
    `- **Compactions (CHECKPOINT)**: \`${t.checkpointCount}\`${
      t.checkpoints.length ? ` (${t.checkpoints.map((c) => `step ${c.stepIndex} @ ${c.time}`).join(', ')})` : ''
    }`,
  );

  if (t.models.length > 0) {
    lines.push('');
    lines.push('| Model | Steps | Uncached In | Cache Read | Hit % | Output |');
    lines.push('| :--- | ---: | ---: | ---: | ---: | ---: |');
    for (const m of t.models) {
      lines.push(
        `| \`${m.model}\` | ${m.steps} | ${m.uncachedIn.toLocaleString('en-US')} | ${m.cacheRead.toLocaleString('en-US')} | ${m.cacheHitPct}% | ${m.output.toLocaleString('en-US')} |`,
      );
    }
  }

  lines.push('');
  lines.push(`## 2. User Directives Timeline (${data.userDirectives.length} turns)`);
  if (data.userDirectives.length === 0) {
    lines.push('- (No USER_INPUT records found)');
  } else {
    for (const u of data.userDirectives) {
      lines.push(`### Turn ${u.turn} (step ${u.stepIndex}, ${u.time}, ${u.rawLength} chars)`);
      lines.push(u.text);
      lines.push('');
    }
  }

  lines.push(`## 3. Touched Files (${data.touchedFiles.length}) & Key Commands (last ${data.keyCommands.length})`);
  if (data.touchedFiles.length === 0) {
    lines.push('- Files: none');
  } else {
    for (const f of data.touchedFiles) {
      lines.push(`- \`${f.path}\` (${f.edits}x)`);
    }
  }
  if (data.keyCommands.length > 0) {
    lines.push('');
    lines.push('**Key Commands:**');
    for (const c of data.keyCommands) {
      const label = c.summary ? ` [${c.summary}]` : '';
      lines.push(`- step ${c.stepIndex} (${c.time})${label}: \`${c.command}\``);
    }
  }

  lines.push('');
  lines.push(`## 4. Delegations & Timers (last ${data.delegations.length})`);
  if (data.delegations.length === 0) {
    lines.push('- None');
  } else {
    for (const del of data.delegations) {
      lines.push(`- step ${del.stepIndex} (${del.time}) \`${del.tool}\`: ${JSON.stringify(del.detail)}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function parseArgs(argv) {
  const opts = {
    conv: '',
    brainDir: DEFAULT_BRAIN_DIR,
    maxUserChars: DEFAULT_MAX_USER_CHARS,
    out: '',
    json: false,
    utc: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--conv' && argv[i + 1]) opts.conv = argv[++i];
    else if (a.startsWith('--conv=')) opts.conv = a.slice('--conv='.length);
    else if (a === '--brain-dir' && argv[i + 1]) opts.brainDir = argv[++i];
    else if (a.startsWith('--brain-dir=')) opts.brainDir = a.slice('--brain-dir='.length);
    else if (a === '--max-user-chars' && argv[i + 1]) opts.maxUserChars = Number(argv[++i]);
    else if (a.startsWith('--max-user-chars=')) opts.maxUserChars = Number(a.slice('--max-user-chars='.length));
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a.startsWith('--out=')) opts.out = a.slice('--out='.length);
    else if (a === '--json') opts.json = true;
    else if (a === '--utc') opts.utc = true;
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage: node recover-context.mjs [--conv <id-or-prefix>] [--brain-dir <dir>] [--max-user-chars <n>] [--out <file|auto>] [--json] [--utc]\n',
    );
    return;
  }
  const { conversationId, transcriptPath } = resolveTranscriptPath({
    conv: opts.conv,
    brainDir: opts.brainDir,
  });
  const data = await extractTranscriptRecovery(transcriptPath, {
    conversationId,
    maxUserChars: opts.maxUserChars,
    utc: opts.utc,
  });
  const output = opts.json ? `${JSON.stringify(data, null, 2)}\n` : formatRecoveryMarkdown(data);

  if (opts.out) {
    const outPath =
      opts.out.toLowerCase() === 'auto'
        ? path.join(path.dirname(path.dirname(path.dirname(transcriptPath))), 'scratch', 'rc_extract.md')
        : path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, output, 'utf8');
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        conversationId,
        out: outPath,
        chars: output.length,
        checkpoints: data.telemetry.checkpointCount,
        turns: data.userDirectives.length,
      })}\n`,
    );
  } else {
    process.stdout.write(output);
  }
}

if (isMainModule()) {
  main().catch((err) => {
    process.stderr.write(`recover-context error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
