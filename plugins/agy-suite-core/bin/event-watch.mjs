#!/usr/bin/env node
/**
 * event-watch.mjs — Zero-token exit-on-event background watcher for Antigravity Reactive Wakeup.
 *
 * Run via run_command(..., WaitMsBeforeAsync=500, IsDaemon=false).
 * Consumes 0 LLM tokens while waiting; emits one structured JSON object to stdout
 * and exits when a trigger condition fires (or --max-wait expires).
 *
 * Modes:
 *   --mode command  Poll a shell command until --match, --json-gt, --expect-change, or --expect-exit matches.
 *   --mode file     Watch a regular file for (size, mtimeMs) changes (tail-capped at 512 KB) or --match.
 *   --mode http     Poll an HTTP(S) URL (1 MB cap, redirect: manual, IMDS blocked) until trigger fires.
 */

import { exec } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_MAX_WAIT_SEC = 3600;
export const MAX_ALLOWED_WAIT_SEC = 86400;
export const DEFAULT_MAX_OUTPUT_CHARS = 8000;
export const HTTP_MAX_BODY_BYTES = 1024 * 1024; // 1 MB hard cap
export const FILE_MAX_TAIL_BYTES = 512 * 1024; // 512 KB tail cap

const BLOCKED_IMDS_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
  '::ffff:169.254.170.2',
  '::ffff:a9fe:aa02',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
]);

const SECRET_PATTERNS = [
  {
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    regex: /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@?#]+:[^/\s@?#]*)(@)/g,
    replacement: '$1***$3',
  },
  {
    regex: /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: '$1 [REDACTED]',
  },
  {
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  {
    regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    regex: /\b(?:gh[pousr]_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{20,})\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    regex: /\b(?:sk|rk)[-_](?:proj|ant|live|test)[-_][A-Za-z0-9_-]{12,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    regex: /\bsk-[A-Za-z0-9_-]{20,}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  {
    regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    regex: /\b((?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|auth[-_]?token|x-api-key|x-auth-token|secret[-_]?key|password|passwd)\s*[:=]\s*['"]?)([^\s'",;}{)\]]{8,})(['"]?)/gi,
    replacement: '$1[REDACTED]$3',
  },
];

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
}

export function redactSecrets(raw) {
  let text = String(raw ?? '');
  for (const { regex, replacement } of SECRET_PATTERNS) {
    text = text.replace(regex, replacement);
  }
  return text;
}

function sha256(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function capOutput(text, maxOutput = DEFAULT_MAX_OUTPUT_CHARS) {
  const s = redactSecrets(String(text || ''));
  if (!Number.isFinite(maxOutput) || maxOutput <= 0 || s.length <= maxOutput) return s;
  return `${s.slice(0, maxOutput)}\n...[truncated ${s.length - maxOutput} chars]`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

export function compileMatcher(pattern, { fixed = false } = {}) {
  if (!pattern) return null;
  const raw = String(pattern);
  if (fixed) {
    return {
      fixed: true,
      pattern: raw,
      label: JSON.stringify(raw),
      test(text) {
        return String(text || '').includes(raw);
      },
      exec(text) {
        const idx = String(text || '').indexOf(raw);
        return idx >= 0 ? [raw] : null;
      },
    };
  }
  let regex;
  try {
    regex = new RegExp(raw, 'm');
  } catch (err) {
    throw new Error(`Invalid --match regular expression: ${err instanceof Error ? err.message : String(err)}`);
  }
  return {
    fixed: false,
    pattern: raw,
    regex,
    label: `/${raw}/`,
    test(text) {
      return regex.test(String(text || ''));
    },
    exec(text) {
      return regex.exec(String(text || ''));
    },
  };
}

export function validateHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    throw new Error(`Invalid --url: ${redactSecrets(rawUrl)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Disallowed --url scheme "${parsed.protocol}". Only http: and https: are permitted.`);
  }
  let host = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1);
  }
  if (
    BLOCKED_IMDS_HOSTS.has(host)
    || host.endsWith('.metadata.google.internal')
  ) {
    throw new Error(`Blocked cloud metadata (IMDS) host "${host}" in --url.`);
  }
  return parsed;
}

export async function readResponseBodyCapped(res, maxBytes = HTTP_MAX_BODY_BYTES) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    let truncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        if (totalBytes + buf.byteLength > maxBytes) {
          const remaining = maxBytes - totalBytes;
          if (remaining > 0) {
            chunks.push(buf.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(buf);
        totalBytes += buf.byteLength;
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore release errors on cancelled streams.
      }
    }
    return {
      text: Buffer.concat(chunks, totalBytes).toString('utf8'),
      bytes: totalBytes,
      truncated,
    };
  }

  const rawText = typeof res.text === 'function' ? await res.text() : '';
  const buf = Buffer.from(String(rawText), 'utf8');
  if (buf.byteLength > maxBytes) {
    return {
      text: buf.subarray(0, maxBytes).toString('utf8'),
      bytes: maxBytes,
      truncated: true,
    };
  }
  return {
    text: rawText,
    bytes: buf.byteLength,
    truncated: false,
  };
}

export function statRegularFile(targetPath, { lstatImpl = fs.lstatSync } = {}) {
  let st;
  try {
    st = lstatImpl(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, size: 0, mtimeMs: 0 };
    }
    throw err;
  }
  if (!st.isFile()) {
    throw new Error(`--mode file requires a regular file (symlinks, directories, and special files are disallowed): ${targetPath}`);
  }
  return { exists: true, size: st.size, mtimeMs: st.mtimeMs };
}

export function readFileTail(targetPath, size, maxBytes = FILE_MAX_TAIL_BYTES) {
  const fd = fs.openSync(targetPath, 'r');
  try {
    const fst = fs.fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`--mode file target is not a regular file: ${targetPath}`);
    }
    const actualSize = Number.isFinite(size) ? Math.min(size, fst.size) : fst.size;
    const readLen = Math.min(actualSize, maxBytes);
    if (readLen <= 0) return '';
    const offset = Math.max(0, fst.size - readLen);
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const n = fs.readSync(fd, buf, totalRead, readLen - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    return buf.subarray(0, totalRead).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function extractFileDelta(prevText, settledText, prevSize, settledSize) {
  if (!prevText) return settledText;
  if (settledText.startsWith(prevText)) {
    return settledText.slice(prevText.length);
  }
  const growthBytes = settledSize - prevSize;
  if (growthBytes > 0) {
    const prevBuf = Buffer.from(prevText, 'utf8');
    const settledBuf = Buffer.from(settledText, 'utf8');
    const overlapLen = settledBuf.length - growthBytes;
    if (overlapLen > 0 && prevBuf.length >= overlapLen) {
      const prevSuffix = prevBuf.subarray(prevBuf.length - overlapLen);
      const settledPrefix = settledBuf.subarray(0, overlapLen);
      if (prevSuffix.equals(settledPrefix)) {
        return settledBuf.subarray(overlapLen).toString('utf8');
      }
    }
  }
  return settledText;
}

export function getByDotPath(obj, dotPath) {
  if (obj === null || obj === undefined || !dotPath) return undefined;
  const parts = String(dotPath).split('.').filter(Boolean);
  let cur = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && part === 'length') {
      cur = cur.length;
    } else if (typeof cur === 'object' && part in cur) {
      cur = cur[part];
    } else {
      return undefined;
    }
  }
  return cur;
}

export function parseJsonGtSpec(spec) {
  const raw = String(spec || '').trim();
  const idx = raw.lastIndexOf(':');
  if (idx <= 0) {
    throw new Error(`Invalid --json-gt spec "${spec}". Expected "<dot.path>:<number>".`);
  }
  const dotPath = raw.slice(0, idx).trim();
  const threshold = Number(raw.slice(idx + 1).trim());
  if (!dotPath || !Number.isFinite(threshold)) {
    throw new Error(`Invalid --json-gt spec "${spec}". Expected "<dot.path>:<number>".`);
  }
  return { dotPath, threshold };
}

export function evaluateCommandTrigger(result, opts, state, compiledMatcher = undefined) {
  const combined = [result.stdout, result.stderr].filter(Boolean).join('\n');
  const hash = sha256(result.stdout);

  if (opts.expectChange) {
    if (state.baselineHash === null) {
      state.baselineHash = hash;
    } else if (hash !== state.baselineHash) {
      return { triggered: true, reason: 'stdout changed from baseline' };
    }
  }

  if (opts.expectExit !== undefined && opts.expectExit !== '') {
    if (opts.expectExit === 'nonzero') {
      if (result.exitCode !== 0) {
        return { triggered: true, reason: `exit code ${result.exitCode} (nonzero)` };
      }
    } else {
      const targetCode = Number(opts.expectExit);
      if (Number.isFinite(targetCode) && result.exitCode === targetCode) {
        return { triggered: true, reason: `exit code matched ${targetCode}` };
      }
    }
  }

  if (opts.jsonGt) {
    const { dotPath, threshold } = parseJsonGtSpec(opts.jsonGt);
    const trimmed = String(result.stdout || '').trim();
    if (trimmed) {
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        const braceIdx = trimmed.indexOf('{');
        const bracketIdx = trimmed.indexOf('[');
        const startIdx = [braceIdx, bracketIdx].filter((n) => n >= 0).sort((a, b) => a - b)[0];
        if (startIdx !== undefined) {
          try {
            parsed = JSON.parse(trimmed.slice(startIdx));
          } catch {
            parsed = null;
          }
        }
      }
      if (parsed !== null) {
        const val = getByDotPath(parsed, dotPath);
        const numeric = Array.isArray(val) ? val.length : Number(val);
        if (Number.isFinite(numeric) && numeric > threshold) {
          return { triggered: true, reason: `json ${dotPath}=${numeric} > ${threshold}` };
        }
      }
    }
  }

  const matcher = compiledMatcher !== undefined
    ? compiledMatcher
    : compileMatcher(opts.match, { fixed: Boolean(opts.fixed) });
  if (matcher) {
    const m = matcher.exec(combined);
    if (m) {
      return {
        triggered: true,
        reason: redactSecrets(`matched ${matcher.label} ("${m[0].slice(0, 80)}")`),
      };
    }
  }

  return { triggered: false, reason: '' };
}

function runShellCommand(cmd, cwd, timeoutSec) {
  return new Promise((resolve) => {
    exec(
      cmd,
      {
        cwd: cwd || process.cwd(),
        timeout: Math.max(1000, Math.round(timeoutSec * 1000)),
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        let exitCode = 0;
        if (error) {
          exitCode = typeof error.code === 'number' ? error.code : 1;
        }
        resolve({
          exitCode,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          timedOut: Boolean(error && error.killed),
        });
      },
    );
  });
}

export function parseArgs(argv) {
  const opts = {
    mode: '',
    cmd: '',
    cwd: '',
    path: '',
    url: '',
    interval: undefined,
    cmdTimeout: 30,
    reqTimeout: 15,
    maxWait: DEFAULT_MAX_WAIT_SEC,
    maxOutput: DEFAULT_MAX_OUTPUT_CHARS,
    debounceMs: 300,
    match: '',
    fixed: false,
    jsonGt: '',
    expectChange: false,
    expectExit: '',
    expectStatus: undefined,
    label: '',
    timeoutExit: 0,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--mode') opts.mode = next();
    else if (a.startsWith('--mode=')) opts.mode = a.slice('--mode='.length);
    else if (a === '--cmd') opts.cmd = next();
    else if (a.startsWith('--cmd=')) opts.cmd = a.slice('--cmd='.length);
    else if (a === '--cwd') opts.cwd = next();
    else if (a.startsWith('--cwd=')) opts.cwd = a.slice('--cwd='.length);
    else if (a === '--path') opts.path = next();
    else if (a.startsWith('--path=')) opts.path = a.slice('--path='.length);
    else if (a === '--url') opts.url = next();
    else if (a.startsWith('--url=')) opts.url = a.slice('--url='.length);
    else if (a === '--interval') opts.interval = Number(next());
    else if (a.startsWith('--interval=')) opts.interval = Number(a.slice('--interval='.length));
    else if (a === '--cmd-timeout') opts.cmdTimeout = Number(next());
    else if (a.startsWith('--cmd-timeout=')) opts.cmdTimeout = Number(a.slice('--cmd-timeout='.length));
    else if (a === '--req-timeout') opts.reqTimeout = Number(next());
    else if (a.startsWith('--req-timeout=')) opts.reqTimeout = Number(a.slice('--req-timeout='.length));
    else if (a === '--max-wait') opts.maxWait = Number(next());
    else if (a.startsWith('--max-wait=')) opts.maxWait = Number(a.slice('--max-wait='.length));
    else if (a === '--max-output') opts.maxOutput = Number(next());
    else if (a.startsWith('--max-output=')) opts.maxOutput = Number(a.slice('--max-output='.length));
    else if (a === '--debounce-ms') opts.debounceMs = Number(next());
    else if (a.startsWith('--debounce-ms=')) opts.debounceMs = Number(a.slice('--debounce-ms='.length));
    else if (a === '--match') opts.match = next();
    else if (a.startsWith('--match=')) opts.match = a.slice('--match='.length);
    else if (a === '--fixed') opts.fixed = true;
    else if (a === '--json-gt') opts.jsonGt = next();
    else if (a.startsWith('--json-gt=')) opts.jsonGt = a.slice('--json-gt='.length);
    else if (a === '--expect-change') opts.expectChange = true;
    else if (a === '--expect-exit') opts.expectExit = String(next());
    else if (a.startsWith('--expect-exit=')) opts.expectExit = a.slice('--expect-exit='.length);
    else if (a === '--expect-status') opts.expectStatus = Number(next());
    else if (a.startsWith('--expect-status=')) opts.expectStatus = Number(a.slice('--expect-status='.length));
    else if (a === '--label') opts.label = next();
    else if (a.startsWith('--label=')) opts.label = a.slice('--label='.length);
    else if (a === '--timeout-exit') opts.timeoutExit = Number(next());
    else if (a.startsWith('--timeout-exit=')) opts.timeoutExit = Number(a.slice('--timeout-exit='.length));
    else if (a === '--help' || a === '-h') opts.help = true;
  }

  if (opts.interval === undefined || !Number.isFinite(opts.interval)) {
    opts.interval = opts.mode === 'file' ? 2 : 60;
  }
  opts.interval = Math.max(0.05, opts.interval);
  opts.maxWait = Math.min(MAX_ALLOWED_WAIT_SEC, Math.max(0.1, Number.isFinite(opts.maxWait) ? opts.maxWait : DEFAULT_MAX_WAIT_SEC));
  opts.maxOutput = Math.max(128, Number.isFinite(opts.maxOutput) ? opts.maxOutput : DEFAULT_MAX_OUTPUT_CHARS);
  opts.debounceMs = Math.max(0, Number.isFinite(opts.debounceMs) ? opts.debounceMs : 300);

  return opts;
}

export async function runWatch(opts, deps = {}) {
  const mode = String(opts.mode || '').toLowerCase();
  if (!['command', 'file', 'http'].includes(mode)) {
    throw new Error('Invalid or missing --mode. Must be one of: command, file, http');
  }

  if (opts.timeoutExit !== undefined) {
    if (!Number.isInteger(opts.timeoutExit) || opts.timeoutExit < 0 || opts.timeoutExit > 255) {
      throw new Error(`Invalid --timeout-exit "${opts.timeoutExit}". Expected integer 0-255.`);
    }
  }

  // Fail-closed: pre-compile and validate --match once at startup before any I/O or shell execution.
  const matcher = compileMatcher(opts.match, { fixed: Boolean(opts.fixed) });

  if (mode === 'command') {
    if (!opts.cmd) throw new Error('--mode command requires --cmd "<command>"');
    if (!matcher && !opts.jsonGt && !opts.expectChange && (opts.expectExit === undefined || opts.expectExit === '')) {
      throw new Error('--mode command requires at least one trigger: --match, --json-gt, --expect-change, or --expect-exit');
    }
    if (opts.jsonGt) parseJsonGtSpec(opts.jsonGt);
  } else if (mode === 'file') {
    if (!opts.path) throw new Error('--mode file requires --path "<regular-file>"');
  } else if (mode === 'http') {
    if (!opts.url) throw new Error('--mode http requires --url "<http(s)://...>"');
    validateHttpUrl(opts.url);
    if (opts.expectStatus === undefined && !matcher && !opts.expectChange) {
      throw new Error('--mode http requires at least one trigger: --expect-status, --match, or --expect-change');
    }
  }

  const intervalSec = Number.isFinite(opts.interval) ? Math.max(0.05, opts.interval) : (mode === 'file' ? 2 : 60);
  const maxWaitSec = Number.isFinite(opts.maxWait)
    ? Math.min(MAX_ALLOWED_WAIT_SEC, Math.max(0.1, opts.maxWait))
    : DEFAULT_MAX_WAIT_SEC;
  const maxOutput = Number.isFinite(opts.maxOutput) ? Math.max(128, opts.maxOutput) : DEFAULT_MAX_OUTPUT_CHARS;
  const debounceMs = Number.isFinite(opts.debounceMs) ? Math.max(0, opts.debounceMs) : 300;
  const cmdTimeout = Number.isFinite(opts.cmdTimeout) ? opts.cmdTimeout : 30;
  const reqTimeout = Number.isFinite(opts.reqTimeout) ? opts.reqTimeout : 15;
  const httpMaxBytes = Number.isFinite(deps.httpMaxBodyBytes) ? deps.httpMaxBodyBytes : HTTP_MAX_BODY_BYTES;
  const fileMaxTailBytes = Number.isFinite(deps.fileMaxTailBytes) ? deps.fileMaxTailBytes : FILE_MAX_TAIL_BYTES;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const lstatImpl = deps.lstatImpl || fs.lstatSync;
  const readTailImpl = deps.readTailImpl || readFileTail;
  const runCmdImpl = deps.runCmdImpl || runShellCommand;

  const startedAt = Date.now();
  const deadline = startedAt + Math.round(maxWaitSec * 1000);
  let checks = 0;

  if (mode === 'command') {
    const state = { baselineHash: null };
    while (true) {
      checks += 1;
      const res = await runCmdImpl(opts.cmd, opts.cwd, cmdTimeout);
      const evalRes = evaluateCommandTrigger(res, opts, state, matcher);
      if (evalRes.triggered) {
        const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
        return {
          event: 'triggered',
          mode,
          label: opts.label || null,
          elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
          checks,
          reason: redactSecrets(evalRes.reason),
          exitCode: res.exitCode,
          output: capOutput(combined, maxOutput),
        };
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return {
          event: 'timeout',
          mode,
          label: opts.label || null,
          elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
          checks,
          reason: redactSecrets(`max-wait ${maxWaitSec}s reached without trigger`),
          output: '',
        };
      }
      await sleep(Math.min(Math.round(intervalSec * 1000), remainingMs));
    }
  }

  if (mode === 'file') {
    const targetPath = path.resolve(opts.path);
    let baseline = statRegularFile(targetPath, { lstatImpl });
    let prevText = baseline.exists ? readTailImpl(targetPath, baseline.size, fileMaxTailBytes) : '';

    while (true) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return {
          event: 'timeout',
          mode,
          label: opts.label || null,
          elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
          checks,
          reason: redactSecrets(`max-wait ${maxWaitSec}s reached without file event`),
          output: '',
        };
      }
      await sleep(Math.min(Math.round(intervalSec * 1000), remainingMs));
      checks += 1;

      const cur = statRegularFile(targetPath, { lstatImpl });
      const statChanged = (
        cur.exists !== baseline.exists
        || cur.size !== baseline.size
        || cur.mtimeMs !== baseline.mtimeMs
      );
      if (!statChanged) {
        continue;
      }

      if (debounceMs > 0) {
        await sleep(Math.min(debounceMs, Math.max(0, deadline - Date.now())));
      }
      const settled = statRegularFile(targetPath, { lstatImpl });
      if (!settled.exists && baseline.exists) {
        return {
          event: 'triggered',
          mode,
          label: opts.label || null,
          elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
          checks,
          reason: redactSecrets(`file deleted: ${targetPath}`),
          output: '',
        };
      }
      if (settled.exists) {
        const settledText = readTailImpl(targetPath, settled.size, fileMaxTailBytes);
        const delta = extractFileDelta(prevText, settledText, baseline.size, settled.size);
        if (!matcher) {
          return {
            event: 'triggered',
            mode,
            label: opts.label || null,
            elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
            checks,
            reason: redactSecrets(`file changed: ${targetPath}`),
            output: capOutput(delta || settledText, maxOutput),
          };
        }
        const m = matcher.exec(delta) || matcher.exec(settledText);
        if (m) {
          return {
            event: 'triggered',
            mode,
            label: opts.label || null,
            elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
            checks,
            reason: redactSecrets(`file matched ${matcher.label} ("${m[0].slice(0, 80)}")`),
            output: capOutput(delta || settledText, maxOutput),
          };
        }
        prevText = settledText;
        baseline = settled;
      }
    }
  }

  // mode === 'http'
  let baselineBodyHash = null;

  while (true) {
    checks += 1;
    let status = 0;
    let body = '';
    let bodyTruncated = false;
    let fetchErr = '';
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(1000, Math.round(reqTimeout * 1000)));
    try {
      const res = await fetchImpl(opts.url, { signal: ac.signal, redirect: 'manual' });
      status = res.status;
      const readRes = await readResponseBodyCapped(res, httpMaxBytes);
      body = readRes.text;
      bodyTruncated = readRes.truncated;
    } catch (err) {
      fetchErr = redactSecrets(err instanceof Error ? err.message : String(err));
    } finally {
      clearTimeout(timer);
    }

    if (!fetchErr) {
      const bodyHash = sha256(body);
      let triggered = false;
      let reason = '';

      if (opts.expectChange) {
        if (baselineBodyHash === null) baselineBodyHash = bodyHash;
        else if (bodyHash !== baselineBodyHash) {
          triggered = true;
          reason = `http body changed (status=${status})`;
        }
      }
      if (!triggered && opts.expectStatus !== undefined && matcher) {
        if (status === opts.expectStatus && matcher.test(body)) {
          triggered = true;
          reason = `http status=${status} and matched ${matcher.label}`;
        }
      } else if (!triggered && opts.expectStatus !== undefined) {
        if (status === opts.expectStatus) {
          triggered = true;
          reason = `http status matched ${status}`;
        }
      } else if (!triggered && matcher) {
        if (matcher.test(body)) {
          triggered = true;
          reason = `http body matched ${matcher.label} (status=${status})`;
        }
      }

      if (triggered) {
        const result = {
          event: 'triggered',
          mode,
          label: opts.label || null,
          elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
          checks,
          status,
          reason: redactSecrets(reason),
          output: capOutput(body, maxOutput),
        };
        if (bodyTruncated) result.bodyTruncated = true;
        return result;
      }
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const timeoutRes = {
        event: 'timeout',
        mode,
        label: opts.label || null,
        elapsedSec: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
        checks,
        reason: redactSecrets(
          `max-wait ${maxWaitSec}s reached without http trigger${fetchErr ? ` (last error: ${fetchErr})` : ''}`,
        ),
        output: '',
      };
      if (fetchErr) timeoutRes.error = fetchErr;
      return timeoutRes;
    }
    await sleep(Math.min(Math.round(intervalSec * 1000), remainingMs));
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      'Usage:\n'
      + '  node event-watch.mjs --mode command --cmd "<cmd>" [--cwd <dir>] [--interval 60] [--max-wait 3600] [--match <pat> [--fixed] | --json-gt <path:num> | --expect-change | --expect-exit <code|nonzero>] [--label <name>] [--timeout-exit <code>]\n'
      + '  node event-watch.mjs --mode file --path "<regular-file>" [--match <pat> [--fixed]] [--interval 2] [--debounce-ms 300] [--max-wait 3600] [--label <name>] [--timeout-exit <code>]\n'
      + '  node event-watch.mjs --mode http --url "<http(s)://...>" [--interval 60] [--expect-status 200] [--match <pat> [--fixed]] [--expect-change] [--max-wait 3600] [--label <name>] [--timeout-exit <code>]\n',
    );
    return;
  }
  const result = await runWatch(opts);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (result.event === 'timeout' && opts.timeoutExit !== 0) {
    process.exitCode = opts.timeoutExit;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err));
    process.stderr.write(`event-watch error: ${msg}\n`);
    process.exit(1);
  });
}
